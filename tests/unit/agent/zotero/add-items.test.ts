import { describe, expect, test } from 'bun:test';
import pLimit, { type LimitFunction } from 'p-limit';
import { addItems, type AddItemsDeps, type ItemInput, type ItemResult } from '../../../../src/agent/zotero/add-items';
import { ZoteroError } from '../../../../src/errors';
import { ZOTERO_KEY_PATTERN } from '../../../../src/integrations/zotero';
import { FakeZoteroServer, clientFor, json, status, type RecordedCall } from '../../../helpers/zotero-fake';

const STRUCTURE = { creators: [{ creatorType: 'author', firstName: '', lastName: '' }], extra: '', tags: [], collections: [], relations: {} };
const REPORT = { itemType: 'report', title: '', date: '', institution: '', url: '', ...STRUCTURE };
const CASE = { itemType: 'case', caseName: '', dateDecided: '', ...STRUCTURE };
const TIMEOUT_MESSAGE = 'Zotero request to /items timed out after 30000 ms; the write may or may not have been applied, so re-read before retrying';

function setup(configure?: (server: FakeZoteroServer) => void): { server: FakeZoteroServer, deps: AddItemsDeps } {
    const server = new FakeZoteroServer();
    server.templates.set('report', REPORT);
    server.templates.set('case', CASE);
    configure?.(server);
    return { server, deps: { client: clientFor(server), lock: pLimit(1) } };
}

function pathOf(call: RecordedCall): string {
    return new URL(call.url).pathname.replace('/groups/6692257', '');
}

function isCreate(call: RecordedCall): boolean {
    return call.method === 'POST' && pathOf(call) === '/items';
}

function creates(server: FakeZoteroServer): Record<string, unknown>[][] {
    return server.calls.filter(call => isCreate(call)).map(call => JSON.parse(call.bodyText!) as Record<string, unknown>[]);
}

function report(title: string, extra: Partial<ItemInput> = {}): ItemInput {
    return { itemType: 'report', title, ...extra };
}

function timeout(): Error {
    return Object.assign(new Error('timed out'), { name: 'TimeoutError' });
}

