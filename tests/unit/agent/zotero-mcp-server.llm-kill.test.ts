/**
 * Mutation-kill tests for the LLM-proposed survivors in `zotero-mcp-server.ts` (#157): the order in
 * which a repeated key is reported, what a second-phase failure carries, edits that must not touch
 * non-notes, items with no `tags`, annotation counting on a PDF with a child note, and a collection
 * moved to the top level with no rename.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import pLimit from 'p-limit';
import { createZoteroMCPServer, type ZoteroMCPServerDeps } from '../../../src/agent/zotero-mcp-server';
import { withReaderText } from '../../../src/errors';
import { callSdkTool } from '../../helpers/sdk-mcp-client';
import { FakeZoteroServer, clientFor } from '../../helpers/zotero-fake';
import { textContent } from '../../setup';

type ZoteroMcp = ReturnType<typeof createZoteroMCPServer>;

function setup(configure?: (server: FakeZoteroServer) => void): { server: FakeZoteroServer, deps: ZoteroMCPServerDeps, mcp: ZoteroMcp } {
    const server = new FakeZoteroServer();
    configure?.(server);
    const deps: ZoteroMCPServerDeps = {
        client:             clientFor(server),
        metadata:           { lookupDois: async () => new Map(), lookupArxiv: async () => new Map() },
        maxStoredFileBytes: 5000,
        izzyUserId:         21_862_647,
        addPapersLock:      pLimit(1),
        hostPolicy:         { allowlist: [] },
    };
    return { server, deps, mcp: createZoteroMCPServer(deps) };
}

async function callText(mcp: ZoteroMcp, name: string, args: Record<string, unknown>): Promise<string> {
    const result = await callSdkTool(mcp, name, args);
    return textContent(result.content[0]);
}

async function callJson(mcp: ZoteroMcp, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return JSON.parse(await callText(mcp, name, args)) as Record<string, unknown>;
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe('repeated keys are reported in the order the lists are given', () => {
    test('trashOrRestore names itemKeys, not collectionKeys, when both repeat a key', async () => {
        const { server, mcp } = setup();

        const text = await callText(mcp, 'trashOrRestore', {
            action:         'trash',
            itemKeys:       ['ITEM2345', 'ITEM2345'],
            collectionKeys: ['CLLA2345', 'CLLA2345'],
        });

        expect(text).toBe('Error: nothing was changed: ITEM2345 appears more than once in itemKeys; combine those changes into one entry');
        expect(server.calls).toEqual([]);
    });
});

describe('a second-phase failure after a first-phase write', () => {
    function twoPhase(s: FakeZoteroServer): void {
        s.addItem({ key: 'ITEM2345', version: 3, title: 'T' });
    }

    test('reports the text for the reader, after what was written', async () => {
        const { deps, mcp } = setup(twoPhase);
        jest.spyOn(deps.client, 'setCollectionsDeleted').mockRejectedValue(withReaderText(new Error('own words'), 'plain refusal'));

        const text = await callText(mcp, 'trashOrRestore', { action: 'trash', itemKeys: ['ITEM2345'], collectionKeys: ['CLLA2345'] });

        const body = JSON.parse(text) as Record<string, unknown>;
        expect(body.error).toBe('trashing or restoring the collections failed: plain refusal. Everything else in this result was already written; do not repeat it.');
        // what was already written comes first, the error last
        expect(Object.keys(body)).toEqual(['items', 'error']);
        expect(body.items).toEqual([expect.objectContaining({ key: 'ITEM2345', status: 'updated' })]);
    });

    test('an Error is reported by its message', async () => {
        const { deps, mcp } = setup(twoPhase);
        jest.spyOn(deps.client, 'setCollectionsDeleted').mockRejectedValue(new Error('collections exploded'));

        const body = await callJson(mcp, 'trashOrRestore', { action: 'trash', itemKeys: ['ITEM2345'], collectionKeys: ['CLLA2345'] });

        expect(body.error).toStartWith('trashing or restoring the collections failed: collections exploded. ');
        expect(Object.keys(body)).toEqual(['items', 'error']);
    });
});

describe('updateItems on an item with no tags field', () => {
    test('adds a tag to an item whose data has no `tags` at all', async () => {
        const { server, mcp } = setup(s => s.addItem({ key: 'ITEM2345', version: 3, title: 'T' }));
        expect('tags' in server.items.get('ITEM2345')!.data).toBe(false);

        const body = await callJson(mcp, 'updateItems', { updates: [{ key: 'ITEM2345', addTags: ['new'] }] });

        expect(body.results).toEqual([{ key: 'ITEM2345', status: 'updated', version: expect.any(Number) as number }]);
        expect(server.items.get('ITEM2345')!.data.tags).toEqual([{ tag: 'new' }]);
    });
});

describe('writeNotes edits', () => {
    test.each(['journalArticle', 'annotation', 'attachment'])('a %s is reported as not a note and is never written', async (itemType) => {
        const { server, mcp } = setup(s => s.addItem({ key: 'ITEM2345', version: 3, itemType, title: 'T' }));

        const body = await callJson(mcp, 'writeNotes', { edit: [{ key: 'ITEM2345', version: 3, text: 'replacement' }] });

        expect(body.edited).toEqual([{ key: 'ITEM2345', status: 'failed', code: 0, message: 'ITEM2345 is not a note' }]);
        expect(server.calls.filter(call => call.method === 'POST')).toEqual([]);
        expect(server.items.get('ITEM2345')!.data.note).toBeUndefined();
    });

    test('stores the edit as note HTML, not as the raw text', async () => {
        const { server, mcp } = setup(s => s.addItem({ key: 'NTE22345', version: 3, itemType: 'note', note: '<p>old</p>' }));

        const body = await callJson(mcp, 'writeNotes', { edit: [{ key: 'NTE22345', version: 3, text: 'one <b>\n\ntwo' }] });

        expect(body.edited).toEqual([expect.objectContaining({ key: 'NTE22345', status: 'updated' })]);
        expect(server.items.get('NTE22345')!.data.note).toBe('<p>one &lt;b&gt;</p><p>two</p>');
    });
});

describe('getItems annotations on a PDF', () => {
    test('counts only the annotations among a PDF attachment\'s children, not its child notes or any other child', async () => {
        const { mcp } = setup((s) => {
            s.addItem({ key: 'STRA2345', itemType: 'attachment', parentItem: 'PDFA2345', linkMode: 'linked_url', title: 'a stray child' });
            s.addItem({ key: 'PRNT2345', itemType: 'journalArticle', title: 'Paper' });
            s.addItem({ key: 'PDFA2345', itemType: 'attachment', parentItem: 'PRNT2345', contentType: 'application/pdf', linkMode: 'imported_file', title: 'PDF' });
            s.addItem({ key: 'ANNA2345', itemType: 'annotation', parentItem: 'PDFA2345', annotationType: 'highlight', annotationText: 'a highlight' });
            s.addItem({ key: 'NTEA2345', itemType: 'note', parentItem: 'PDFA2345', note: '<p>a note on the pdf</p>' });
        });

        const body = await callJson(mcp, 'getItems', { keys: ['PRNT2345'] });

        const [paper] = body.items as { attachments: { key: string, annotationCount: number, annotations: { key: string }[] }[] }[];
        expect(paper.attachments).toHaveLength(1);
        expect(paper.attachments[0].annotationCount).toBe(1);
        expect(paper.attachments[0].annotations.map(annotation => annotation.key)).toEqual(['ANNA2345']);
    });
});

describe('manageCollections', () => {
    test('moving a collection to the top level with no rename is not an empty update', async () => {
        const { server, mcp } = setup((s) => {
            s.addCollection({ key: 'RTTT2345', version: 1, name: 'Root' });
            s.addCollection({ key: 'KIDS2345', version: 1, name: 'Kid', parentCollection: 'RTTT2345' });
        });

        const body = await callJson(mcp, 'manageCollections', { update: [{ key: 'KIDS2345', version: 1, parentKey: null }] });

        expect(body.updated).toEqual([expect.objectContaining({ key: 'KIDS2345', status: 'updated' })]);
        expect(server.collections.get('KIDS2345')!.data.parentCollection).toBe(false);
    });

    test('a move to the top level in the same batch counts when checking another move for a cycle', async () => {
        const { server, mcp } = setup((s) => {
            s.addCollection({ key: 'RTTT2345', version: 1, name: 'Root' });
            s.addCollection({ key: 'KIDS2345', version: 1, name: 'Kid', parentCollection: 'RTTT2345' });
        });

        const body = await callJson(mcp, 'manageCollections', {
            update: [{ key: 'RTTT2345', version: 1, parentKey: 'KIDS2345' }, { key: 'KIDS2345', version: 1, parentKey: null }],
        });

        expect(body.updated).toEqual([expect.objectContaining({ status: 'updated' }), expect.objectContaining({ status: 'updated' })]);
        expect(server.collections.get('KIDS2345')!.data.parentCollection).toBe(false);
        expect(server.collections.get('RTTT2345')!.data.parentCollection).toBe('KIDS2345');
    });
});
