# Adding a new platform

How to add a communication platform, so that Izzy can use it with tools, see it in the history of a person, and have their actions there logged. Copy from the existing platforms: Bluesky (`src/integrations/bsky/`) is the most complete example. [architecture.md](architecture.md) explains the parts.

Work through the steps in order. In the examples the platform is `yourplatform`. Many lists are exhaustive: once the name is in them, `bun run typecheck` shows the places that still miss it.

## 1. The module and its boundaries

In `boundaries.config.mjs`:

1. Add the folder to `modules`: `yourplatform: 'src/integrations/yourplatform'`. A folder that is not in the list is a lint error.
2. Add what it may import to `allow`: `yourplatform: ['utils', 'errors', 'config', 'storage', 'services']`.
3. Connect it to `agent`, in both directions. If types are enough, add `allowTypeOnly` entries, as `email` has. Only if it must call agent functions at runtime, add `allow` entries, as `bsky` has.
4. Add it to `APP_MAY_IMPORT`, so that `src/app/` and `src/index.ts` can use it.
5. If its approval cards need its types, add it to the list of `discord`. Never the other way: a platform must not import `discord`, nor `discord.js` or `@discordjs/*`.

`bun run lint` reports each import that is not allowed.

## 2. Settings and errors

1. Add the settings to the schema in `src/config/schemas.ts`, and read them in `src/config/loader.ts`. Put each variable name in the list there: `SECRET_ENV_VAR_NAMES` for a secret, `PLAIN_ENV_VAR_NAMES` for the rest.
2. A secret comes from 1Password through a reference in `isambard.op.env`. **Create the field in 1Password first**: a reference to a missing field stops the start of Izzy.
3. Put the error classes in `src/errors/yourplatform.ts`, below `IsambardError`, and export them from `@/errors`. Do not make an `errors.ts` in the integration folder. Example: `src/errors/bsky.ts`.

## 3. The client

In `src/integrations/yourplatform/`:

- `types.ts`: the types of the platform (posts, messages, users).
- `client.ts`: wraps the SDK or the HTTP API. It gets its credentials through the constructor, returns the types of `types.ts`, and throws the errors of step 2.
- `index.ts`: exports only what other modules need. `bun dead-code` reports the rest.

Add the platform to `serviceNameSchema` in `src/services/types.ts`, so that its health is watched and its tools are refused during an outage. Connect it to the health registry and the reconnection loop as the other services are, in `src/index.ts` and `src/app/`.

## 4. Contacts

In `src/storage/contacts/types.ts`:

1. Add the platform to `platformTypeSchema`. The value of such an identifier is what a person uses there (a handle, an address). The history provider gets exactly this value.
2. If the platform has an internal ID that Izzy must not see, add an optional field to `contactInternalSchema`. `stripInternal()` removes it before a tool returns a contact.

This rule is about contacts. A tool may show a native ID when another tool needs it back.

## 5. History

1. Add the platform to `knownPlatformSchema` in `src/agent/history-providers/types.ts`. Then add its cases to the two switches in `coordinator.ts` in that folder: its label, and `buildHistoryScope`. If the provider needs a field of `_internal`, add a variant to `HistoryScope` for it.
2. Write `src/integrations/yourplatform/history-provider.ts`, which implements `PlatformHistoryProvider`:

```typescript
export class YourPlatformHistoryProvider implements PlatformHistoryProvider {
    readonly platform = 'yourplatform';

    constructor(private readonly client: YourPlatformClient) {}

    async fetchHistory(params: HistoryFetchParams): Promise<HistoryFetchResult> {
        try {
            // Also honour params.startTime and params.endTime.
            const { items, more } = await this.client.getMessages(params.identifier, params.maxMessages ?? 10);
            return {
                platform:  'yourplatform',
                entries:   items.map((item): HistoryEntry => ({ platform: 'yourplatform', timestamp: item.createdAt, summary: item.text })),
                coverage:  'complete',
                truncated: more,
                failures:  [],
            };
        } catch (err: unknown) {
            logger.warn({ err }, 'YourPlatformHistoryProvider: failed to fetch history');
            return {
                platform:  'yourplatform',
                entries:   [],
                coverage:  'unavailable',
                truncated: false,
                failures:  [{ source: 'messages', category: 'transient', error: err }],
            };
        }
    }
}
```

Izzy must be able to tell "nothing there" from "could not look":

