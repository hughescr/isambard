import { beforeEach, describe, expect, jest, test } from 'bun:test';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { makeHealthRegistry } from '../../helpers/fake-health-registry';
import { printedCalls } from '../../helpers/printed-log';
import { callTool, listSdkTools } from '../../helpers/sdk-mcp-client';
import { mockLogger } from '../../setup';
import { createToolMaker, mcpRefusal, toolFailingWith } from '@/agent/mcp-helpers';
import { WildDuckError, withReaderText } from '@/errors';
import type { ReconnectionLoop } from '@/services';

const refusal = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });
const OK: CallToolResult = { content: [{ type: 'text', text: 'ok' }] };

const BSKY_OFFLINE = refusal('The bsky service is currently offline. A reconnection attempt is in progress. You can retry this tool call — retrying will trigger an immediate reconnection attempt.');
const NO_APPROVALS = refusal('The bsky service is online, but discord (needed for admin approval) is currently offline. Write operations requiring approval are unavailable.');

const triggerNow = jest.fn(async () => true);
const reconnectionLoop = { triggerNow } as unknown as ReconnectionLoop; // boundary cast: the check only ever asks for a reconnection

const handler = jest.fn(async (_args: { count: number }): Promise<CallToolResult> => OK);

/** A tool called `myTool` from `maker`, called with `{ count: 7 }`. */
async function run(maker: ReturnType<typeof createToolMaker>): Promise<CallToolResult> {
    return maker('myTool', 'My tool', { count: z.number() }, handler).handler({ count: 7 }, undefined);
}

describe('createToolMaker', () => {
    beforeEach(() => {
        mockLogger.warn.mockClear();
        triggerNow.mockClear();
        handler.mockReset().mockResolvedValue(OK);
    });

    test('declares the tool with its name, description, input schema and annotations', async () => {
        const annotations = { title: 'My Tool', readOnlyHint: true };
        const server = createSdkMcpServer({ name: 's', tools: [createToolMaker()('myTool', 'My tool', { count: z.number().describe('How many') }, handler, { annotations })] });

        expect(await listSdkTools(server)).toMatchObject([{
            name:        'myTool',
            description: 'My tool',
            annotations,
            inputSchema: { properties: { count: { type: 'number', description: 'How many' } }, required: ['count'] },
        }]);
        expect(await callTool(server, 'myTool', { count: 7 })).toBe(OK);
    });

    test('without a service, gives the handler its arguments and returns its result', async () => {
        expect(await run(createToolMaker())).toBe(OK);
        expect(handler.mock.calls).toEqual([[{ count: 7 }]]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test.each([
        ['nothing watches the service',                 undefined,                                                { approvalService: 'discord' }, OK,            0],
        ['the service is up',                           { bsky: true, discord: false },                           {},                             OK,            0],
        ['the service is down',                         { bsky: false, discord: true },                           {},                             BSKY_OFFLINE,  1],
        ['the service and the approval service are up', { bsky: true, discord: true },                            { approvalService: 'discord' }, OK,            0],
        ['only the approval service is down',           { bsky: true, discord: false },                           { approvalService: 'discord' }, NO_APPROVALS,  0],
        ['only the approval service is up',             { bsky: false, discord: true },                           { approvalService: 'discord' }, BSKY_OFFLINE,  1],
    ] as const)('with a service, when %s', async (_title, available, approval, answer, reconnections) => {
        const healthRegistry = available && makeHealthRegistry({ available });
        const result = await run(createToolMaker({ needs: { service: 'bsky', healthRegistry, reconnectionLoop, ...approval } }));

        expect(result).toEqual(answer);
        expect(handler).toHaveBeenCalledTimes(answer === OK ? 1 : 0);
        expect(triggerNow).toHaveBeenCalledTimes(reconnections);
    });

    test('reads the health of the service at each call, not when the tool is declared', async () => {
        const healthRegistry = makeHealthRegistry();
        const declared = createToolMaker({ needs: { service: 'bsky', healthRegistry, reconnectionLoop } })('myTool', 'My tool', { count: z.number() }, handler);

        expect(await declared.handler({ count: 1 }, undefined)).toEqual(BSKY_OFFLINE);
        healthRegistry.isAvailable = () => true;
        expect(await declared.handler({ count: 1 }, undefined)).toBe(OK);
    });

    test.each([
        ['an Error with its message',    new Error('oops'),                                     'oops'],
        ['an Error with its fuller text', withReaderText(new Error('short'), 'the whole story'), 'the whole story'],
        ['anything else as text',        42,                                                    '42'],
    ])('answers %s and logs the value itself when the handler rejects', async (_title, thrown, text) => {
        handler.mockRejectedValue(thrown);

        expect(await run(createToolMaker())).toEqual(refusal(`Error: ${text}`));
        expect(mockLogger.warn.mock.calls).toEqual([[{ tool: 'myTool', error: thrown }, 'MCP tool error']]);
    });

    test.each<[string, unknown]>([
        ['an error of other software', new Error('PRIVATE text')],
        ['the fuller text of an own error', withReaderText(new WildDuckError('own words'), 'PRIVATE text')],
        ['a thrown text', 'PRIVATE text'],
    ])('shows Izzy %s, and prints none of it in the log', async (_title, thrown) => {
        handler.mockRejectedValue(thrown);

        expect(await run(createToolMaker())).toEqual(refusal('Error: PRIVATE text'));
        const lines = printedCalls('warn').join('\n');
        expect(lines).toContain('MCP tool error');
        expect(lines).not.toContain('PRIVATE');
    });

    test('gives a failure to the server\'s own answer, with the tool name, instead of the standard one', async () => {
        const thrown = new Error('oops');
        handler.mockRejectedValue(thrown);
        const onFailure = jest.fn(() => refusal('sorry'));

        expect(await run(createToolMaker({ onFailure }))).toEqual(refusal('sorry'));
        expect(onFailure.mock.calls as unknown[]).toEqual([['myTool', thrown]]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('answers a handler that throws before it returns a promise', async () => {
        handler.mockImplementation(() => {
            throw new Error('at once');
        });
        expect(await run(createToolMaker())).toEqual(refusal('Error: at once'));
    });
});

test('toolFailingWith answers a failure with its own words and the error\'s fullest text, and logs nothing', async () => {
    mockLogger.warn.mockClear();
    handler.mockReset().mockRejectedValueOnce(withReaderText(new Error('short'), 'disk full')).mockRejectedValueOnce('plain').mockResolvedValueOnce(OK);
    const maker = toolFailingWith('Error viewing memory');

    expect(await run(maker)).toEqual(refusal('Error viewing memory: disk full'));
    expect(await run(maker)).toEqual(refusal('Error viewing memory: plain'));
    expect(await run(maker)).toBe(OK);
    expect(mockLogger.warn).not.toHaveBeenCalled();
});

test('the tests\' own callTool fills in defaults, and rejects what the real server would refuse', async () => {
    handler.mockReset().mockResolvedValue(OK);
    const server = createSdkMcpServer({ name: 's', tools: [createToolMaker()('myTool', 'My tool', { count: z.number().default(3) }, handler)] });

    await callTool(server, 'myTool', { other: true });
    await expect(callTool(server, 'myTool', { count: 'many' })).rejects.toThrow('expected number, received string');
    await expect(callTool(server, 'noTool')).rejects.toThrow('The server has no tool "noTool"');
    expect(handler.mock.calls).toEqual([[{ count: 3 }]]);
});

test('mcpRefusal is an error result with exactly its text', () => {
    expect(mcpRefusal('Memory not found')).toEqual(refusal('Memory not found'));
});
