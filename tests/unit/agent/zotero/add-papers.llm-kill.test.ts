/**
 * Mutation-kill tests for the LLM-proposed survivors in `src/agent/zotero/add-papers.ts` (#157):
 * how a thrown value is worded, lookup de-duplication, page text decoding, case-sensitive old-style
 * arXiv ids, the final URL of a fetched PDF, the order of PDF candidates, union-find grouping and
 * its merged identity keys, the case of the library index, the strict trash flag, template and
 * create failures landing on the right input, and a failed scan. A separate file from
 * `add-papers.test.ts`/`add-papers.kill.test.ts` so parallel mutant-killing work does not conflict.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import pLimit from 'p-limit';
import { addPapers, type AddPapersDeps, type PaperInput } from '../../../../src/agent/zotero/add-papers';
import type { UrlFetchResult } from '../../../../src/agent/zotero/url-fetch';
import { withReaderText } from '../../../../src/errors';
import type { MappedItem } from '../../../../src/integrations/zotero';
import journalTemplate from '../../../fixtures/zotero/template-journalArticle.json';
import preprintTemplate from '../../../fixtures/zotero/template-preprint.json';
import webpageTemplate from '../../../fixtures/zotero/template-webpage.json';
import { FakeZoteroServer, clientFor, type RecordedCall } from '../../../helpers/zotero-fake';

const PDF = new TextEncoder().encode('%PDF-1.7 paper');
const DOCUMENT_TEMPLATE = { itemType: 'document', title: '', creators: [{ creatorType: 'author', firstName: '', lastName: '' }], url: '', accessDate: '', extra: '', tags: [], collections: [], relations: {} };
const NO_PDF = { attachPdf: false };

function journal(doi: string, title: string, pdfCandidates: string[] = []): MappedItem {
    return { itemType: 'journalArticle', fields: { title, DOI: doi, url: `https://doi.org/${doi}` }, creators: [], pdfCandidates };
}

function bareArxiv(title: string): MappedItem {
    return { itemType: 'preprint', fields: { title }, creators: [], pdfCandidates: [] };
}

function html(head: string, url: string): UrlFetchResult {
    return { finalUrl: url, kind: 'html', bytes: new TextEncoder().encode(`<html><head>${head}</head><body></body></html>`), truncated: false };
}

function pdfResult(url: string): UrlFetchResult {
    return { finalUrl: url, kind: 'pdf', bytes: PDF, truncated: false };
}

function pathOf(call: RecordedCall): string {
    return new URL(call.url).pathname.replace('/groups/6692257', '');
}

function setup(options: {
    dois?:       Record<string, MappedItem>
    arxiv?:      Record<string, MappedItem>
    pages?:      Record<string, UrlFetchResult>
    pdfs?:       Record<string, UrlFetchResult>
    configure?:  (server: FakeZoteroServer) => void
    /** What `lookupDois` throws (any value, `null` included, when the key is present). */
    doiFailure?: { thrown: unknown }
} = {}) {
    const server = new FakeZoteroServer();
    server.templates.set('journalArticle', journalTemplate);
    server.templates.set('preprint', preprintTemplate);
    server.templates.set('webpage', webpageTemplate);
    server.templates.set('document', DOCUMENT_TEMPLATE);
    options.configure?.(server);
    const doiCalls: string[][] = [];
    const arxivCalls: string[][] = [];
    const pdfCalls: string[] = [];
    const deps: AddPapersDeps = {
        client:   clientFor(server),
        metadata: {
            lookupDois: async (dois) => {
                doiCalls.push(dois);
                if(options.doiFailure) {
                    throw options.doiFailure.thrown;
                }
                return new Map(dois.flatMap(doi => (options.dois?.[doi] ? [[doi, options.dois[doi]]] : [])));
            },
            lookupArxiv: async (ids) => {
                arxivCalls.push(ids);
                return new Map(ids.flatMap(id => (options.arxiv?.[id] ? [[id, options.arxiv[id]]] : [])));
            },
        },
        lock:      pLimit(1),
        fetchPage: async (url) => {
            const page = options.pages?.[url];
            if(page === undefined) {
                throw new Error(`no page for ${url}`);
            }
            return page;
        },
        fetchPdf: async (url) => {
            pdfCalls.push(url);
            const pdf = options.pdfs?.[url];
            if(pdf === undefined) {
                throw new Error(`no pdf for ${url}`);
            }
            return pdf;
        },
        now: () => Date.UTC(2026, 8, 27),
    };
    return { server, deps, doiCalls, arxivCalls, pdfCalls };
}

