/**
 * Agent/Workflow naming hook.
 *
 * Every Claude Code process on the machine, sub-agents and workflows included, registers in one
 * shared peer registry that `ListAgents` reads. Izzy's system prompt says that a listed name WITHOUT
 * the `Izzy-` prefix is most likely one of Craig's own sessions and should be left alone. That is
 * only true if everything Izzy launches has the prefix, so this `PreToolUse` hook adds it:
 *
 * - `Agent`: to `name`, or as `Izzy-<subagent_type>-<n>` when there is none. A missing
 *   `subagent_type` becomes {@link DEFAULT_SUBAGENT_TYPE}.
 * - `Workflow`: `Izzy-workflow-`, to the `name:` literal of the script's `meta` object. A script it
 *   does not recognise is left as it is ({@link META_NAME_PATTERN}).
 *
 * The hook never throws and always continues: a naming failure must never block a launch.
 *
 * @module agent/hooks/agent-naming
 */
import type { HookCallbackMatcher, HookEvent, PreToolUseHookInput, PreToolUseHookSpecificOutput } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@hughescr/logger';

/** The prefix that marks a registry entry as Izzy's, rather than one of Craig's own sessions. */
const IZZY_PREFIX = 'Izzy-';

/** Prefix stamped onto a workflow's `meta.name`. Starts with {@link IZZY_PREFIX}, so a re-run is a no-op. */
const IZZY_WORKFLOW_PREFIX = 'Izzy-workflow-';

/**
 * Sub-agent type a bare `Agent` launch is routed to. The effort tiers are registered as sub-agent
 * types in `agent/session/query-options.ts`, and each one carries Isambard's sub-agent system
 * prompt (identity, quota rules, reporting contract). A launch with no `subagent_type` would
 * otherwise get the SDK's generic agent, with none of that — so `high`, the ordinary substantive
 * tier, is the default.
 */
const DEFAULT_SUBAGENT_TYPE = 'high';

/**
 * Matches the `name:` string literal inside a workflow script's `meta` object:
 * `[export const] meta = { … name: '<value>' … }`.
 *
 * It rather misses than matches the WRONG `name`, which would leave the real one without a prefix
 * while reporting success. So it starts at the start of a line, because a `meta = {` can also be in a
 * comment or a string, and no brace may come before `name`, because a nested object can have its own
 * `name`. A `meta` whose `name` comes after a nested object does not match.
 */
const META_NAME_PATTERN = /^([ \t]*(?:[a-z]+[ \t]+)*meta\s*=\s*\{[^{}]*?\bname\s*:\s*)(['"`])([^'"`\n]*)\2/m;

/** Dependencies for {@link createAgentNamingHooks}. */
export interface CreateAgentNamingHooksParams {
    /** Only `warn` is ever called — an unreadable tool input degrades to a logged no-op. */
    logger: Pick<Logger, 'warn'>
}

/** What the hook returns: always `continue`, plus the rewritten input when there was one. */
interface AgentNamingHookResult {
    'continue':          boolean
    hookSpecificOutput?: PreToolUseHookSpecificOutput
}

/** The tool input as a plain record, or `undefined` when it is not an object (an array is not a record). */
function asRecord(toolInput: unknown): Record<string, unknown> | undefined {
    if(toolInput === null || typeof toolInput !== 'object' || Array.isArray(toolInput)) {
        return undefined;
    }
    return toolInput as Record<string, unknown>;
}

/** `value` when it is a non-empty string, else `undefined`. */
function nonEmptyString(value: unknown): string | undefined {
    // Stryker disable next-line llm: value is narrowed to string by the first operand, for which length === 0 and !length are the same predicate.
    if(typeof value !== 'string' || value.length === 0) {
        return undefined;
    }
    return value;
}

/**
 * Rewrites the workflow script's `meta.name` literal, or returns `undefined` when there is
 * nothing to do (no `meta` name literal, or one that already carries the prefix).
 */
function renameWorkflowScript(script: string): string | undefined {
    const match = META_NAME_PATTERN.exec(script);
    if(match === null) {
        return undefined;
    }
    const whole = match[0];
    // META_NAME_PATTERN has three mandatory capture groups, so a successful exec supplies 1-3.
    const prefix = match[1]!;
    const quote = match[2]!;
    const name = match[3]!;
    if(name.startsWith(IZZY_PREFIX)) {
        return undefined;
    }
    // Spliced at `match.index` rather than through `script.replace(whole, …)`: a string pattern
    // rewrites the FIRST TEXTUAL occurrence of `whole`, which — now that the pattern is anchored
    // to a line start — can sit earlier in the script (inside a comment or a string literal) than
    // the declaration actually matched.
    return `${script.slice(0, match.index)}${prefix}${quote}${IZZY_WORKFLOW_PREFIX}${name}${quote}${script.slice(match.index + whole.length)}`;
}

/**
 * Creates the `PreToolUse` hook matcher that stamps the `Izzy-` prefix onto every sub-agent and
 * workflow this session launches.
 * @param params See {@link CreateAgentNamingHooksParams}.
 * @returns A partial hook map with a single `PreToolUse` entry.
 */
export function createAgentNamingHooks(params: CreateAgentNamingHooksParams): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    const { logger } = params;
    let anonymousCount = 0;

    /**
     * The name for an `Agent` launch, or `undefined` when the model's own name already fits.
     * `subagentType` is the type the launch will actually run under (the model's own, or the
     * default), so an invented name says which tier ran.
     */
    function agentName(input: Record<string, unknown>, subagentType: string): string | undefined {
        const given = nonEmptyString(input.name);
        if(given === undefined) {
            anonymousCount += 1;
            return `${IZZY_PREFIX}${subagentType}-${anonymousCount}`;
        }
        if(given.startsWith(IZZY_PREFIX)) {
            return undefined;
        }
        return `${IZZY_PREFIX}${given}`;
    }

    /** The rewritten tool input for this launch, or `undefined` to leave the input alone. */
    function rewrite(toolName: string, toolInput: unknown): Record<string, unknown> | undefined {
        const input = asRecord(toolInput);
        if(input === undefined) {
            return undefined;
        }
        if(toolName === 'Agent') {
            const explicitType = nonEmptyString(input.subagent_type);
            // Stryker disable next-line llm: nonEmptyString returns a non-empty string or undefined, so ?? and || select the same operand.
            const subagentType = explicitType ?? DEFAULT_SUBAGENT_TYPE;
            const name = agentName(input, subagentType);
            if(name === undefined && explicitType !== undefined) {
                return undefined;
            }
            const renamed = name === undefined ? input : { ...input, name };
            return { ...renamed, subagent_type: subagentType };
        }
        if(toolName === 'Workflow') {
            const script = nonEmptyString(input.script);
            if(script === undefined) {
                return undefined;
            }
            const renamed = renameWorkflowScript(script);
            return renamed === undefined ? undefined : { ...input, script: renamed };
        }
        return undefined;
    }

    return {
        PreToolUse: [
            {
                hooks: [
                    async (hookInput): Promise<AgentNamingHookResult> => {
                        try {
                            const { tool_name: toolName, tool_input: toolInput } = hookInput as PreToolUseHookInput;
                            const updatedInput = rewrite(toolName, toolInput);
                            if(updatedInput === undefined) {
                                return { 'continue': true };
                            }
                            return { 'continue': true, hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } };
                        } catch (error) {
                            logger.warn({ error }, 'agent-naming PreToolUse hook failed');
                        }
                        return { 'continue': true };
                    },
                ],
            },
        ],
    };
}
