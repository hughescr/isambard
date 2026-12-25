/**
 * Call the tools of an in-process Claude Agent SDK MCP server (`createSdkMcpServer()`) in tests.
 *
 * {@link callTool} is the one for the tests of a tool: it checks the arguments as the server does and
 * runs the handler. {@link callSdkTool} and {@link listSdkTools} go through a real MCP client and the
 * server's own request handlers — the ones that the SDK forwards the CLI's `mcp_message` control
 * requests into — for tests of the installed SDK itself.
 */
import type { McpSdkServerConfigWithInstance, McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
// eslint-disable-next-line import-x-js/no-extraneous-dependencies -- test-only helper; the MCP client is a devDependency by design
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
// eslint-disable-next-line import-x-js/no-extraneous-dependencies -- test-only helper; the MCP client is a devDependency by design
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
// eslint-disable-next-line import-x-js/no-extraneous-dependencies -- test-only helper; the MCP client is a devDependency by design
import { CallToolResultSchema, type CallToolResult, type Tool, type ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';

/** A tool as the SDK registered it. */
export interface RegisteredTool {
    description: string
    annotations: ToolAnnotations
    inputSchema: z.ZodObject<Record<string, z.ZodType>>
    handler:     (args: Record<string, unknown>) => Promise<CallToolResult>
    _meta?:      Record<string, unknown>
}

/**
 * The registered tools of `server`, by name. Their handlers are called as the model would call them:
 * the arguments are checked, and defaults filled in, by the tool's registered input schema. Arguments
 * that the real server refuses make the call reject, so that no test passes with a call that cannot happen.
 */
export function registeredTools(server: McpServerConfig): Record<string, RegisteredTool> {
    // Double cast: the SDK keeps the registry private, and types the instance of only one kind of server.
    const { instance } = server as unknown as { instance: { _registeredTools: Record<string, RegisteredTool> } };
    return Object.fromEntries(Object.entries(instance._registeredTools).map(([name, tool]) => [name, {
        ...tool,
        handler: async args => tool.handler(await tool.inputSchema.parseAsync(args)),
    }]));
}

/** The version that `server` reports to a client. */
export function serverVersion(server: McpSdkServerConfigWithInstance): string {
    // Double cast: the SDK keeps the server's own description private.
    return (server.instance as unknown as { server: { _serverInfo: { version: string } } }).server._serverInfo.version;
}

/** The tool `name` of `server`, from {@link registeredTools}. */
export function getTool(server: McpServerConfig, name: string): RegisteredTool {
    const tools: Partial<Record<string, RegisteredTool>> = registeredTools(server);
    const tool = tools[name];
    if(tool === undefined) {
        throw new Error(`The server has no tool "${name}"`);
    }
    return tool;
}

/** Calls the tool `name` of `server` with arguments that the real server would accept. */
export async function callTool(server: McpServerConfig, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    return getTool(server, name).handler(args);
}

/** A function that calls the tool `name` of `server`, as {@link callTool} does. */
export function getToolHandler(server: McpServerConfig, name: string): (args?: Record<string, unknown>) => Promise<CallToolResult> {
    return async args => callTool(server, name, args);
}

async function withSdkMcpClient<T>(server: McpSdkServerConfigWithInstance, use: (client: Client) => Promise<T>): Promise<T> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverTransport);
    const client = new Client({ name: 'sdk-mcp-test-client', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
        return await use(client);
    } finally {
        await client.close();
    }
}

/**
 * Call one tool with raw, unparsed arguments exactly as the model would send them.
 * @param server The SDK MCP server config returned by a `create*MCPServer()` factory
 * @param name The registered tool name
 * @param args The raw tool arguments
 * @returns The tool result, including the `isError` result an input-validation failure produces
 */
export async function callSdkTool(server: McpSdkServerConfigWithInstance, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    return withSdkMcpClient(server, async client => client.callTool({ name, arguments: args }, CallToolResultSchema) as Promise<CallToolResult>);
}

/**
 * List the tools exactly as the server advertises them to the model (`tools/list`).
 * @param server The SDK MCP server config returned by a `create*MCPServer()` factory
 * @returns The advertised tool definitions, including their JSON input schemas
 */
export async function listSdkTools(server: McpSdkServerConfigWithInstance): Promise<Tool[]> {
    return withSdkMcpClient(server, async (client) => {
        const listed = await client.listTools();
        return listed.tools;
    });
}
