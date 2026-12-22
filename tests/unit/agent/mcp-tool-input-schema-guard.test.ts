/**
 * Guard: every MCP tool schema must behave the same at the Agent SDK's input validator as the
 * schema `tools/list` advertises to the model.
 *
 * The Claude Agent SDK's `createSdkMcpServer()` hands each tool's raw zod shape to its bundled MCP
 * server, which wraps it in the object schema of the zod copy bundled inside the SDK. That object
 * schema is what `tools/call` validates arguments against, while `tools/list` advertises a JSON
 * schema generated from the same shape. The installed SDK supports `.default()` and `z.record()`
 * with the project's zod, but a future SDK upgrade can reintroduce version skew: older bundles
 * rejected omitted defaulted fields during `tools/call` or failed to list record fields.
 * Handler-level tests bypass both paths, so this guard lists each server's tools through the real
 * SDK server and parses arguments with the same registered schemas used by `tools/call`.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import * as agent from '../../../src/agent';
import { listSdkTools } from '../../helpers/sdk-mcp-client';

type SafeParseResult = { success: true, data: Record<string, unknown> } | { success: false, error: { issues: { path: PropertyKey[] }[] } };

/** The object schema the SDK's `tools/call` handler validates a tool's arguments against. */
interface RegisteredToolInstance {
    _registeredTools: Record<string, {
        inputSchema: { safeParseAsync: (args: unknown) => Promise<SafeParseResult> }
    }>
}

function registeredTools(server: McpSdkServerConfigWithInstance): RegisteredToolInstance['_registeredTools'] {
    return (server.instance as unknown as RegisteredToolInstance)._registeredTools;
}

// Construction only registers tools, so empty stand-ins are enough for every dependency; no
// handler runs in this file. The memory server gets no vector deps (its search_content tool is
// registered without them) and gets revision ports, which register the three revision tools.
const serverFactories: Record<string, () => McpSdkServerConfigWithInstance> = {
    createBrowserMCPServer:       () => agent.createBrowserMCPServer({} as never),
    createBskyMCPServer:          () => agent.createBskyMCPServer({} as never),
    createCaldavMCPServer:        () => agent.createCaldavMCPServer({} as never),
    createContactsMCPServer:      () => agent.createContactsMCPServer({} as never),
    createDiscordInboxMCPServer:  () => agent.createDiscordInboxMCPServer({} as never, {} as never),
    createDiscordMCPServer:       () => agent.createDiscordMCPServer({} as never),
    createEmailMCPServer:         () => agent.createEmailMCPServer({} as never),
    createHealthMCPServer:        () => agent.createHealthMCPServer({} as never),
    createMediaMCPServer:         () => agent.createMediaMCPServer(),
    createMemoryMCPServer:        () => agent.createMemoryMCPServer({} as never, { keywordSearch: () => [], revisions: { listRevisions: () => [], getRevision: () => undefined } }),
    createPersonContextMCPServer: () => agent.createPersonContextMCPServer({} as never),
    createWikipediaMCPServer:     () => agent.createWikipediaMCPServer(),
    createZoteroMCPServer:        () => agent.createZoteroMCPServer({} as never),
};

/**
 * Every top-level tool field declared with a zod `.default()`: the value `tools/list` advertises as
 * its `default`, and the smallest arguments that otherwise pass validation. Omitting the field must
 * be accepted and must hand the handler this value.
 */
