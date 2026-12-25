/**
 * Mutation-kill tests for the Zotero metadata resolvers against the LLM mutants (#157): the arXiv
 * feed's author elements and thrown-value text, an abs-page cooldown that must never shrink, the
 * Crossref DOI key and creator mapping, the Highwire author splits and meta key choice, and the
 * identifier edge cases (relative URLs, ports, upper-cased arXiv-minted DOIs). Fake fetch and clock;
 * no network and no real timers.
 */
import { describe, expect, test } from 'bun:test';
import { deferred, fakeClock, json, recordingFetch, status, type FakeHandler, type RecordedCall } from '../../../helpers/zotero-fake';
import { readerText, ZoteroMetadataError } from '@/errors';
import { ArxivResolver } from '@/integrations/zotero/arxiv';
import { CrossrefResolver } from '@/integrations/zotero/crossref';
import { parseCitationMeta } from '@/integrations/zotero/html-meta';
import { classifyUrl, identityKeys } from '@/integrations/zotero/identifiers';

const NOW = Date.parse('2026-09-27T12:00:00.000Z');
const API_URL = 'https://export.arxiv.org/api/query';
const ID = '1706.03762';

function arxivSetup(handler: FakeHandler) {
    const clock = fakeClock();
    clock.advance(NOW);
    const { fetch, calls } = recordingFetch(handler, clock);
    const resolver = new ArxivResolver({ fetch, sleep: clock.sleep, now: clock.now, timeoutSignal: () => new AbortController().signal });
    return { resolver, calls, clock };
}

/** Routes the export API and the abs pages to their own handlers. */
function route(api: (call: RecordedCall) => Response | Promise<Response>, abs: (call: RecordedCall) => Response | Promise<Response>): FakeHandler {
    return call => (call.url.startsWith(API_URL) ? api(call) : abs(call));
}

async function caughtMetadata(promise: Promise<unknown>): Promise<ZoteroMetadataError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(ZoteroMetadataError);
        return error as ZoteroMetadataError;
    }
    throw new Error('expected a rejection');
}

function atom(entryBody: string): Response {
    return new Response(`<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/${ID}v1</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>T</title>
    <summary>S</summary>
    ${entryBody}
  </entry>
</feed>`, { status: 200, headers: { 'Content-Type': 'application/atom+xml' } });
}

describe('ArxivResolver LLM mutants', () => {
    test('an author is read from its name element, whatever else the author element holds', async () => {
        const { resolver } = arxivSetup(() => atom('<author><name>Ada Lovelace</name><arxiv:affiliation>Analytical Engine Ltd</arxiv:affiliation></author>'));

        const found = await resolver.lookupIds([ID]);

        expect(found.get(ID)?.creators).toEqual([{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }]);
    });

    test.each([
        ['an empty journal_ref', '<arxiv:journal_ref></arxiv:journal_ref>', ''],
        ['a whitespace-only journal_ref', '<arxiv:journal_ref> \n\t </arxiv:journal_ref>', ''],
        ['an empty doi', '<arxiv:doi></arxiv:doi>', ''],
        ['a whitespace-only doi', '<arxiv:doi>   </arxiv:doi>', ''],
        ['an empty journal_ref beside a real doi', '<arxiv:doi>10.1/x</arxiv:doi><arxiv:journal_ref></arxiv:journal_ref>', 'Published version DOI: 10.1/x'],
        ['an empty doi beside a real journal_ref', '<arxiv:doi></arxiv:doi><arxiv:journal_ref>J 1</arxiv:journal_ref>', 'Journal ref: J 1'],
        ['a whitespace-only doi beside a real journal_ref', '<arxiv:doi>  </arxiv:doi><arxiv:journal_ref>J 1</arxiv:journal_ref>', 'Journal ref: J 1'],
    ])('%s is left out of extra, exactly as an absent one is', async (_label, elements, extra) => {
        const { resolver } = arxivSetup(() => atom(`<author><name>A B</name></author>${elements}`));

        const found = await resolver.lookupIds([ID]);

        expect(found.get(ID)?.fields.extra).toBe(extra === '' ? undefined : extra);
        expect(Object.keys(found.get(ID)?.fields ?? {}).includes('extra')).toBe(extra !== '');
    });

    test.each([
        // eslint-disable-next-line unicorn/error-message -- the empty message is the input under test
        ['an Error with an empty message', new Error(''), ''],
        ['an Error with padded text', new Error('  x  '), '  x  '],
        ['a string', 'boom', 'boom'],
        ['undefined', undefined, 'undefined'],
    ] as [string, unknown, string][])('a fetch that rejects with %s is named verbatim in both halves of the failure', async (_label, thrown, text) => {
        const { resolver } = arxivSetup(async () => {
            throw thrown;
        });

        const error = await caughtMetadata(resolver.lookupIds([ID]));

        expect(readerText(error)).toBe(`arXiv lookup failed: export API ${text}; abs page for ${ID} ${text}`);
    });

    test('a later shorter abs Retry-After does not shorten an existing abs cooldown', async () => {
        const first = deferred<Response>();
        const started = deferred<void>();
        let absHits = 0;
        const { resolver, clock } = arxivSetup(route(() => status(429, 'slow'), async () => {
            absHits += 1;
            if(absHits === 1) {
                started.resolve();
                return first.promise;
            }
            return status(503, 'busy', absHits === 2 ? { 'Retry-After': '600' } : {});
        }));

        // A is in flight on its abs page; B gets the long cooldown first, then A's short one arrives.
        const a = caughtMetadata(resolver.lookupIds([ID]));
        await started.promise;
        await caughtMetadata(resolver.lookupIds([ID]));
        first.resolve(status(503, 'busy', { 'Retry-After': '10' }));
        await a;
        clock.advance(500_000 - (clock.now() - NOW));
        const third = await caughtMetadata(resolver.lookupIds([ID]));

        expect(readerText(third)).toContain('abs page for 1706.03762 backing off (Retry-After)');
        expect(absHits).toBe(2);
    });
});

