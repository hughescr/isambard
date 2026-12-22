import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pLimit from 'p-limit';
import { addPapers } from '../../../../src/agent/zotero/add-papers';
import { attachPdfs, withPdfStaging } from '../../../../src/agent/zotero/files';
import type { UrlFetchResult } from '../../../../src/agent/zotero/url-fetch';
import type { MappedItem } from '../../../../src/integrations/zotero';
import journalTemplate from '../../../fixtures/zotero/template-journalArticle.json';
import documentTemplate from '../../../fixtures/zotero/template-webpage.json';
import { FakeZoteroServer, clientFor, fakeKey } from '../../../helpers/zotero-fake';
import { mockFsPromises, mockLogger, resetMockFsPrefix } from '../../../setup';

const PREFIX = path.join(tmpdir(), 'isambard-zotero-');
const PARENT = 'PRNT9999';
const papers = Array.from({ length: 5 }, (_, index) => ({ doi: `10.1234/paper-${index}`, url: `https://papers.test/paper-${index}.pdf` }));

async function pumpUntil(ready: () => boolean): Promise<void> {
    for(let i = 0; i < 50 && !ready(); i++) {
        // eslint-disable-next-line no-await-in-loop -- each microtask can advance the pipeline
        await Promise.resolve();
    }
}

beforeEach(() => {
    mockLogger.warn.mockClear();
    mockFsPromises.rm.mockClear();
    mockFsPromises.mkdtemp.mockClear();
    mockFsPromises.writeFile.mockClear();
});

afterEach(() => {
    jest.restoreAllMocks();
    mockLogger.warn.mockClear();
    resetMockFsPrefix(PREFIX);
});

function setup() {
    const client = clientFor(new FakeZoteroServer());
    spyOn(client, 'scanTopItems').mockResolvedValue({ items: [], libraryVersion: 1 });
    spyOn(client, 'getItemTemplate').mockImplementation(async itemType => ({ ...itemType === 'document' ? documentTemplate : journalTemplate, itemType }));
    const create = spyOn(client, 'createItems').mockImplementation(async items => ({
        successful: items.map((item, index) => {
            const key = fakeKey(index);
            return { index, key, version: 1, data: { key, version: 1, itemType: item.itemType } };
        }),
        failed:    [],
        unchanged: [],
    }));
    const fetchPdf = async (url: string): Promise<UrlFetchResult> => ({ finalUrl: url, kind: 'pdf', bytes: new TextEncoder().encode(`%PDF- ${url}`), truncated: false });
    const now = () => 1;
    const fileDeps = { client, root: '.', maxStoredFileBytes: 100, fetchPdf, now };
    const addDeps = {
        client,
        lock:     pLimit(1),
        now,
        metadata: {
            lookupArxiv: async () => new Map<string, MappedItem>(),
            lookupDois:  async () => new Map(papers.map(({ doi, url }) => [doi, {
                itemType: 'journalArticle', fields: { title: doi, DOI: doi }, creators: [], pdfCandidates: [url],
            }])),
        },
        fetchPage: fetchPdf,
        fetchPdf,
    };
    return { client, create, fileDeps, addDeps, fetchPdf };
}

const sources = papers.map(({ url }) => ({ parentKey: PARENT, source: { url } }));

