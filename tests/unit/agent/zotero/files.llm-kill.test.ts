/**
 * Mutation-kill tests for the LLM-proposed survivors in `src/agent/zotero/files.ts` (#157): how a
 * thrown value becomes a message, which PDF each upload slot carries, the order of the cleanup
 * call, the redirect-aware file name, which result goes with which input, and the exact-cap
 * boundary of a stored file. A separate file from `files.test.ts`/`files.kill.test.ts` so parallel
 * mutant-killing work does not conflict.
 */
/* eslint-disable n/no-sync -- real filesystem fixtures: node:fs/promises is globally mocked in tests/setup.ts, and these tests exercise real syscalls */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    attachPdfs,
    downloadAttachments,
    forceExtension,
    lastPathSegment,
    storePdfs,
    type ZoteroFileDeps
} from '../../../../src/agent/zotero/files';
import type { UrlFetchResult } from '../../../../src/agent/zotero/url-fetch';
import { FakeZoteroServer, clientFor } from '../../../helpers/zotero-fake';

const PARENT = 'PRNT9999';
const PDF_A = new TextEncoder().encode('%PDF-1.7 first paper');
const PDF_B = new TextEncoder().encode('%PDF-1.7 second, longer paper');

function md5(bytes: Uint8Array): string {
    return createHash('md5').update(bytes).digest('hex');
}

let base: string;
let counter = 0;

beforeAll(() => {
    base = mkdtempSync(path.join(tmpdir(), 'zotero-files-llm-kill-'));
});

afterAll(() => {
    rmSync(base, { recursive: true, force: true });
});

function freshRoot(): string {
    counter++;
    const root = path.join(base, `root-${counter}`);
    mkdirSync(root);
    return root;
}

function pdfAt(bytes: Uint8Array, finalUrl: string): UrlFetchResult {
    return { finalUrl, kind: 'pdf', bytes, truncated: false };
}

function setup(overrides: Partial<ZoteroFileDeps> = {}) {
    const server = new FakeZoteroServer();
    server.addItem({ key: PARENT, itemType: 'journalArticle', title: 'Parent' });
    const deps: ZoteroFileDeps = {
        client:             clientFor(server),
        root:               freshRoot(),
        maxStoredFileBytes: 1000,
        fetchPdf:           async url => pdfAt(PDF_A, url),
        now:                () => 1_700_000_000_000,
        ...overrides,
    };
    return { server, deps };
}

type StubClient = Parameters<typeof storePdfs>[0];

interface Upload { key: string, bytes: Uint8Array, filename: string }

/** A client whose uploads all throw `failure`, recording what each upload was asked to send and what cleanup was asked about. */
function failingUploads(failure: unknown, cleanup: (entries: { key: string }[]) => unknown[] = entries => entries.map(entry => ({ key: entry.key, outcome: 'trashed' }))) {
    const uploads: Upload[] = [];
    const cleanups: { key: string, createdVersion: number, md5: string }[][] = [];
    const client = {
        createItems:          async (items: unknown[]) => ({ successful: items.map((_, index) => ({ index, key: `STUB${index}`, version: 10 + index })), unchanged: [], failed: [] }),
        uploadAttachmentFile: async (key: string, file: { bytes: Uint8Array, filename: string }) => {
            uploads.push({ key, bytes: file.bytes, filename: file.filename });
            throw failure;
        },
        cleanupPlaceholders: async (entries: { key: string, createdVersion: number, md5: string }[]) => {
            cleanups.push(entries);
            return cleanup(entries);
        },
    } as unknown as StubClient;
    return { client, uploads, cleanups };
}

describe('how a failed attachPdfs source is described', () => {
    test.each([
        // eslint-disable-next-line unicorn/error-message -- the point of the case: an Error whose message is empty
        ['an Error with an empty message', new Error(''), 'failed: '],
        ['an Error with a message', new Error('socket hung up'), 'failed: socket hung up'],
        ['a thrown string', 'plain refusal', 'failed: plain refusal'],
        ['a thrown undefined', undefined, 'failed: undefined'],
        ['a thrown null', null, 'failed: null'],
        ['a thrown symbol', Symbol('boom'), 'failed: Symbol(boom)'],
    ])('%s', async (_label, thrown, expected) => {
        const { deps } = setup({
            fetchPdf: async () => {
                throw thrown;
            },
        });

        const [result] = await attachPdfs(deps, [{ parentKey: PARENT, source: { url: 'https://papers.test/p.pdf' } }]);

        expect(result).toEqual({ parentKey: PARENT, pdf: expected });
    });
});