const defaultedFields = [
    { factory: 'createBrowserMCPServer', tool: 'getLinks',              field: 'containerSelector',  value: 'body',         args: {} },
    { factory: 'createBskyMCPServer',    tool: 'getFeed',               field: 'includeProcessed',   value: false,          args: {} },
    { factory: 'createBskyMCPServer',    tool: 'getAuthorFeed',         field: 'includeProcessed',   value: false,          args: { actor: 'alice.bsky.social' } },
    { factory: 'createBskyMCPServer',    tool: 'getNotifications',      field: 'includeProcessed',   value: false,          args: {} },
    { factory: 'createEmailMCPServer',   tool: 'sendEmail',             field: 'senderProfile',      value: 'formal',       args: { to: 'a@example.com', subject: 's', body: 'b' } },
    { factory: 'createEmailMCPServer',   tool: 'replyToEmail',          field: 'senderProfile',      value: 'formal',       args: { message: 'CleanInbox:42', body: 'b', mode: 'reply' } },
    { factory: 'createEmailMCPServer',   tool: 'amendAndResubmitDraft', field: 'senderProfile',      value: 'formal',       args: { message: 'Drafts:42' } },
    { factory: 'createMemoryMCPServer',  tool: 'search_content',        field: 'limit',              value: 5,              args: { query: 'q' } },
    { factory: 'createMemoryMCPServer',  tool: 'search_content',        field: 'mode',               value: 'hybrid',       args: { query: 'q' } },
    { factory: 'createMemoryMCPServer',  tool: 'listRevisions',         field: 'limit',              value: 20,             args: {} },
    { factory: 'createZoteroMCPServer',  tool: 'searchLibrary',         field: 'inTrash',            value: false,          args: {} },
    { factory: 'createZoteroMCPServer',  tool: 'searchLibrary',         field: 'limit',              value: 25,             args: {} },
    { factory: 'createZoteroMCPServer',  tool: 'searchLibrary',         field: 'start',              value: 0,              args: {} },
    { factory: 'createZoteroMCPServer',  tool: 'searchLibrary',         field: 'sort',               value: 'dateModified', args: {} },
    { factory: 'createZoteroMCPServer',  tool: 'searchLibrary',         field: 'direction',          value: 'desc',         args: {} },
    { factory: 'createZoteroMCPServer',  tool: 'getItems',              field: 'includeChildren',    value: true,           args: { keys: ['ITEM2345'] } },
    { factory: 'createZoteroMCPServer',  tool: 'getItems',              field: 'includeAnnotations', value: true,           args: { keys: ['ITEM2345'] } },
    { factory: 'createZoteroMCPServer',  tool: 'listCollections',       field: 'includeTrashed',     value: false,          args: {} },
    { factory: 'createZoteroMCPServer',  tool: 'addPapers',             field: 'attachPdf',          value: true,           args: { papers: [{ doi: '10.1000/xyz' }] } },
] as const;

/** Servers built, and their `tools/list` responses fetched, once for all tests: construction only registers tools. */
const built = new Map<string, McpSdkServerConfigWithInstance>();
const advertised = new Map<string, Tool[]>();