describe('addItems', () => {
    test('creates a full item from the supplied metadata, under a key it chose and version 0', async () => {
        const { server, deps } = setup();

        const results = await addItems(deps, [report('Annual report', {
            date:     '2024-05',
            creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }, { creatorType: 'contributor', name: 'Acme Ltd' }, { creatorType: 'editor', lastName: 'Plato' }],
            fields:   { institution: 'Acme', extra: 'A note' },
        })], { tags: ['scan'], collectionKeys: ['CLLN2345'] });

        const [[sent]] = creates(server);
        expect(sent).toEqual({
            itemType:    'report',
            title:       'Annual report',
            date:        '2024-05',
            institution: 'Acme',
            url:         '',
            extra:       'A note',
            creators:    [
                { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
                { creatorType: 'contributor', name: 'Acme Ltd' },
                { creatorType: 'editor', firstName: '', lastName: 'Plato' },
            ],
            tags:        [{ tag: 'scan' }],
            collections: ['CLLN2345'],
            relations:   {},
            key:         expect.stringMatching(ZOTERO_KEY_PATTERN),
            version:     0,
        });
        expect(results).toEqual([{ status: 'added', key: sent.key as string, title: 'Annual report', itemType: 'report' }]);
    });

    test('creates a bare item with no creators, tags or collections', async () => {
        const { server, deps } = setup();

        await addItems(deps, [report('Bare')], {});

        expect(creates(server)[0][0]).toMatchObject({ title: 'Bare', date: '', creators: [], tags: [], collections: [] });
    });

    test('writes 50 items in one request, with distinct keys, one scan and one template read', async () => {
        const { server, deps } = setup();

        const results = await addItems(deps, Array.from({ length: 50 }, (_, i) => report(`Report ${i}`)), {});

        expect(server.calls.map(call => `${call.method} ${pathOf(call)}`)).toEqual(['GET /items/new', 'GET /items/top', 'POST /items']);
        expect(new Set(creates(server)[0].map(item => item.key)).size).toBe(50);
        expect(results.map(result => result.title)).toEqual(Array.from({ length: 50 }, (_, i) => `Report ${i}`));
        expect(results.every(result => result.status === 'added')).toBe(true);
    });

    test('puts title and date in the fields the item type uses for them', async () => {
        const { server, deps } = setup((s) => {
            s.templates.set('statute', { itemType: 'statute', nameOfAct: '', dateEnacted: '', ...STRUCTURE });
            s.templates.set('email', { itemType: 'email', subject: '', date: '', ...STRUCTURE });
            s.templates.set('patent', { itemType: 'patent', title: '', filingDate: '', issueDate: '', ...STRUCTURE });
        });

        await addItems(deps, ['case', 'statute', 'email', 'patent'].map(itemType => ({ itemType, title: `The ${itemType}`, date: '1999' })), {});

        expect(creates(server)[0]).toEqual([
            expect.objectContaining({ caseName: 'The case', dateDecided: '1999' }),
            expect.objectContaining({ nameOfAct: 'The statute', dateEnacted: '1999' }),
            expect.objectContaining({ subject: 'The email', date: '1999' }),
            expect.objectContaining({ title: 'The patent', issueDate: '1999', filingDate: '' }),
        ]);
    });

    test('accepts a date given only in fields', async () => {
        const { server, deps } = setup();

        const [result] = await addItems(deps, [report('R', { fields: { date: '2020' } })], {});

        expect(result.status).toBe('added');
        expect(creates(server)[0][0].date).toBe('2020');
    });

    describe('invalid items', () => {
        const NO_NAME = 'every creator needs either a name, or a lastName with an optional firstName, not both';

        test.each([
            ['a blank title', report(' '), 'title is blank'],
            ['a note', { itemType: 'note', title: 'N' }, 'itemType note is not created here: use writeNotes'],
            ['an attachment', { itemType: 'attachment', title: 'N' }, 'itemType attachment is not created here: add the parent item, then use attachPdfs'],
            ['an annotation', { itemType: 'annotation', title: 'N' }, 'itemType annotation is not created here: annotations are made in the Zotero reader'],
            ['a nameless creator', report('R', { creators: [{ creatorType: 'author', lastName: 'Ok' }, { creatorType: 'author', firstName: 'Ada' }] }), NO_NAME],
            ['a creator with a blank lastName', report('R', { creators: [{ creatorType: 'author', lastName: ' ' }] }), NO_NAME],
            ['a creator with a blank single name', report('R', { creators: [{ creatorType: 'author', name: ' ' }] }), NO_NAME],
            ['a creator with both kinds of name', report('R', { creators: [{ creatorType: 'author', lastName: 'L', name: 'N' }] }), NO_NAME],
            ['a creator with a firstName and a single name', report('R', { creators: [{ creatorType: 'author', firstName: 'F', name: 'N' }] }), NO_NAME],
        ])('refuses %s without any request', async (_label, input, error) => {
            const { server, deps } = setup();

            const results = await addItems(deps, [input], {});

            expect(results).toEqual([{ status: 'failed', title: input.title, itemType: input.itemType, error }]);
            expect(server.calls).toEqual([]);
        });

        test('names the fields an item type does not have and the ones it does, without a scan or a write', async () => {
            const { server, deps } = setup();

            const results = await addItems(deps, [report('R', { fields: { institution: 'I', volume: '1', tags: 'x' } })], {});

            expect(results).toEqual([{ status: 'failed', title: 'R', itemType: 'report', error: 'not valid for itemType report: volume, tags. Valid fields: title, date, institution, url, extra' }]);
            expect(server.calls.map(call => pathOf(call))).toEqual(['/items/new']);
        });

        test('refuses title or date given twice', async () => {
            const { deps } = setup();

            const results = await addItems(deps, [
                report('R', { fields: { title: 'Other' } }),
                { itemType: 'case', title: 'C', date: '1', fields: { caseName: 'D', dateDecided: '2' } },
            ], {});

            expect(results.map(result => result.error)).toEqual([
                'already set by title or date, so leave out of fields: title',
                'already set by title or date, so leave out of fields: caseName, dateDecided',
            ]);
        });

        test('reports a type with no title or date field through the ordinary field check', async () => {
            const { deps } = setup(s => s.templates.set('odd', { itemType: 'odd', volume: '', ...STRUCTURE }));

            const [result] = await addItems(deps, [{ itemType: 'odd', title: 'T', date: '1' }], {});

            expect(result.error).toBe('not valid for itemType odd: title, date. Valid fields: volume, extra');
        });

        test('adds the valid items around invalid ones and keeps input order', async () => {
            const { server, deps } = setup();

            const results = await addItems(deps, [report(''), report('A'), { itemType: 'nonsense', title: 'X' }, report('B')], {});

            expect(results.map(({ key: _key, ...result }) => result)).toEqual([
                { status: 'failed', title: '', itemType: 'report', error: 'title is blank' },
                { status: 'added', title: 'A', itemType: 'report' },
                { status: 'failed', title: 'X', itemType: 'nonsense', error: 'no Zotero template for nonsense: Zotero rejected the request to /items/new (HTTP 400): Invalid item type' },
                { status: 'added', title: 'B', itemType: 'report' },
            ]);
            const [sent] = creates(server);
            expect(sent.map(item => item.title)).toEqual(['A', 'B']);
            expect([results[1].key, results[3].key]).toEqual(sent.map(item => item.key as string));
        });
    });

    describe('duplicates', () => {
        test('reports an item whose URL is already in the library, Trash included', async () => {
            const { server, deps } = setup(s => s.addItem({ key: 'EXST2345', itemType: 'webpage', title: 'Existing', url: 'https://x.test/r', deleted: 1 }));

            const results = await addItems(deps, [report('R', { fields: { url: 'https://x.test/r/' } })], {});

            expect(results).toEqual([{ status: 'exists', key: 'EXST2345', title: 'Existing', itemType: 'webpage', inTrash: true }]);
            expect(creates(server)).toEqual([]);
        });

        test('reports the same metadata as existing when the new item has no identifier', async () => {
            const { deps } = setup(s => s.addItem({
                key: 'EXST2345', itemType: 'report', title: 'Annual Report ', date: ' 2024', url: 'https://x.test/r', creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'LOVELACE' }, { creatorType: 'editor', name: 'Acme' }],
            }));

            const [result] = await addItems(deps, [report(' annual report', { date: '2024', creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }, { creatorType: 'editor', name: 'Acme' }] })], {});

            expect(result).toMatchObject({ status: 'exists', key: 'EXST2345' });
        });

        test.each<[string, Partial<ItemInput>]>([
            ['title', { title: 'Other' }],
            ['date', { date: '2023' }],
            ['item type', { itemType: 'thesis' }],
            ['creator type', { creators: [{ creatorType: 'editor', firstName: 'Ada', lastName: 'Lovelace' }] }],
            ['first name', { creators: [{ creatorType: 'author', firstName: 'Bob', lastName: 'Lovelace' }] }],
            ['last name', { creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Smith' }] }],
            ['creator form', { creators: [{ creatorType: 'author', name: 'Ada Lovelace' }] }],
            ['number of creators', { creators: [] }],
        ])('adds an item that differs in %s', async (_label, change) => {
            const base = report('R', { date: '2024', creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }] });
            const { deps } = setup((s) => {
                s.templates.set('thesis', { ...REPORT, itemType: 'thesis' });
                s.addItem({ ...base });
            });

            const [result] = await addItems(deps, [{ ...base, ...change }], {});

            expect(result.status).toBe('added');
        });

        test('keeps titles apart that agree only in upper case', async () => {
            const { deps } = setup(s => s.addItem({ key: 'EXST2345', itemType: 'report', title: 'Masse' }));

            const [result] = await addItems(deps, [report('Maße')], {});

            expect(result.status).toBe('added');
        });

        const URL_1 = { url: 'https://x.test/1' };
        const URL_2 = { url: 'https://x.test/2' };
        const bare = report('R');
        const first = report('R', { fields: URL_1 });
        const second = report('R', { fields: URL_2 });

        test.each<[string, Record<string, string>, ItemInput[], ItemResult['status'][]]>([
            ['an item with a URL against one without', {}, [first], ['exists']],
            ['an item with a URL and another title', {}, [report('Other', { fields: URL_1 })], ['added']],
            ['items with different URLs', URL_1, [second], ['added']],
            ['an item with no URL that exists, then one with another URL', URL_1, [bare, second], ['exists', 'added']],
            ['two items with one URL, the second also matching an item without', {}, [report('Other', { fields: URL_1 }), first], ['added', 'exists']],
        ])('compares metadata with the library when either side has no identifier: %s', async (_label, stored, inputs, statuses) => {
            const { deps } = setup(s => s.addItem({ key: 'EXST2345', itemType: 'report', title: 'R', ...stored }));

            const results = await addItems(deps, inputs, {});

            expect(results.map(result => result.status)).toEqual(statuses);
        });

        test.each<[string, ItemInput[], (number | 'added')[]]>([
            ['no URL, then a URL', [bare, first], ['added', 0]],
            ['a URL, then no URL', [first, bare], ['added', 0]],
            ['two different URLs', [first, second], ['added', 'added']],
            ['different URLs around no URL', [first, bare, second], ['added', 0, 'added']],
            ['no URL, then the same URL twice, the second time with its metadata', [bare, report('Other', { fields: URL_1 }), first], ['added', 'added', 0]],
            ['different URLs after no URL', [bare, first, second], ['added', 0, 0]],
            ['no URL, matching the metadata of a duplicate', [first, report('Other', { fields: URL_1 }), report('Other')], ['added', 0, 0]],
            ['two identifiers, then one of them', [report('R', { fields: { extra: 'DOI: 10.1000/d', ...URL_1 } }), report('Other', { fields: URL_1 })], ['added', 0]],
            ['a URL shared with a duplicate', [bare, first, report('Other', { fields: URL_1 })], ['added', 0, 0]],
        ])('compares metadata within a batch when either input has no identifier: %s', async (_label, inputs, expected) => {
            const { server, deps } = setup();

            const results = await addItems(deps, inputs, {});

            expect(results.map(result => result.duplicateOfInput ?? result.status)).toEqual(expected);
            expect(creates(server)[0]).toHaveLength(expected.filter(entry => entry === 'added').length);
        });

        test('points at an earlier input that is already in the library under another title', async () => {
            const { deps } = setup(s => s.addItem({ key: 'EXST2345', title: 'Renamed', ...URL_1 }));

            const results = await addItems(deps, [first, bare], {});

            expect(results).toEqual([
                { status: 'exists', key: 'EXST2345', title: 'Renamed', itemType: 'journalArticle', inTrash: false },
                { status: 'duplicate', duplicateOfInput: 0, title: 'R', itemType: 'report' },
            ]);
        });

        test.each<[string, boolean, (number | ItemResult['status'])[], string[]]>([
            ['is not in the library', false, ['added', 'added', 0], ['A', 'B']],
            ['is in the library', true, ['added', 'exists', 'exists'], ['A']],
        ])('does not join two inputs through a later one that shares an identifier with each, when the second %s', async (_label, stored, expected, written) => {
            const DOI = 'DOI: 10.1000/d';
            const { server, deps } = setup((s) => {
                if(stored) {
                    s.addItem({ key: 'EXST2345', title: 'Stored', extra: DOI });
                }
            });

            const results = await addItems(deps, [
                report('A', { fields: URL_1 }),
                report('B', { fields: { extra: DOI } }),
                report('C', { fields: { ...URL_1, extra: DOI } }),
            ], {});

            expect(results.map(result => result.duplicateOfInput ?? result.status)).toEqual(expected);
            expect(creates(server)[0].map(item => item.title)).toEqual(written);
        });

        test('does not compare with an earlier input that is invalid', async () => {
            const { deps } = setup();

            const results = await addItems(deps, [report('R', { fields: { nonsense: '1' } }), bare], {});

            expect(results.map(result => result.status)).toEqual(['failed', 'added']);
        });

        test('reports a duplicate as failed when the input it repeats was refused', async () => {
            const { server, deps } = setup();
            server.templates.set('report', { ...REPORT, accessDate: '' });

            const results = await addItems(deps, [report('Fine'), report('R', { fields: { accessDate: 'yesterday' } }), bare, report('Fine')], {});

            expect(results.map(result => result.status)).toEqual(['added', 'failed', 'failed', 'duplicate']);
            expect(results[2]).toEqual({ status: 'failed', duplicateOfInput: 1, title: 'R', itemType: 'report', error: 'not added: the same item as input 1 (counting from 0), which ended failed. Settle that input first' });
            expect(creates(server)).toHaveLength(1);
        });

        test('reports a duplicate as failed when the input it repeats is unconfirmed', async () => {
            const { deps } = setup((s) => {
                s.override = (call) => {
                    if(isCreate(call)) {
                        throw timeout();
                    }
                    return undefined;
                };
            });

            const results = await addItems(deps, [bare, bare], {});

            expect(results.map(result => result.status)).toEqual(['unconfirmed', 'failed']);
            expect(results[1].error).toBe('not added: the same item as input 0 (counting from 0), which ended unconfirmed. Settle that input first');
        });

        test('compares single-field creator names', async () => {
            const named = (name: string) => report('R', { creators: [{ creatorType: 'author', name }] });
            const { deps } = setup(s => s.addItem({ ...named('Acme') }));

            const results = await addItems(deps, [named('Acme'), named('Other')], {});

            expect(results.map(result => result.status)).toEqual(['exists', 'added']);
        });

        test('compares the title and date of a type that keeps them elsewhere, against a library item with no creators', async () => {
            const { deps } = setup(s => s.addItem({ key: 'EXST2345', itemType: 'case', caseName: 'A v B', dateDecided: '1999' }));

            const results = await addItems(deps, [
                { itemType: 'case', title: 'A v B', date: '1999' },
                { itemType: 'case', title: 'C v D', date: '1999' },
                { itemType: 'case', title: 'A v B', date: '2000' },
            ], {});

            expect(results.map(result => result.status)).toEqual(['exists', 'added', 'added']);
        });

        test('adds the first of two equal inputs and points the second at it', async () => {
            const { server, deps } = setup();

            const results = await addItems(deps, [report(''), report('Same'), report('Same')], {});

            expect(results[1].status).toBe('added');
            expect(results[2]).toEqual({ status: 'duplicate', duplicateOfInput: 1, title: 'Same', itemType: 'report' });
            expect(creates(server)[0]).toHaveLength(1);
        });

        test('adds nothing when the library cannot be scanned', async () => {
            const { server, deps } = setup((s) => {
                s.override = call => (pathOf(call) === '/items/top' ? status(403, 'Forbidden') : undefined);
            });

            const results = await addItems(deps, [report(''), report('R')], {});

            expect(results).toEqual([
                { status: 'failed', title: '', itemType: 'report', error: 'title is blank' },
                { status: 'failed', title: 'R', itemType: 'report', error: 'duplicate check unavailable: Zotero refused access to /items/top (HTTP 403): the API key is invalid or cannot reach group 6692257. Forbidden; nothing was added' },
            ]);
            expect(creates(server)).toEqual([]);
        });

        test('adds nothing when the library scan returns a short page', async () => {
            const { server, deps } = setup((s) => {
                s.override = call => (pathOf(call) === '/items/top'
                    ? json([], { headers: { 'Total-Results': '1', 'Last-Modified-Version': '1' } })
                    : undefined);
            });

            const results = await addItems(deps, [report('R')], {});

            expect(results).toEqual([{
                status:   'failed',
                title:    'R',
                itemType: 'report',
                error:    'duplicate check unavailable: incomplete duplicate check scan: got 0 distinct top-level items, expected 1; nothing was added',
            }]);
            expect(creates(server)).toEqual([]);
        });
    });

    describe('Zotero\'s answer to the write', () => {
        test('reports a per-item refusal beside the items that were added', async () => {
            const { server, deps } = setup();
            server.templates.set('report', { ...REPORT, accessDate: '' });

            const results = await addItems(deps, [report('Bad', { fields: { accessDate: 'yesterday' } }), report('Good')], {});

            expect(results[0]).toEqual({ status: 'failed', title: 'Bad', itemType: 'report', error: '\'accessDate\' must be in ISO 8601 or UTC \'YYYY-MM-DD[ hh:mm:ss]\' format or \'CURRENT_TIMESTAMP\' (yesterday)' });
            expect(results[1]).toEqual({ status: 'added', key: creates(server)[0][1].key as string, title: 'Good', itemType: 'report' });
            // Every item had an answer, so nothing is read back.
            expect(server.calls.at(-1)!.method).toBe('POST');
        });

        test.each([
            ['a bad API key', 401, 'Zotero refused access to /items (HTTP 401): the API key is invalid or cannot reach group 6692257. no'],
            ['an unprocessable request', 422, 'Zotero rejected the request to /items (HTTP 422): no'],
            ['the last 4xx status', 499, 'Zotero rejected the request to /items (HTTP 499): no'],
            ['an authorisation error', 403, 'Zotero refused access to /items (HTTP 403): the API key is invalid or cannot reach group 6692257. no'],
            ['a rejected request', 400, 'Zotero rejected the request to /items (HTTP 400): no'],
            ['a missing library', 404, 'Zotero has no such object: /items'],
            ['full storage', 413, 'Zotero storage is full or the file exceeds the plan limit; Craig owns the storage plan (HTTP 413)'],
        ])('reports %s as failed once the items are seen not to be there', async (_label, code, error) => {
            const { server, deps } = setup((s) => {
                s.override = call => (isCreate(call) ? status(code, 'no') : undefined);
            });

            const results = await addItems(deps, [report('A'), report('B')], {});

            expect(results).toEqual(['A', 'B'].map(title => ({ status: 'failed', title, itemType: 'report', error })));
            expect(new URL(server.calls.at(-1)!.url).searchParams.get('itemKey')).toBe(creates(server)[0].map(item => item.key).join(','));
        });

        test('reports a refused write as unconfirmed when the items cannot be looked for', async () => {
            const { deps } = setup((s) => {
                s.override = call => (pathOf(call) === '/items' ? status(400, 'no') : undefined);
            });

            const [result] = await addItems(deps, [report('A')], {});

            expect(result.status).toBe('unconfirmed');
            expect(result.error).toStartWith('Zotero rejected the request to /items (HTTP 400): no. Checking for it failed (');
        });

        /** Answers the first create with 503 (after `commit`, if given) and later ones with `then`, or as the library would. */
        function unavailableOnce(s: FakeZoteroServer, commit?: (call: RecordedCall) => void, then?: () => Response): void {
            let sent = 0;
            s.override = (call) => {
                if(!isCreate(call)) {
                    return undefined;
                }
                sent++;
                if(sent > 1) {
                    return then?.();
                }
                commit?.(call);
                return status(503);
            };
        }

        test('finds a write that was applied behind a 503 when its repeat is refused for the used token', async () => {
            const { server, deps } = setup(s => unavailableOnce(s, call => s.respond(call)));

            const [result] = await addItems(deps, [report('A')], {});

            const [[sent], [repeated]] = creates(server);
            expect(creates(server)).toHaveLength(2);
            expect(repeated).toEqual(sent);
            expect(result).toEqual({ status: 'added', key: sent.key as string, title: 'A', itemType: 'report' });
            expect(server.items.size).toBe(1);
        });

        test('finds a write that was applied behind a 503 when its repeat is refused outright', async () => {
            const { server, deps } = setup(s => unavailableOnce(s, call => s.respond(call), () => status(403, 'no')));

            const [result] = await addItems(deps, [report('A')], {});

            expect(result).toEqual({ status: 'added', key: creates(server)[0][0].key as string, title: 'A', itemType: 'report' });
        });

        test('reports a 503 and then a refusal as failed when the item is not there', async () => {
            const { deps } = setup(s => unavailableOnce(s, undefined, () => status(403, 'no')));

            const [result] = await addItems(deps, [report('A')], {});

            expect(result.status).toBe('failed');
        });

        test('finds an item that conflicts because an earlier attempt had already stored it', async () => {
            const { server, deps } = setup(s => unavailableOnce(s, (call) => {
                // The server stopped after the first item, before it recorded the write token.
                const [first] = JSON.parse(call.bodyText!) as unknown[];
                s.respond({ ...call, headers: new Headers(), bodyText: JSON.stringify([first]) });
            }));

            const results = await addItems(deps, [report('A'), report('B')], {});

            const [sent] = creates(server);
            expect(results).toEqual(sent.map(item => ({ status: 'added', key: item.key as string, title: item.title as string, itemType: 'report' })));
            expect(server.items.size).toBe(2);
        });

        test.each([
            [412, 'Item has been modified since specified version'],
            [409, 'Item Already Exists'],
        ])('reports a per-item %i conflict as unconfirmed when the item is not there', async (code, message) => {
            const { server, deps } = setup((s) => {
                s.override = call => (isCreate(call) ? json({ failed: { '0': { code, message }, '1': { code: 409, message: 'Collection not found' } } }) : undefined);
            });

            const results = await addItems(deps, [report('A'), report('B')], {});

            expect(results).toEqual([
                { status: 'unconfirmed', key: creates(server)[0][0].key as string, title: 'A', itemType: 'report', error: `${message}. It was not there when checked, but may still appear: look for this key with getItems before adding it again` },
                { status: 'failed', title: 'B', itemType: 'report', error: 'Collection not found' },
            ]);
        });

        test.each([
            [408, 'Zotero rejected the request to /items (HTTP 408): no'],
            [409, 'Zotero server error on /items (HTTP 409): no; the write may or may not have been applied, so re-read before retrying'],
            [412, 'Zotero rejected a version precondition on /items (HTTP 412): no'],
            [429, 'Zotero rate-limited /items (HTTP 429); retry after ~1s'],
            [503, 'Zotero rate-limited /items (HTTP 503); retry after ~1s'],
            [500, 'Zotero server error on /items (HTTP 500): no; the write may or may not have been applied, so re-read before retrying'],
        ])('reports a write that kept ending in HTTP %i as unconfirmed', async (code, message) => {
            const { deps } = setup((s) => {
                s.override = call => (isCreate(call) ? status(code, 'no') : undefined);
            });

            const [result] = await addItems(deps, [report('A')], {});

            expect(result.status).toBe('unconfirmed');
            expect(result.error).toStartWith(`${message}. It was not there when checked`);
        });

        test('finds the items of a timed-out write by their keys and does not add them again', async () => {
            const { server, deps } = setup((s) => {
                s.override = (call) => {
                    if(isCreate(call)) {
                        s.respond(call);
                        throw timeout();
                    }
                    return undefined;
                };
            });

            const results = await addItems(deps, [report('A'), report('B')], {});

            const [sent] = creates(server);
            expect(creates(server)).toHaveLength(1);
            expect(results).toEqual(sent.map(item => ({ status: 'added', key: item.key as string, title: item.title as string, itemType: 'report' })));
            expect(new URL(server.calls.at(-1)!.url).searchParams.get('itemKey')).toBe(sent.map(item => item.key).join(','));
        });

        test('reports only the items of a timed-out write that are not there as unconfirmed, with the key to check', async () => {
            const { server, deps } = setup((s) => {
                s.override = (call) => {
                    if(isCreate(call)) {
                        const [first] = JSON.parse(call.bodyText!) as unknown[];
                        s.respond({ ...call, bodyText: JSON.stringify([first]) });
                        throw timeout();
                    }
                    return undefined;
                };
            });

            const results = await addItems(deps, [report('A'), report('B')], {});

            const [sent] = creates(server);
            expect(results).toEqual([
                { status: 'added', key: sent[0].key as string, title: 'A', itemType: 'report' },
                { status: 'unconfirmed', key: sent[1].key as string, title: 'B', itemType: 'report', error: `${TIMEOUT_MESSAGE}. It was not there when checked, but may still appear: look for this key with getItems before adding it again` },
            ]);
        });

        test('reports every item as unconfirmed when the check fails too', async () => {
            const { server, deps } = setup((s) => {
                s.override = (call) => {
                    if(isCreate(call)) {
                        throw timeout();
                    }
                    return pathOf(call) === '/items' ? status(403, 'no') : undefined;
                };
            });

            const [result] = await addItems(deps, [report('A')], {});

            expect(result).toEqual({
                status:   'unconfirmed',
                key:      creates(server)[0][0].key as string,
                title:    'A',
                itemType: 'report',
                error:    `${TIMEOUT_MESSAGE}. Checking for it failed (Zotero refused access to /items (HTTP 403): the API key is invalid or cannot reach group 6692257. no): look for this key with getItems before adding it again`,
            });
        });

        test.each([
            ['an unreadable answer', () => status(200, '<html>'), 'unexpected Zotero response shape from /items (not JSON)'],
            ['an answer that leaves an item out', () => json({ successful: {}, unchanged: {}, failed: {} }), 'Zotero returned no result for this item'],
        ])('checks by key after %s', async (_label, answer, message) => {
            const { deps } = setup((s) => {
                s.override = call => (isCreate(call) ? answer() : undefined);
            });

            const [result] = await addItems(deps, [report('A')], {});

            expect(result.status).toBe('unconfirmed');
            expect(result.error).toStartWith(`${message}. It was not there when checked`);
        });

        test.each([
            ['a Zotero error that carries no context', new ZoteroError('odd')],
            ['an error with a status that is not a Zotero one', Object.assign(new Error('odd'), { context: { status: 400 } })],
        ])('checks by key after %s', async (_label, error) => {
            const { deps } = setup();
            deps.client.createItems = async () => {
                throw error;
            };

            const [result] = await addItems(deps, [report('A')], {});

            expect(result.status).toBe('unconfirmed');
            expect(result.error).toStartWith('odd. It was not there when checked');
        });

        test.each([
            ['stored', 'added'],
            ['not stored', 'unconfirmed'],
        ])('checks by key when the answer breaks off with an error that is not a Zotero one, with the item %s', async (stored, expected) => {
            const { server, deps } = setup((s) => {
                s.override = (call) => {
                    if(!isCreate(call)) {
                        return undefined;
                    }
                    if(stored === 'stored') {
                        s.respond(call);
                    }
                    return new Response(new ReadableStream({
                        pull: (controller) => {
                            controller.error(new Error('socket closed'));
                        },
                    }), { status: 200 });
                };
            });

            const [result] = await addItems(deps, [report('A')], {});

            expect(result).toMatchObject({ status: expected, key: creates(server)[0][0].key as string });
        });
    });

    test('does everything inside the shared lock', async () => {
        const { server, deps } = setup();
        const callsAround: number[] = [];
        const lock = async (task: () => Promise<unknown>) => {
            callsAround.push(server.calls.length);
            const result = await task();
            callsAround.push(server.calls.length);
            return result;
        };

        const [result] = await addItems({ ...deps, lock: lock as unknown as LimitFunction }, [report('A')], {});

        expect(result.status).toBe('added');
        expect(callsAround).toEqual([0, 3]);
        expect(server.calls).toHaveLength(3);
    });
});