function creates(server: FakeZoteroServer): Record<string, unknown>[][] {
    return server.calls.filter(call => call.method === 'POST' && pathOf(call) === '/items').map(call => JSON.parse(call.bodyText!) as Record<string, unknown>[]);
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe('how a failed metadata lookup is worded', () => {
    test.each([
        // eslint-disable-next-line unicorn/error-message -- the point of the case: an Error whose message is empty
        ['an Error with an empty message', new Error(''), 'Crossref lookup failed: '],
        ['an Error with a message', withReaderText(new Error('own words'), 'rate limited'), 'Crossref lookup failed: rate limited'],
        ['a thrown string', 'plain refusal', 'Crossref lookup failed: plain refusal'],
        ['a thrown null', null, 'Crossref lookup failed: null'],
        ['a thrown symbol', Symbol('boom'), 'Crossref lookup failed: Symbol(boom)'],
    ])('%s', async (_label, thrown, expected) => {
        const { deps } = setup({ doiFailure: { thrown } });

        const [result] = await addPapers(deps, [{ doi: '10.1000/a' }], NO_PDF);

        expect(result).toEqual({ input: { doi: '10.1000/a' }, status: 'failed', error: expected });
    });
});

describe('identifier lookups', () => {
    test('send each distinct DOI and arXiv id once however many inputs name it', async () => {
        const { deps, doiCalls, arxivCalls } = setup({
            dois:  { '10.1000/a': journal('10.1000/a', 'A') },
            arxiv: { '1706.03762': bareArxiv('Attention') },
        });

        await addPapers(deps, [{ doi: '10.1000/a' }, { doi: '10.1000/A' }, { arxivId: '1706.03762' }, { arxivId: 'arXiv:1706.03762' }], NO_PDF);

        expect(doiCalls).toEqual([['10.1000/a']]);
        expect(arxivCalls).toEqual([['1706.03762']]);
    });

    test('keep the case of an old-style arXiv id when matching the answer to its input', async () => {
        const { deps } = setup({ arxiv: { 'math.GT/0309136': bareArxiv('Poincare') } });

        const [result] = await addPapers(deps, [{ arxivId: 'math.GT/0309136' }], NO_PDF);

        expect(result).toMatchObject({ status: 'added', title: 'Poincare' });
    });
});

describe('fetched pages', () => {
    test('are read as UTF-8', async () => {
        const url = 'https://pub.test/cafe';
        const { deps } = setup({ pages: { [url]: html('<meta name="citation_title" content="Café — naïve">', url) } });

        const [result] = await addPapers(deps, [{ url }], NO_PDF);

        expect(result.title).toBe('Café — naïve');
    });

    test('a PDF found behind a redirect becomes a document named for, and located at, its final URL', async () => {
        const url = 'https://x.test/get?id=7';
        const finalUrl = 'https://cdn.test/files/real-name.pdf';
        const { server, deps } = setup({ pages: { [url]: pdfResult(finalUrl) } });

        const [result] = await addPapers(deps, [{ url }], NO_PDF);

        expect(result.title).toBe('real-name');
        expect(creates(server)[0][0]).toMatchObject({ itemType: 'document', title: 'real-name', url: finalUrl });
    });

    test('a DOI the page names in capitals is looked up, and its answer used, in lower case', async () => {
        const url = 'https://pub.test/a';
        const { deps } = setup({
            dois:  { '10.1000/abc': journal('10.1000/abc', 'Crossref Title') },
            pages: { [url]: html('<meta name="citation_doi" content="10.1000/ABC"><meta name="citation_title" content="Page Title">', url) },
        });

        const [result] = await addPapers(deps, [{ url }], NO_PDF);

        expect(result).toMatchObject({ status: 'added', title: 'Crossref Title' });
    });

    test('an arXiv-minted DOI whose old-style id is in capitals is not mistaken for the lower-case arXiv paper', async () => {
        const url = 'https://pub.test/hep';
        const { deps } = setup({
            pages:     { [url]: html('<meta name="citation_doi" content="10.48550/arXiv.HEP-TH/1234567"><meta name="citation_title" content="Page Title">', url) },
            configure: s => s.addItem({ key: 'EXST2345', itemType: 'preprint', archiveID: 'arXiv:hep-th/1234567' }),
        });

        const [result] = await addPapers(deps, [{ url }], NO_PDF);

        expect(result).toMatchObject({ status: 'added', title: 'Page Title' });
    });

    test('the metadata service\'s PDF candidates are tried before the page\'s own', async () => {
        const url = 'https://pub.test/a';
        const fromCrossref = 'https://oa.test/crossref.pdf';
        const fromPage = 'https://pub.test/page.pdf';
        const { deps, pdfCalls } = setup({
            dois:  { '10.1000/abc': journal('10.1000/abc', 'Crossref Title', [fromCrossref]) },
            pages: { [url]: html(`<meta name="citation_doi" content="10.1000/abc"><meta name="citation_pdf_url" content="${fromPage}">`, url) },
            pdfs:  { [fromCrossref]: pdfResult(fromCrossref), [fromPage]: pdfResult(fromPage) },
        });

        const [result] = await addPapers(deps, [{ url }], { attachPdf: true });

        expect(result.pdf).toBe('attached');
        expect(pdfCalls).toEqual([fromCrossref]);
    });

    test('a page whose DOI cannot be resolved offers its own PDF once, not once per source of the metadata', async () => {
        const url = 'https://pub.test/a';
        const fromPage = 'https://pub.test/page.pdf';
        const { deps, pdfCalls } = setup({
            pages: { [url]: html(`<meta name="citation_doi" content="10.1000/unknown"><meta name="citation_title" content="Page Title"><meta name="citation_pdf_url" content="${fromPage}">`, url) },
        });

        const [result] = await addPapers(deps, [{ url }], { attachPdf: true });

        expect(result).toMatchObject({ status: 'added', title: 'Page Title', pdf: 'failed: no pdf for https://pub.test/page.pdf' });
        expect(pdfCalls).toEqual([fromPage]);
    });
});

describe('tags and collections on a new item', () => {
    test.each([
        ['only tags', { attachPdf: false, tags: ['to-read'] }, [{ tag: 'to-read' }], []],
        ['only collections', { attachPdf: false, collectionKeys: ['COLL2345'] }, [], ['COLL2345']],
        ['neither', { attachPdf: false }, [], []],
    ])('%s', async (_label, options, tags, collections) => {
        const { server, deps } = setup({ dois: { '10.1000/a': journal('10.1000/a', 'A') } });

        await addPapers(deps, [{ doi: '10.1000/a' }], options);

        expect(creates(server)[0][0]).toMatchObject({ tags, collections });
    });
});

describe('grouping inputs that name the same paper', () => {
    const DOI_A = '10.1000/a';
    const DOI_B = '10.1000/b';
    const PAGE = 'https://pub.test/c';
    const pageNamingA = html(`<meta name="citation_doi" content="${DOI_A}">`, PAGE);

    test('follows a chain of duplicates back to the first input, leaving an unrelated input alone', async () => {
        const { deps } = setup({
            dois:  { [DOI_A]: journal(DOI_A, 'A'), [DOI_B]: journal(DOI_B, 'B') },
            pages: { [PAGE]: pageNamingA },
        });

        const results = await addPapers(deps, [{ doi: DOI_A }, { doi: DOI_B }, { url: PAGE }, { url: PAGE }], NO_PDF);

        expect(results.map(result => [result.status, result.duplicateOfInput])).toEqual([['added', undefined], ['added', undefined], ['duplicate', 0], ['duplicate', 0]]);
    });

    test('names the first input as the original even when a different input sits just before the duplicate', async () => {
        const { deps } = setup({ dois: { [DOI_A]: journal(DOI_A, 'A'), [DOI_B]: journal(DOI_B, 'B') } });

        const results = await addPapers(deps, [{ doi: DOI_A }, { doi: DOI_B }, { doi: DOI_A }], NO_PDF);

        expect(results.map(result => [result.status, result.duplicateOfInput])).toEqual([['added', undefined], ['added', undefined], ['duplicate', 0]]);
    });

    test.each<[string, PaperInput[]]>([
        ['the page input comes first', [{ url: PAGE }, { doi: DOI_A }]],
        ['the DOI input comes first', [{ doi: DOI_A }, { url: PAGE }]],
    ])('looks in the library for the keys of every input in the group when %s', async (_label, inputs) => {
        const { deps } = setup({
            dois:      { [DOI_A]: journal(DOI_A, 'A') },
            pages:     { [PAGE]: pageNamingA },
            configure: s => s.addItem({ key: 'LIBK2345', itemType: 'webpage', title: 'Already here', url: PAGE }),
        });

        const results = await addPapers(deps, inputs, NO_PDF);

        expect(results[0]).toMatchObject({ status: 'exists', key: 'LIBK2345' });
        expect(results[1]).toMatchObject({ status: 'duplicate', duplicateOfInput: 0 });
    });
});

describe('matching against the library', () => {
    test('compares URLs case-sensitively in the path', async () => {
        const url = 'https://pub.test/Paper';
        const { deps } = setup({
            pages:     { [url]: html('<meta name="citation_title" content="T">', url) },
            configure: s => s.addItem({ key: 'LIBK2345', itemType: 'webpage', title: 'T', url }),
        });

        const [result] = await addPapers(deps, [{ url }], NO_PDF);

        expect(result).toMatchObject({ status: 'exists', key: 'LIBK2345' });
    });

    test.each<[string, unknown, boolean]>([
        ['true', true, true],
        ['1', 1, true],
        ['the string "1"', '1', false],
        ['the string "yes"', 'yes', false],
        ['2', 2, false],
    ])('reports inTrash for deleted = %s as %p', async (_label, deleted, inTrash) => {
        const { deps } = setup({
            dois:      { '10.1000/z': journal('10.1000/z', 'Z') },
            configure: s => s.addItem({ key: 'LIBD2345', itemType: 'journalArticle', title: 'Z', DOI: '10.1000/z', deleted }),
        });

        const [result] = await addPapers(deps, [{ doi: '10.1000/z' }], NO_PDF);

        expect(result).toMatchObject({ status: 'exists', key: 'LIBD2345', inTrash });
    });
});

describe('failures are recorded against the input they belong to', () => {
    const DOI_A = '10.1000/a';
    const DOI_B = '10.1000/b';

    function oneExistingOneNew() {
        return setup({
            dois:      { [DOI_A]: journal(DOI_A, 'A'), [DOI_B]: journal(DOI_B, 'B') },
            configure: s => s.addItem({ key: 'LIBA2345', itemType: 'journalArticle', title: 'A', DOI: DOI_A }),
        });
    }

    test.each([
        ['an Error', withReaderText(new Error('own words'), 'template exploded'), 'no Zotero template for journalArticle: template exploded'],
        ['a thrown string', 'plain refusal', 'no Zotero template for journalArticle: plain refusal'],
    ])('a template lookup that throws %s is reported by its own message, on the input that needed it', async (_label, thrown, expected) => {
        const { deps } = oneExistingOneNew();
        jest.spyOn(deps.client, 'getItemTemplate').mockRejectedValue(thrown);

        const results = await addPapers(deps, [{ doi: DOI_A }, { doi: DOI_B }], NO_PDF);

        expect(results[0]).toMatchObject({ status: 'exists', key: 'LIBA2345' });
        expect(results[0].error).toBeUndefined();
        expect(results[1].error).toBe(expected);
    });

    test('a create that Zotero refuses is reported on the input that was being created', async () => {
        const { server, deps } = oneExistingOneNew();
        server.override = call => (call.method === 'POST' && pathOf(call) === '/items'
            ? Response.json({ successful: {}, unchanged: {}, failed: { '0': { code: 400, message: 'Invalid item' } } })
            : undefined);

        const results = await addPapers(deps, [{ doi: DOI_A }, { doi: DOI_B }], NO_PDF);

        expect(results[0].error).toBeUndefined();
        expect(results[1]).toMatchObject({ status: 'failed', error: 'Invalid item' });
    });

    test('a failed duplicate scan is reported by its message, and nothing is created', async () => {
        const { server, deps } = setup({ dois: { [DOI_A]: journal(DOI_A, 'A') } });
        jest.spyOn(deps.client, 'scanTopItems').mockRejectedValue(withReaderText(new Error('own words'), 'scan exploded'));

        const [result] = await addPapers(deps, [{ doi: DOI_A }], NO_PDF);

        expect(result.error).toBe('duplicate check unavailable: scan exploded; nothing was added');
        expect(creates(server)).toEqual([]);
    });
});

describe('attaching PDFs to several new items', () => {
    test('each paper gets the outcome of its own upload', async () => {
        const urlA = 'https://files.test/a.pdf';
        const urlB = 'https://files.test/b.pdf';
        const { server, deps } = setup({
            dois: { '10.1000/a': journal('10.1000/a', 'A', [urlA]), '10.1000/b': journal('10.1000/b', 'B', [urlB]) },
            pdfs: { [urlA]: pdfResult(urlA), [urlB]: pdfResult(urlB) },
        });
        server.override = (call) => {
            const key = /^\/items\/([^/]+)\/file$/.exec(pathOf(call))?.[1];
            return call.method === 'POST' && key !== undefined && server.items.get(key)?.data.filename === 'b.pdf'
                ? new Response('forbidden', { status: 403 })
                : undefined;
        };

        const results = await addPapers(deps, [{ doi: '10.1000/a' }, { doi: '10.1000/b' }], { attachPdf: true });

        expect(results[0].pdf).toBe('attached');
        expect(results[1].pdf).toStartWith('failed: ');
    });
});
