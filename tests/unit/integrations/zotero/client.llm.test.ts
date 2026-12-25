/**
 * Mutation-kill tests for `src/integrations/zotero/client.ts` against the LLM mutants (#157): values
 * passed through verbatim (a username, a key, a thrown value), exact truthiness of `deleted`, the
 * failure Zotero reports for the right object of a chunk, the path named by a missing Total-Results,
 * duplicate keys, ordering, and the off-by-one edges of the completeness checks. The fake library
 * answers; no network, no real timers.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { FakeZoteroServer, TEST_API_KEY, fakeKey, json, type RecordedCall } from '../../../helpers/zotero-fake';
import { InvariantViolationError, withReaderText, ZoteroError } from '@/errors';
import { ZoteroClient } from '@/integrations/zotero/client';

function setup(configure?: (server: FakeZoteroServer) => void) {
    const server = new FakeZoteroServer();
    configure?.(server);
    const client = new ZoteroClient({
        apiKey:        TEST_API_KEY,
        groupId:       6_692_257,
        fetch:         server.fetch,
        sleep:         server.clock.sleep,
        now:           server.clock.now,
        timeoutSignal: () => new AbortController().signal,
    });
    return { server, client };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    throw new Error('expected a rejection');
}

function params(call: RecordedCall): URLSearchParams {
    return new URL(call.url).searchParams;
}

function pathOf(call: RecordedCall): string {
    return new URL(call.url).pathname.replace('/groups/6692257', '');
}

function posts(server: FakeZoteroServer): RecordedCall[] {
    return server.calls.filter(call => call.method === 'POST');
}

const ITEM = fakeKey(1);
const OTHER = fakeKey(2);
const SEARCH = { limit: 25, start: 0, sort: 'dateAdded', direction: 'asc' } as const;

afterEach(() => {
    jest.restoreAllMocks();
});

describe('ZoteroClient LLM mutants: values passed through verbatim', () => {
    test.each([
        ['a username with surrounding spaces, untouched', ' alice ', undefined, ' alice '],
        ['a username with surrounding spaces, untouched even beside a creator', ' alice ', 'bob', ' alice '],
        ['a single-character username, untouched even beside a creator', 'a', 'bob', 'a'],
        ['an empty username: the creator', '', 'bob', 'bob'],
        ['a whitespace-only username: the creator', ' \t\n ', 'bob', 'bob'],
        ['a single-space username: the creator', ' ', 'bob', 'bob'],
        ['an empty username with no creator: nobody', '', undefined, undefined],
        ['a whitespace-only username with an empty creator: nobody', '  ', '', undefined],
        ['an empty username with a whitespace-only creator: nobody', '', '  ', undefined],
    ])('a conflict reports the last modifier as %s', async (_label, username, creator, expected) => {
        const { client } = setup((s) => {
            s.addItem({ key: ITEM, version: 5 }, {
                lastModifiedByUser: { username },
                ...creator === undefined ? {} : { createdByUser: { username: creator } },
            });
        });

        const [outcome] = await client.modifyItems([{ key: ITEM, expectedVersion: 4, apply: data => data }]);

        expect(outcome).toEqual({ key: ITEM, status: 'conflict', expectedVersion: 4, currentVersion: 5, ...expected === undefined ? {} : { lastModifiedBy: expected } });
        expect(Object.hasOwn(outcome, 'lastModifiedBy')).toBe(expected !== undefined);
    });

    test('a key with surrounding whitespace is not a key, and nothing is requested', async () => {
        const { server, client } = setup();

        const error = await caught(client.getItems([`${ITEM} `]));

        expect(error).toBeInstanceOf(InvariantViolationError);
        expect(server.calls).toHaveLength(0);
    });

    test.each([
        // eslint-disable-next-line unicorn/error-message -- the empty message is the input under test
        ['an Error with an empty message', new Error(''), ''],
        ['an Error with a fuller text for the reader', withReaderText(new Error('own words'), 'the full text'), 'the full text'],
        ['a string', 'boom', 'boom'],
        ['undefined', undefined, 'undefined'],
        ['a symbol', Symbol('s'), 'Symbol(s)'],
        ['a plain object', { a: 1 }, '[object Object]'],
        ['a number', 42, '42'],
    ] as [string, unknown, string][])('a re-read that rejects with %s is reported by its text for the reader', async (_label, thrown, text) => {
        const { client } = setup();
        jest.spyOn(ZoteroClient.prototype, 'getItems').mockRejectedValueOnce(thrown);

        const outcomes = await client.cleanupPlaceholders([{ key: ITEM, createdVersion: 1, md5: 'a'.repeat(32) }]);

        expect(outcomes).toEqual([{ key: ITEM, outcome: 'indeterminate', detail: `could not re-read the attachment: ${text}` }]);
    });
});

describe('ZoteroClient LLM mutants: deleted is exactly true or 1', () => {
    test.each([['1'], ['yes'], [2]])('an item with deleted %p is not in the trash, so restoring it writes nothing', async (deleted) => {
        const { server, client } = setup((s) => {
            s.addItem({ key: ITEM, deleted });
        });

        const outcomes = await client.setItemsDeleted([{ key: ITEM }], false);

        expect(outcomes).toEqual([{ key: ITEM, status: 'unchanged' }]);
        expect(posts(server)).toHaveLength(0);
    });
});

describe('ZoteroClient LLM mutants: write results', () => {
    test('each object of a chunk gets its own failure, matched by its position', async () => {
        const { client } = setup((s) => {
            s.addItem({ key: ITEM, version: 3 });
            s.addItem({ key: OTHER, version: 3 });
            s.override = (call) => {
                if(call.method !== 'POST') {
                    return undefined;
                }
                return json({
                    successful: { '0': { key: ITEM, version: 4, data: { key: ITEM, version: 4, itemType: 'journalArticle' } } },
                    unchanged:  {},
                    failed:     { '1': { key: OTHER, code: 400, message: 'bad field' } },
                });
            };
        });

        const outcomes = await client.modifyItems([
            { key: ITEM, apply: data => ({ ...data, title: 'x' }) },
            { key: OTHER, apply: data => ({ ...data, title: 'y' }) },
        ]);

        expect(outcomes.map(outcome => outcome.status)).toEqual(['updated', 'failed']);
        expect(outcomes[1]).toEqual({ key: OTHER, status: 'failed', code: 400, message: 'bad field' });
    });

    test('a key twice in one batch is reported by the repeated key, not the first one', async () => {
        const { server, client } = setup();

        const error = await caught(client.modifyItems([
            { key: ITEM, apply: () => 'unchanged' },
            { key: OTHER, apply: () => 'unchanged' },
            { key: OTHER, apply: () => 'unchanged' },
        ])) as ZoteroError;

        expect(error).toBeInstanceOf(ZoteroError);
        expect(error.message).toBe(`${OTHER} appears more than once in one batch; combine the edits`);
        expect(error.context).toEqual({ key: OTHER });
        expect(server.calls).toHaveLength(0);
    });
});

describe('ZoteroClient LLM mutants: reads', () => {
    test.each([
        ['the trash', { inTrash: true }, '/items/trash'],
        ['a collection', { collectionKey: fakeKey(7) }, `/collections/${fakeKey(7)}/items/top`],
    ])('a missing Total-Results names the path read in %s', async (_label, where, path) => {
        const { client } = setup((s) => {
            s.override = () => json([]);
        });

        const error = await caught(client.searchItems({ ...SEARCH, ...where })) as ZoteroError;

        expect(error.message).toBe(`Zotero did not report Total-Results for ${path}`);
    });

    test('the same parent key twice is read once', async () => {
        const { server, client } = setup((s) => {
            s.addItem({ key: ITEM, itemType: 'attachment' });
        });

        const children = await client.getChildren([ITEM, ITEM]);

        expect([...children.keys()]).toEqual([ITEM]);
        expect(server.calls.filter(call => pathOf(call) === `/items/${ITEM}/children`)).toHaveLength(1);
    });

    test('a keyed read that is short by exactly one object is incomplete', async () => {
        const { client } = setup((s) => {
            s.addItem({ key: ITEM });
            s.override = () => json([{ key: ITEM, version: 1, data: { key: ITEM, version: 1, itemType: 'book' } }], { headers: { 'Total-Results': '2' } });
        });

        const error = await caught(client.getItems([ITEM, OTHER])) as ZoteroError;

        expect(error.message).toBe('incomplete keyed read from /items: Zotero reported 2 results but returned 1');
    });

    test('a key asked for twice and not found is missing once', async () => {
        const { client } = setup();

        const result = await client.getItems([ITEM, ITEM]);

        expect(result).toEqual({ items: [], missing: [ITEM] });
    });

    test('a paged read keeps going while pages come back short but not empty', async () => {
        const keys = [fakeKey(10), fakeKey(11), fakeKey(12)];
        const { client } = setup((s) => {
            s.override = (call) => {
                if(pathOf(call) !== '/collections') {
                    return undefined;
                }
                const key = keys[Number(params(call).get('start'))];
                return json(
                    [{ key, version: 1, data: { key, version: 1, name: key, parentCollection: false } }],
                    { headers: { 'Total-Results': '3' } }
                );
            };
        });

        const collections = await client.listCollections({ includeTrashed: false });

        expect(collections.map(collection => collection.key)).toEqual(keys);
    });

    test('the top-level scan returns items in request order, first page first', async () => {
        const keys = Array.from({ length: 150 }, (_, i) => fakeKey(i));
        const { client } = setup((s) => {
            for(const [i, key] of keys.entries()) {
                s.addItem({ key, dateAdded: `2026-01-01T00:00:${String(i).padStart(3, '0')}Z` });
            }
        });

        const { items } = await client.scanTopItems();

        expect(items.map(item => item.key)).toEqual(keys);
    });

    test('a library that changes during the rescan fails with a Zotero error', async () => {
        const { client } = setup((s) => {
            for(let i = 0; i < 150; i++) {
                s.addItem({ key: fakeKey(i) });
            }
            s.override = (call) => {
                if(params(call).get('start') === '100') {
                    s.libraryVersion++;
                }
                return undefined;
            };
        });

        const error = await caught(client.scanTopItems());

        expect(error).toBeInstanceOf(ZoteroError);
    });
});

describe('ZoteroClient LLM mutants: placeholders and downloads', () => {
    test('placeholder outcomes follow the order of the entries, not the order they were decided in', async () => {
        const ours = 'a'.repeat(32);
        const { client } = setup((s) => {
            s.addItem({ key: ITEM, version: 5, itemType: 'attachment' });
            s.addItem({ key: OTHER, version: 6, itemType: 'attachment', md5: ours });
        });

        const outcomes = await client.cleanupPlaceholders([
            { key: ITEM, createdVersion: 5, md5: ours },
            { key: OTHER, createdVersion: 5, md5: ours },
        ]);

        expect(outcomes).toEqual([
            { key: ITEM, outcome: 'trashed' },
            { key: OTHER, outcome: 'completed' },
        ]);
    });

    test('a stored file whose response has no body downloads as zero bytes, whatever the cap', async () => {
        const { client } = setup((s) => {
            s.addItem({ key: ITEM, itemType: 'attachment' });
            s.override = (call) => {
                if(pathOf(call) !== `/items/${ITEM}/file`) {
                    return undefined;
                }
                return new Response(null, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
            };
        });

        const result = await client.downloadAttachmentFile(ITEM, 1000);

        expect(result.bytes).toHaveLength(0);
        expect(result.contentType).toBe('application/pdf');
    });
});