describe('how a failed upload is described', () => {
    test.each([
        // eslint-disable-next-line unicorn/error-message -- the point of the case: an Error whose message is empty
        ['an Error with an empty message', new Error(''), 'failed: ; the empty attachment STUB0 was moved to the Trash'],
        ['a thrown string', 'plain refusal', 'failed: plain refusal; the empty attachment STUB0 was moved to the Trash'],
        ['a thrown undefined', undefined, 'failed: undefined; the empty attachment STUB0 was moved to the Trash'],
        ['a thrown symbol', Symbol('boom'), 'failed: Symbol(boom); the empty attachment STUB0 was moved to the Trash'],
    ])('%s', async (_label, thrown, expected) => {
        const { client } = failingUploads(thrown);

        const [result] = await storePdfs(client, [{ parentKey: PARENT, title: 'T', filename: 'a.pdf', bytes: PDF_A }], () => 0);

        expect(result).toEqual({ pdf: expected, attachmentKey: 'STUB0' });
    });

    test('an indeterminate cleanup whose detail is the empty string keeps that empty detail', async () => {
        const { client } = failingUploads(new Error('boom'), entries => entries.map(entry => ({ key: entry.key, outcome: 'indeterminate', detail: '' })));

        const [result] = await storePdfs(client, [{ parentKey: PARENT, title: 'T', filename: 'a.pdf', bytes: PDF_A }], () => 0);

        expect(result).toEqual({ pdf: 'failed: boom;  (key STUB0)', attachmentKey: 'STUB0' });
    });
});

describe('storePdfs with several PDFs', () => {
    test('each upload slot carries its own PDF, and cleanup is asked about the uploads in input order', async () => {
        const { client, uploads, cleanups } = failingUploads(new Error('boom'));

        await storePdfs(client, [
            { parentKey: PARENT, title: 'A', filename: 'a.pdf', bytes: PDF_A },
            { parentKey: PARENT, title: 'B', filename: 'b.pdf', bytes: PDF_B },
        ], () => 0);

        expect(uploads).toEqual([
            { key: 'STUB0', bytes: PDF_A, filename: 'a.pdf' },
            { key: 'STUB1', bytes: PDF_B, filename: 'b.pdf' },
        ]);
        expect(cleanups).toEqual([[
            { key: 'STUB0', createdVersion: 10, md5: md5(PDF_A) },
            { key: 'STUB1', createdVersion: 11, md5: md5(PDF_B) },
        ]]);
    });
});

describe('storePdfs when uploads fail out of input order', () => {
    test('cleanup is asked about the failed uploads sorted by input position, and each outcome lands in its own slot', async () => {
        // The first upload waits for the second to fail, so failures arrive as [1, 0]; the extra
        // awaits make sure the second failure has been recorded before the first one is.
        let secondFailed!: () => void;
        const secondHasFailed = new Promise<void>((resolve) => {
            secondFailed = resolve;
        });
        const cleanups: { key: string }[][] = [];
        const client = {
            createItems:          async (items: unknown[]) => ({ successful: items.map((_, index) => ({ index, key: `STUB${index}`, version: 10 + index })), unchanged: [], failed: [] }),
            uploadAttachmentFile: async (key: string) => {
                if(key === 'STUB0') {
                    await secondHasFailed;
                    await Promise.resolve();
                    await Promise.resolve();
                    await Promise.resolve();
                } else {
                    secondFailed();
                }
                throw new Error(`boom ${key}`);
            },
            cleanupPlaceholders: async (entries: { key: string }[]) => {
                cleanups.push(entries);
                return entries.map(entry => ({ key: entry.key, outcome: entry.key === 'STUB0' ? 'trashed' : 'completed' }));
            },
        } as unknown as StubClient;

        const results = await storePdfs(client, [
            { parentKey: PARENT, title: 'A', filename: 'a.pdf', bytes: PDF_A },
            { parentKey: PARENT, title: 'B', filename: 'b.pdf', bytes: PDF_B },
        ], () => 0);

        expect(cleanups.map(entries => entries.map(entry => entry.key))).toEqual([['STUB0', 'STUB1']]);
        expect(results).toEqual([
            { pdf: 'failed: boom STUB0; the empty attachment STUB0 was moved to the Trash', attachmentKey: 'STUB0' },
            { pdf: 'attached', attachmentKey: 'STUB1' },
        ]);
    });
});