describe('CrossrefResolver LLM mutants', () => {
    function resolverFor(items: unknown[]) {
        const { fetch } = recordingFetch(() => json({ status: 'ok', 'message-type': 'work-list', message: { items } }));
        return new CrossrefResolver({ fetch, now: () => NOW, timeoutSignal: () => new AbortController().signal });
    }

    test('works are keyed by their lowercased DOI', async () => {
        const found = await resolverFor([{ DOI: '10.1234/ABC.Def', title: ['T'] }]).lookupDois(['10.1234/abc.def']);

        expect([...found.keys()]).toEqual(['10.1234/abc.def']);
    });

    test('a person with no family name is their name when they have one, else their given name; a blank name counts as absent', async () => {
        const found = await resolverFor([{
            DOI:    '10.1234/x',
            author: [
                { name: 'The Consortium', given: 'G' },
                { name: ' Padded ', given: 'G' },
                { name: '', given: 'Solo' },
                { name: ' \t\n', given: 'Cher' },
                { name: ' ', given: 'Ada', family: 'Lovelace' },
                { name: '', family: 'Mononym' },
                { name: '', given: '' },
                { name: '  ' },
            ],
        }]).lookupDois(['10.1234/x']);

        expect(found.get('10.1234/x')?.creators).toEqual([
            { creatorType: 'author', name: 'The Consortium' },
            { creatorType: 'author', name: ' Padded ' },
            { creatorType: 'author', name: 'Solo' },
            { creatorType: 'author', name: 'Cher' },
            { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
            { creatorType: 'author', firstName: '', lastName: 'Mononym' },
        ]);
    });

    test('a book editor with only a name keeps the editor creator type', async () => {
        const found = await resolverFor([{
            DOI:    '10.1234/x',
            type:   'book',
            editor: [{ name: 'Editorial Board' }],
        }]).lookupDois(['10.1234/x']);

        expect(found.get('10.1234/x')?.creators).toEqual([{ creatorType: 'editor', name: 'Editorial Board' }]);
    });
});

describe('parseCitationMeta LLM mutants', () => {
    const PAGE = 'https://journal.example.org/articles/42';
    const ACCESSED = '2026-09-27 12:00:00';

    function head(tags: string) {
        return parseCitationMeta(`<html><head>${tags}</head><body></body></html>`, PAGE, ACCESSED);
    }

    test('a meta tag with both name and property is filed under its name', () => {
        const meta = head('<meta name="citation_doi" property="og:other" content="10.1234/x">');

        expect(meta.doi).toBe('10.1234/x');
    });

    test.each([
        ['splits "Last, First" at the first comma', 'Doe, Jr., John', { firstName: 'Jr., John', lastName: 'Doe' }],
        ['splits "First Middle Last" at the last space', 'John Ronald Tolkien', { firstName: 'John Ronald', lastName: 'Tolkien' }],
    ])('an author name %s', (_label, value, expected) => {
        const meta = head(`<meta name="citation_author" content="${value}">`);

        expect(meta.item.creators).toEqual([{ creatorType: 'author', ...expected }]);
    });
});

describe('identifier LLM mutants', () => {
    test.each([
        ['a relative DOI path', '/10.1038/nature14539'],
        ['a relative arXiv path', '/abs/1706.03762'],
    ])('%s is a plain URL, never resolved against a DOI host', (_label, url) => {
        expect(classifyUrl(url)).toEqual({ kind: 'url', url });
    });

    test.each<[string, string, ReturnType<typeof classifyUrl>]>([
        ['doi.org', 'https://doi.org:8443/10.1038/nature14539', { kind: 'doi', doi: '10.1038/nature14539' }],
        ['arxiv.org', 'https://arxiv.org:8443/abs/1706.03762', { kind: 'arxiv', arxiv: { id: '1706.03762' } }],
    ])('a %s link on a non-default port is still that host', (_label, url, expected) => {
        expect(classifyUrl(url)).toEqual(expected);
    });

    test.each([
        ['an old-style id', '10.48550/arXiv.hep-th/9901001', 'arxiv:hep-th/9901001'],
        ['a categorised old-style id', '10.48550/arXiv.math.GT/0309136', 'arxiv:math.gt/0309136'],
        ['a versioned new-style id', '10.48550/arXiv.1706.03762v7', 'arxiv:1706.03762'],
    ])('an arXiv-minted DOI for %s folds to its arXiv key', (_label, doi, key) => {
        expect([...identityKeys({ DOI: doi })]).toEqual([key]);
    });
});