describe('bounded PDF retention (#179)', () => {
    test.each(['attachPdfs', 'direct addPapers PDFs', 'addPapers candidates'] as const)('%s retains at most three loads and two uploads without splitting the metadata write', async (flow) => {
        const { client, create, fileDeps, addDeps, fetchPdf } = setup();
        const downloadGate = Promise.withResolvers<void>();
        const writeGate = Promise.withResolvers<void>();
        const uploadGate = Promise.withResolvers<void>();
        let downloadsStarted = 0;
        let writesStarted = 0;
        let held = 0;
        let peak = 0;
        const retain = (): void => {
            held++;
            peak = Math.max(held, peak);
        };
        const gatedFetch = async (url: string): Promise<UrlFetchResult> => {
            downloadsStarted++;
            await downloadGate.promise;
            retain();
            return fetchPdf(url);
        };
        const writeFile = mockFsPromises.writeFile.getMockImplementation()!;
        mockFsPromises.writeFile.mockImplementation(async (filePath, content) => {
            writesStarted++;
            await writeGate.promise;
            await writeFile(filePath, content);
            // Only a staged file, not its in-memory buffer, is needed when the write settles.
            held--;
        });
        const readFile = mockFsPromises.readFile.getMockImplementation()!;
        mockFsPromises.readFile.mockImplementation(async (filePath, encoding) => {
            const content = await readFile(filePath, encoding);
            retain();
            return content;
        });
        const upload = spyOn(client, 'uploadAttachmentFile').mockImplementation(async () => {
            await uploadGate.promise;
            held--;
            return 'uploaded';
        });

        const pending = flow === 'attachPdfs'
            ? attachPdfs({ ...fileDeps, fetchPdf: gatedFetch }, sources)
            : addPapers({ ...addDeps, fetchPage: gatedFetch, fetchPdf: gatedFetch }, flow === 'direct addPapers PDFs' ? papers.map(({ url }) => ({ url })) : papers.map(({ doi }) => ({ doi })), { attachPdf: true });
        try {
            await pumpUntil(() => downloadsStarted >= 3);
            expect(downloadsStarted).toBe(3);
            downloadGate.resolve();
            await pumpUntil(() => writesStarted === 3 || downloadsStarted > 3);

            expect(held).toBe(3);
            expect(writesStarted).toBe(3);
            expect(downloadsStarted).toBe(3);
            expect(upload).not.toHaveBeenCalled();
            writeGate.resolve();
            await pumpUntil(() => upload.mock.calls.length >= 2);

            expect(held).toBe(2);
            expect(peak).toBe(3);
            expect(upload).toHaveBeenCalledTimes(2);
        } finally {
            downloadGate.resolve();
            writeGate.resolve();
            uploadGate.resolve();
            await pending;
        }

        expect(held).toBe(0);
        const results = await pending;
        expect(results.map(result => result.pdf)).toEqual(papers.map(() => 'attached'));
        expect(upload.mock.calls.map(([, file]) => new TextDecoder().decode(file.bytes))).toEqual(papers.map(({ url }) => `%PDF- ${url}`));
        expect(create).toHaveBeenCalledTimes(flow === 'attachPdfs' ? 1 : 2);
        const attachmentBatch = create.mock.calls.at(-1)?.[0];
        expect(attachmentBatch?.map(item => [item.itemType, item.filename])).toEqual(papers.map(({ url }) => ['attachment', url.split('/').at(-1)]));
        expect(mockFsPromises.mkdtemp).toHaveBeenCalledExactlyOnceWith(PREFIX);
        const stagingPaths = mockFsPromises.writeFile.mock.calls.map(([filePath]) => filePath);
        const directory = path.dirname(stagingPaths[0]);
        expect(stagingPaths).toEqual(papers.map((_, index) => path.join(directory, String(index))));
        expect(mockFsPromises.rm).toHaveBeenCalledExactlyOnceWith(directory, { recursive: true, force: true });
    });

    test('reports a staging write failure on its paper without losing the parent or the other PDF', async () => {
        const { addDeps, client, create } = setup();
        const diskError = new Error('temporary disk full');
        mockFsPromises.writeFile.mockRejectedValueOnce(diskError);
        const upload = spyOn(client, 'uploadAttachmentFile').mockResolvedValue('uploaded');

        const results = await addPapers(addDeps, papers.slice(0, 2).map(({ url }) => ({ url })), { attachPdf: true });

        expect(results.map(result => [result.status, result.pdf])).toEqual([['added', 'failed: temporary disk full'], ['added', 'attached']]);
        expect(create.mock.calls[1]?.[0]).toHaveLength(1);
        expect(upload).toHaveBeenCalledTimes(1);
        expect(mockFsPromises.rm).toHaveBeenCalledTimes(2);
    });

    test('reports temporary directory failure on each attachment and never creates placeholders', async () => {
        const { fileDeps, create } = setup();
        mockFsPromises.mkdtemp.mockRejectedValueOnce(new Error('cannot create staging directory'));

        const result = await attachPdfs(fileDeps, sources.slice(0, 2));

        expect(result).toEqual(Array.from({ length: 2 }, () => ({ parentKey: PARENT, pdf: 'failed: cannot create staging directory' })));
        expect(create).not.toHaveBeenCalled();
        expect(mockFsPromises.rm).not.toHaveBeenCalled();
    });

    test('sends an unreadable staged file to version-guarded placeholder cleanup', async () => {
        const { client, fileDeps, fetchPdf } = setup();
        const expectedPdf = await fetchPdf(sources[0].source.url);
        const md5 = createHash('md5').update(expectedPdf.bytes).digest('hex');
        const upload = spyOn(client, 'uploadAttachmentFile').mockResolvedValue('uploaded');
        const key = fakeKey(0);
        const cleanup = spyOn(client, 'cleanupPlaceholders').mockResolvedValue([{ key, outcome: 'trashed' }]);
        mockFsPromises.readFile.mockRejectedValueOnce(new Error('temporary file disappeared'));

        const result = await attachPdfs(fileDeps, sources.slice(0, 1));

        expect(result).toEqual([{ parentKey: PARENT, pdf: `failed: temporary file disappeared; the empty attachment ${key} was moved to the Trash`, attachmentKey: key }]);
        expect(cleanup).toHaveBeenCalledExactlyOnceWith([{ key, createdVersion: 1, md5 }]);
        expect(upload).not.toHaveBeenCalled();
    });

    test('reports an attachment batch error and removes the private files', async () => {
        const { client, create, fileDeps } = setup();
        create.mockRejectedValueOnce(new Error('attachment create failed'));
        const upload = spyOn(client, 'uploadAttachmentFile');

        const result = await attachPdfs(fileDeps, sources.slice(0, 1));

        expect(result).toEqual([{ parentKey: PARENT, pdf: 'failed: attachment create failed' }]);
        expect(upload).not.toHaveBeenCalled();

        expect(mockFsPromises.mkdtemp).toHaveBeenCalledExactlyOnceWith(PREFIX);
        const directory = path.dirname(mockFsPromises.writeFile.mock.calls[0][0]);
        expect(directory.startsWith(PREFIX)).toBe(true);
        expect(mockFsPromises.writeFile).toHaveBeenCalledExactlyOnceWith(path.join(directory, '0'), expect.any(Uint8Array), { flag: 'wx', mode: 0o600 });
        expect(mockFsPromises.rm).toHaveBeenCalledExactlyOnceWith(directory, { recursive: true, force: true });
    });

    test('keeps the added parents when the attachment batch response is lost', async () => {
        const { addDeps, client, create } = setup();
        const ambiguity = 'the write may or may not have been applied, so re-read before retrying';
        create.mockImplementationOnce(create.getMockImplementation()!).mockRejectedValueOnce(new Error(ambiguity));
        const upload = spyOn(client, 'uploadAttachmentFile');

        const results = await addPapers(addDeps, papers.slice(0, 2).map(({ doi }) => ({ doi })), { attachPdf: true });

        expect(results).toEqual([0, 1].map(index => ({
            input: { doi: papers[index].doi }, status: 'added', key: fakeKey(index), itemType: 'journalArticle', title: papers[index].doi, pdf: `failed: ${ambiguity}`,
        })));
        expect(create).toHaveBeenCalledTimes(2);
        expect(upload).not.toHaveBeenCalled();
    });

    test('names a direct PDF attachment for its final URL after redirecting', async () => {
        const { addDeps, create, client, fetchPdf } = setup();
        const { url } = papers[0];
        const finalUrl = 'https://cdn.test/real-name.pdf';
        async function fetchPage(): Promise<UrlFetchResult> {
            return fetchPdf(finalUrl);
        }
        const upload = spyOn(client, 'uploadAttachmentFile').mockResolvedValue('uploaded');

        const [result] = await addPapers({ ...addDeps, fetchPage }, [{ url }], { attachPdf: true });

        expect(result).toMatchObject({ title: 'real-name', pdf: 'attached' });
        expect(create.mock.calls[1][0][0]).toMatchObject({ filename: 'real-name.pdf' });
        expect(upload.mock.calls[0][1].filename).toBe('real-name.pdf');
    });

    test('does not stage direct PDFs when attachments are disabled', async () => {
        const { addDeps, create } = setup();

        const result = await addPapers(addDeps, papers.slice(0, 1).map(({ url }) => ({ url })), { attachPdf: false });

        expect(result[0]).toMatchObject({ status: 'added', pdf: 'skipped' });
        expect(create).toHaveBeenCalledTimes(1);
        expect(mockFsPromises.mkdtemp).not.toHaveBeenCalled();
    });

    test('does not report a staging write failure until the partial file is removed', async () => {
        const failure = new Error('disk full');
        const removal = Promise.withResolvers<void>();
        mockFsPromises.writeFile.mockRejectedValueOnce(failure);
        mockFsPromises.rm.mockImplementationOnce(() => removal.promise);
        let reported = false;
        const operation = withPdfStaging(async (stage) => {
            try {
                await stage(0, { filename: 'paper.pdf', bytes: new Uint8Array() });
            } catch (error) {
                reported = true;
                throw error;
            }
        }).catch((error: unknown) => error);

        try {
            await pumpUntil(() => mockFsPromises.rm.mock.calls.length > 0);
            expect(mockFsPromises.rm).toHaveBeenCalledExactlyOnceWith(mockFsPromises.writeFile.mock.calls[0][0], { recursive: false, force: true });
            expect(reported).toBe(false);
        } finally {
            removal.resolve();
            expect(await operation).toBe(failure);
        }
    });

    test('does not report success until the staging directory is removed', async () => {
        const removal = Promise.withResolvers<void>();
        mockFsPromises.rm.mockImplementationOnce(() => removal.promise);
        let reported = false;
        const operation = withPdfStaging(async (stage) => {
            await stage(0, { filename: 'paper.pdf', bytes: new Uint8Array() });
            return 'attached';
        }).then((result) => {
            reported = true;
            return result;
        });

        try {
            await pumpUntil(() => mockFsPromises.rm.mock.calls.length > 0);
            expect(mockFsPromises.rm).toHaveBeenCalledExactlyOnceWith(path.dirname(mockFsPromises.writeFile.mock.calls[0][0]), { recursive: true, force: true });
            expect(reported).toBe(false);
        } finally {
            removal.resolve();
            await expect(operation).resolves.toBe('attached');
        }
    });

    test('preserves the successful result when deleting the staging directory fails', async () => {
        const { client, fileDeps } = setup();
        spyOn(client, 'uploadAttachmentFile').mockResolvedValue('uploaded');
        const error = new Error('cannot remove directory');
        mockFsPromises.rm.mockRejectedValueOnce(error);

        const results = await attachPdfs(fileDeps, sources.slice(0, 1));

        expect(results).toEqual([{ parentKey: PARENT, pdf: 'attached', attachmentKey: fakeKey(0) }]);
        const directory = path.dirname(mockFsPromises.writeFile.mock.calls[0][0]);
        expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith({ path: directory, err: error }, 'Could not remove Zotero PDF staging path');
    });

    test('preserves the original exception when deleting the staging directory also fails', async () => {
        const failure = new Error('staging operation failed');
        const error = new Error('cannot remove directory');
        mockFsPromises.rm.mockRejectedValueOnce(error);

        const operation = withPdfStaging(async (stage) => {
            await stage(0, { filename: 'paper.pdf', bytes: new Uint8Array() });
            throw failure;
        });

        await expect(operation).rejects.toBe(failure);

        const directory = path.dirname(mockFsPromises.writeFile.mock.calls[0][0]);
        expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith({ path: directory, err: error }, 'Could not remove Zotero PDF staging path');
    });

    test.each([false, true])('removes a partially written file without replacing its error (removal fails: %p)', async (removalFails) => {
        const { fileDeps, create } = setup();
        const write = mockFsPromises.writeFile.getMockImplementation()!;
        mockFsPromises.writeFile.mockImplementationOnce(async (filePath, content) => {
            await write(filePath, content);
            throw new Error('disk full');
        });
        const error = new Error('cannot remove partial file');
        if(removalFails) {
            mockFsPromises.rm.mockRejectedValueOnce(error);
        }
        create.mockImplementationOnce(async () => {
            throw new Error('metadata batch should be empty');
        });

        const results = await attachPdfs(fileDeps, sources.slice(0, 1));

        expect(results).toEqual([{ parentKey: PARENT, pdf: 'failed: disk full' }]);
        const filePath = mockFsPromises.writeFile.mock.calls[0][0];
        expect(mockFsPromises.rm.mock.calls).toEqual([
            [filePath, { recursive: false, force: true }],
            [path.dirname(filePath), { recursive: true, force: true }],
        ]);
        if(removalFails) {
            expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith({ path: filePath, err: error }, 'Could not remove Zotero PDF staging path');
        } else {
            expect(mockLogger.warn).not.toHaveBeenCalled();
        }
    });
});