describe('forceExtension compares the extension case-insensitively', () => {
    test.each([
        ['paper.pdf', '.PDF', 'paper.pdf'],
        ['paper.PDF', '.pdf', 'paper.PDF'],
        ['paper.PdF', '.pDf', 'paper.PdF'],
        ['paper', '.PDF', 'paper.PDF'],
        ['paper.pdfx', '.PDF', 'paper.pdfx.PDF'],
        ['paper.pdf', '.PDFX', 'paper.pdf.PDFX'],
    ])('%s with %s is %s', (name, extension, expected) => {
        expect(forceExtension(name, extension)).toBe(expected);
    });
});

describe('lastPathSegment', () => {
    test('decodes an encoded slash, which decodeURI would leave alone', () => {
        expect(lastPathSegment('https://papers.test/dir/a%2Fb%3F.pdf')).toBe('a/b?.pdf');
    });
});

describe('attachPdfs by URL', () => {
    test('uploads every byte of the fetched PDF under the name of the URL it finally came from', async () => {
        const { server, deps } = setup({ fetchPdf: async () => pdfAt(PDF_B, 'https://cdn.test/files/final-name.pdf') });

        const [result] = await attachPdfs(deps, [{ parentKey: PARENT, source: { url: 'https://papers.test/redirect-me' } }]);

        expect(result).toEqual({ parentKey: PARENT, pdf: 'attached', attachmentKey: expect.any(String) as string });
        const key = result.attachmentKey!;
        expect(server.items.get(key)!.data.filename).toBe('final-name.pdf');
        expect(server.files.get(key)).toEqual(PDF_B);
    });

    test('an empty or whitespace-only title gets the default, exactly as no title does; a real title is sent as given', async () => {
        const { server, deps } = setup();

        const results = await attachPdfs(deps, [
            { parentKey: PARENT, source: { url: 'https://papers.test/a.pdf' }, title: '' },
            { parentKey: PARENT, source: { url: 'https://papers.test/b.pdf' } },
            { parentKey: PARENT, source: { url: 'https://papers.test/c.pdf' }, title: ' \t\n ' },
            { parentKey: PARENT, source: { url: 'https://papers.test/d.pdf' }, title: ' Padded ' },
        ]);

        expect(results.map(result => server.items.get(result.attachmentKey!)!.data.title)).toEqual(['Full Text PDF', 'Full Text PDF', 'Full Text PDF', ' Padded ']);
    });

    test('pairs every result with its own input when some inputs fail to load', async () => {
        const answers: Record<string, UrlFetchResult | undefined> = {
            'https://papers.test/one': pdfAt(PDF_A, 'https://papers.test/one.pdf'),
            'https://papers.test/two': pdfAt(PDF_B, 'https://papers.test/two.pdf'),
        };
        const { server, deps } = setup({
            fetchPdf: async (url) => {
                const answer = answers[url];
                if(answer === undefined) {
                    throw new Error(`no answer for ${url}`);
                }
                return answer;
            },
        });

        const results = await attachPdfs(deps, [
            { parentKey: PARENT, source: { url: 'https://papers.test/broken' } },
            { parentKey: PARENT, source: { url: 'https://papers.test/one' }, title: 'First' },
            { parentKey: PARENT, source: { url: 'https://papers.test/two' } },
        ]);

        expect(results[0]).toEqual({ parentKey: PARENT, pdf: 'failed: no answer for https://papers.test/broken' });
        expect(results.map(result => result.pdf)).toEqual(['failed: no answer for https://papers.test/broken', 'attached', 'attached']);
        const stored = results.slice(1).map(result => server.items.get(result.attachmentKey!)!.data);
        expect(stored.map(data => data.filename)).toEqual(['one.pdf', 'two.pdf']);
        expect(stored.map(data => data.title)).toEqual(['First', 'Full Text PDF']);
    });
});

describe('a stored file exactly at the size cap', () => {
    test('is downloaded, and then reused from disk, when its size equals maxStoredFileBytes', async () => {
        const { server, deps } = setup({ maxStoredFileBytes: PDF_A.length });
        server.addItem({ key: 'ATTC2345', itemType: 'attachment', parentItem: PARENT, linkMode: 'imported_file', contentType: 'application/pdf', filename: 'paper.pdf', title: 'PDF', md5: null });
        server.storeFile('ATTC2345', PDF_A);

        const first = await downloadAttachments(deps, ['ATTC2345']);
        const second = await downloadAttachments(deps, ['ATTC2345']);

        expect(first.skipped).toEqual([]);
        expect(first.files).toEqual([expect.objectContaining({ attachmentKey: 'ATTC2345', bytes: PDF_A.length, cached: false })]);
        expect(second.skipped).toEqual([]);
        expect(second.files).toEqual([expect.objectContaining({ attachmentKey: 'ATTC2345', bytes: PDF_A.length, cached: true })]);
    });
});