describe('SDK MCP tool input schema guard', () => {
    beforeAll(async () => {
        await Promise.all(Object.entries(serverFactories).map(async ([factoryName, create]) => {
            const server = create();
            built.set(factoryName, server);
            advertised.set(factoryName, await listSdkTools(server));
        }));
    });

    test('the guard covers every MCP server factory the agent barrel exports', () => {
        const byName = (a: string, b: string): number => a.localeCompare(b);
        const exported = Object.keys(agent).filter(name => /^create\w+MCPServer$/.test(name)).toSorted(byName);

        expect(exported).toEqual(Object.keys(serverFactories).toSorted(byName));
    });

    test('the memory server registers search_content even with no vector store or embedder, and no semantic_search', () => {
        const names = advertised.get('createMemoryMCPServer')!.map(tool => tool.name);

        expect(names).toContain('search_content');
        expect(names).not.toContain('semantic_search');
    });

    test('search_content requires only its query, defaults limit and mode, and validates supplied values', async () => {
        const searchContent = advertised.get('createMemoryMCPServer')!.find(tool => tool.name === 'search_content')!;
        const schema = registeredTools(built.get('createMemoryMCPServer')!).search_content.inputSchema;

        const [minimal, atCap, overCap, badMode] = await Promise.all([
            schema.safeParseAsync({ query: 'q' }),
            schema.safeParseAsync({ query: 'q', limit: 50, mode: 'semantic' }),
            schema.safeParseAsync({ query: 'q', limit: 51 }),
            schema.safeParseAsync({ query: 'q', mode: 'both' }),
        ]);

        expect(searchContent.inputSchema.required).toEqual(['query']);
        expect(minimal.success && minimal.data).toEqual({ query: 'q', limit: 5, mode: 'hybrid' });
        expect(atCap.success && atCap.data).toEqual({ query: 'q', limit: 50, mode: 'semantic' });
        expect(overCap.success).toBe(false);
        expect(badMode.success).toBe(false);
    });

    test('the revision tools advertise only revision as required (listRevisions: nothing), accept the omitted optionals, cap limit at 50 and take only positive whole revision numbers', async () => {
        const memory = advertised.get('createMemoryMCPServer')!;
        const requiredOf = (name: string): string[] | undefined => memory.find(tool => tool.name === name)!.inputSchema.required;
        const schemas = registeredTools(built.get('createMemoryMCPServer')!);

        const [listEmpty, listAll, atCap, overCap, view, viewZero, viewFraction, restore, restoreMissing] = await Promise.all([
            schemas.listRevisions.inputSchema.safeParseAsync({}),
            schemas.listRevisions.inputSchema.safeParseAsync({ path: '/state/a', query: 'q', limit: 1 }),
            schemas.listRevisions.inputSchema.safeParseAsync({ limit: 50 }),
            schemas.listRevisions.inputSchema.safeParseAsync({ limit: 51 }),
            schemas.viewRevision.inputSchema.safeParseAsync({ revision: 3 }),
            schemas.viewRevision.inputSchema.safeParseAsync({ revision: 0 }),
            schemas.viewRevision.inputSchema.safeParseAsync({ revision: 1.5 }),
            schemas.restoreRevision.inputSchema.safeParseAsync({ revision: 3 }),
            schemas.restoreRevision.inputSchema.safeParseAsync({}),
        ]);

        expect(requiredOf('listRevisions')).toBeUndefined();
        expect(requiredOf('viewRevision')).toEqual(['revision']);
        expect(requiredOf('restoreRevision')).toEqual(['revision']);
        expect(listEmpty.success && listEmpty.data).toEqual({ limit: 20 });
        expect(listAll.success && listAll.data).toEqual({ path: '/state/a', query: 'q', limit: 1 });
        expect(atCap.success).toBe(true);
        expect(overCap.success).toBe(false);
        expect(view.success && view.data).toEqual({ revision: 3 });
        expect(viewZero.success).toBe(false);
        expect(viewFraction.success).toBe(false);
        expect(restore.success && restore.data).toEqual({ revision: 3 });
        expect(restoreMissing.success).toBe(false);
    });

    test('every field a registered SDK tool advertises as optional is accepted when omitted', async () => {
        const perTool = await Promise.all([...advertised].flatMap(([factoryName, tools]) => tools.map(async (tool) => {
            const required = new Set(tool.inputSchema.required);
            // The same object schema, parsed the same way, as the SDK's tools/call input validation.
            const parsed = await registeredTools(built.get(factoryName)!)[tool.name].inputSchema.safeParseAsync({});
            const rejectedFields = parsed.success ? [] : parsed.error.issues.map(issue => String(issue.path[0]));
            return rejectedFields.filter(name => !required.has(name)).map(field => `${factoryName}: ${tool.name}.${field}`);
        })));

        expect(perTool.length).toBeGreaterThan(80);
        expect(perTool.flat()).toEqual([]);
    });

    test('tools/list advertises exactly the defaulted fields listed here, with their defaults, and none of them required', () => {
        const advertisedDefaults = [...advertised].flatMap(([factoryName, tools]) => tools.flatMap(tool => Object.entries(tool.inputSchema.properties ?? {})
            .filter(([, schema]) => 'default' in schema)
            .map(([field, schema]) => ({
                id:       `${factoryName} ${tool.name}.${field}`,
                value:    Reflect.get(schema, 'default') as unknown,
                required: (tool.inputSchema.required ?? []).includes(field),
            }))));

        // Object equality ignores key order, so this pins the exact set of ids and each default value.
        expect(Object.fromEntries(advertisedDefaults.map(entry => [entry.id, entry.value]))).toEqual(
            Object.fromEntries(defaultedFields.map(entry => [`${entry.factory} ${entry.tool}.${entry.field}`, entry.value]))
        );
        expect(advertisedDefaults.filter(entry => entry.required)).toEqual([]);
    });

    test.each(defaultedFields.map(entry => [`${entry.factory} ${entry.tool}.${entry.field}`, entry] as const))('%s is accepted when omitted and defaults for the handler', async (_title, { factory, tool, field, value, args }) => {
        const parsed = await registeredTools(built.get(factory)!)[tool].inputSchema.safeParseAsync(args);

        expect(parsed.success).toBe(true);
        expect(parsed.success && parsed.data[field]).toEqual(value);
    });

    test('a record-typed field (zotero updateItems fields) is accepted with string values and rejected with others', async () => {
        const updateItems = registeredTools(built.get('createZoteroMCPServer')!).updateItems.inputSchema;
        const update = { key: 'ITEM2345', version: 4 };

        const [accepted, rejected] = await Promise.all([
            updateItems.safeParseAsync({ updates: [{ ...update, fields: { title: 'T', abstractNote: 'A' } }] }),
            updateItems.safeParseAsync({ updates: [{ ...update, fields: { title: 7 } }] }),
        ]);

        expect(accepted.success && accepted.data).toEqual({ updates: [{ ...update, fields: { title: 'T', abstractNote: 'A' } }] });
        expect(rejected.success).toBe(false);
    });

    test('a record-typed field (zotero updateItems fields) accepts an empty map', async () => {
        const parsed = await registeredTools(built.get('createZoteroMCPServer')!).updateItems.inputSchema.safeParseAsync({
            updates: [{ key: 'ITEM2345', version: 4, fields: {} }],
        });

        expect(parsed.success).toBe(true);
        expect(parsed.success && parsed.data).toEqual({ updates: [{ key: 'ITEM2345', version: 4, fields: {} }] });
    });

    test('zotero addItems takes 1 to 50 items', async () => {
        const inputSchema = registeredTools(built.get('createZoteroMCPServer')!).addItems.inputSchema;

        const parsed = await Promise.all([0, 1, 50, 51].map(async count => inputSchema.safeParseAsync({
            items: Array.from({ length: count }, () => ({ itemType: 'report', title: 'T' })),
        })));

        expect(parsed.map(result => result.success)).toEqual([false, true, true, false]);
    });

    test('the zotero addItems fields map takes string values only and is advertised that way', async () => {
        const inputSchema = registeredTools(built.get('createZoteroMCPServer')!).addItems.inputSchema;
        const item = { itemType: 'report', title: 'T' };

        const [accepted, rejected] = await Promise.all([
            inputSchema.safeParseAsync({ items: [{ ...item, fields: { institution: 'I' } }, item] }),
            inputSchema.safeParseAsync({ items: [{ ...item, fields: { institution: 7 } }] }),
        ]);

        expect(accepted.success && accepted.data).toEqual({ items: [{ ...item, fields: { institution: 'I' } }, item] });
        expect(rejected.success).toBe(false);
        const addItems = advertised.get('createZoteroMCPServer')!.find(tool => tool.name === 'addItems')!;
        const items = addItems.inputSchema.properties!.items as { items: { properties: Record<string, unknown> } };
        expect(items.items.properties.fields).toEqual({
            description:          'Other fields valid for the item type, e.g. {"institution": "...", "abstractNote": "..."}; an invalid name is reported with the valid ones',
            type:                 'object',
            propertyNames:        { type: 'string' },
            additionalProperties: { type: 'string' },
        });
    });

    test('tools/list advertises the zotero updateItems fields map as an object whose values are strings', () => {
        const updateItems = advertised.get('createZoteroMCPServer')!.find(tool => tool.name === 'updateItems')!;
        const updates = updateItems.inputSchema.properties!.updates as { items: { properties: Record<string, unknown> } };

        expect(updates.items.properties.fields).toMatchObject({ type: 'object', additionalProperties: { type: 'string' } });
    });
});