- Never throw, and never return an empty `complete` result after a failure. Use `unavailable` when nothing could be read, and `partial` when some sources failed, with one entry in `failures` for each. The search for a channel or a conversation is a source too: catch its failure on its own.
- The model reads `source`, so put nothing private in it. `error` stays internal.
- Read pages until the time window is covered or the data ends. If a limit of your own stops you before that, set `truncated: true`.

Examples: `src/integrations/bsky/history-provider.ts`, and `src/integrations/discord/history-provider.ts` for `partial`.

## 6. Tools

Only if Izzy can act on the platform or read from it on request. Write `src/agent/yourplatform-mcp-server.ts`, like `src/agent/bsky-mcp-server.ts`:

1. Use `createSdkMcpServer`, and declare the tools with a maker from `src/agent/mcp-helpers.ts`:

   ```typescript
   const tool = createToolMaker({ needs: { service: 'yourplatform', healthRegistry, reconnectionLoop } });
   ```

   It refuses a call while the service is down, and answers for a handler that throws. For tools that can need an approval, make a second maker that also has `approvalService: 'discord'`.
2. Return results only with `mcpTextResult`, `mcpJsonResult`, `mcpErrorResult` and `mcpRefusal` from the same file.
3. Put the default of an input in its zod schema (`.default(5)`), not in the handler, and name it in `.describe()`.
4. In tests, call the tools with `callTool` or `getToolHandler` from `tests/helpers/sdk-mcp-client.ts`, which check the input as the real server does.
5. Add the server to two tables in the tests: `SERVERS` in `tests/integration/tool-servers-in-an-outage.test.ts`, and `serverFactories` in `tests/unit/agent/mcp-tool-input-schema-guard.test.ts`, with each default in `defaultedFields`.

## 7. Actions that need an approval

What is approved must come from your own store, never from the text of the card, and a request must be decided only once.

1. In the integration, store the checked request before the card is posted, and offer plain operations to approve and to reject it (`src/integrations/bsky/approval-request-backend.ts` and `outbound-approvals.ts`). The approval takes the request out of the store and records the action in one transaction, through `ApprovedRequestWriter`. A new table is a new schema version: see `src/storage/sqlite/schema.ts` and [storage-operations.md](storage-operations.md).
2. Add the type of the action to `approvedOutboundActionTypeSchema` in `src/services/approved-outbound-action/types.ts`. In `executor.ts` in that folder, add it to `requiredServiceFor` and `sentActivityFor`.
3. In `src/app/approved-action-handlers.ts`, add the handler that sends it, and the check that finds out whether an unconfirmed send arrived.
4. Write the card, its buttons and its form in `src/integrations/discord/approvals/`, as a subclass of `DiscordOutboundApprovalInteractionHandler` (see `bsky-adapter.ts`).

## 8. The activity log

Add the types to `ActivityType` in `src/agent/activity-types.ts`: `yourplatform-sent`, and for approvals `yourplatform-send-approved` and `yourplatform-rejected`. An entry must say only what has happened:

| Entry | Who logs it, and when |
|---|---|
| `*-sent`, direct action | The tool, after the client call succeeded. |
| `*-send-approved` | The approval service, after the approval is stored. It never logs `*-sent`. |
| `*-sent`, approved action | The executor, after the send succeeded and was recorded (`sentActivityFor`). |
| `*-rejected` | The approval service, after the rejection is stored. |

The log must never hold up or break the action:

```typescript
void activityLogger.log({ type: 'yourplatform-sent', summary: `Message sent to ${recipient}`, tags: ['yourplatform', recipient] }).catch((err: unknown) => {
    logger.warn({ err }, 'Activity log failed');
});
```

## 9. Wiring

1. `src/index.ts`: create the client, only when the platform is configured, and add the history provider in `createHistoryCoordinator`.
2. `src/app/mcp-servers.ts`: add an optional group to `MCPServersOptions`, fill it in `src/index.ts`, and return the server from `createMcpServerInstances`.
3. `src/agent/session/query-options.ts`: add the name to `SessionMcpServerName` **and** to `OPTIONAL_MCP_SERVER_ORDER`. Without the second, Izzy sees the tools but has no permission to use them.
4. Pass the activity logger to the approval service and to the executor.

## 10. Checks

- [ ] Tests for the client, the history provider, the tools and the approvals
- [ ] `bun run test`, `bun run typecheck` and `bun run lint` without a finding
- [ ] `bun dead-code` without an unused export
- [ ] `bun mutate` at 100% (what that does not cover in new functions: [mutation-testing.md](mutation-testing.md))
- [ ] The platform is in `docs/architecture.md`
