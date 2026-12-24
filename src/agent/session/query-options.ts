/**
 * Per-session Agent SDK query options builder.
 *
 * `buildSessionQueryOptions` is the one place that assembles the full SDK `Options` object for
 * a long-lived session query, independent of Discord/perch-specific plumbing (no import from
 * '@/app' — the Oxlint boundaries policy forbids it for the agent layer). agent.ts's `buildQueryOptions`
 * delegates here immediately (P5), spreading in the one-shot path's `abortController`, which
 * has no place in the session core (sessions interrupt via `SessionQuery.interrupt()`, not an
 * AbortController).
 *
 * @module agent/session/query-options
 */
import type { AgentDefinition, HookCallbackMatcher, HookEvent, McpServerConfig, Options, SdkPluginConfig, SettingSource } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import type { SessionRole } from './types';
import { buildSdkEnvironment, type EnvSource } from '@/config';

/**
 * Names of the MCP servers a session may attach, keyed the same way as the resulting
 * `mcpServers`/`allowedTools` entries (`'user-context'` included verbatim, matching the SDK
 * tool-name segment `mcp__user-context__*`).
 */
export type SessionMcpServerName
    = | 'memory'
      | 'discord'
      | 'inbox'
      | 'email'
      | 'bsky'
      | 'caldav'
      | 'wikipedia'
      | 'media'
      | 'contacts'
      | 'user-context'
      | 'browser'
      | 'health'
      | 'zotero';

/** MCP servers configured for a session, by name. Absent/undefined entries are not attached. */
export type SessionMcpServers = Partial<Record<SessionMcpServerName, McpServerConfig>>;

/**
 * Explicit list of built-in tools available to Isambard.
 * Excludes NotebookEdit (not useful for Discord bot) and AskUserQuestion
 * (Izzy decides autonomously based on context and memories). EnterPlanMode/ExitPlanMode
 * are not exposed by the SDK in non-interactive mode, so they are not listed.
 * Memory tools are added via mcpServers configuration.
 */
export const EXPLICIT_TOOLS = [
    // File operations
    'Read',
    'Write',
    'Edit',
    // Search
    'Glob',
    'Grep',
    // Web
    'WebFetch',
    'WebSearch',
    // Execution
    'Bash',
    // Agent spawning. Still required as agent-invokable tools post-Phase-1 hook cutover.
    // Hooks tell us *about* Task lifecycle; the agent still needs permission to invoke
    // TaskOutput/TaskStop to collect/halt background task results.
    'Task',
    'TaskOutput',
    'TaskStop',
    // Task management (new task system)
    'TaskCreate',
    'TaskUpdate',
    'TaskGet',
    'TaskList',
    // Sub-agent coordination: message a named running sub-agent, list them
    'SendMessage',
    'ListAgents',
    // Dynamic workflows: scripted fan-out of sub-agents
    'Workflow',
    // Event watching: stream stdout lines or websocket frames as events
    'Monitor',
    // Deferred tool loading: fetch a deferred tool's schema on demand
    'ToolSearch',
    // Skills
    'Skill',
];

/**
 * Effort tiers registered as sub-agent types, cheapest first. `max` is deliberately not offered:
 * it is model-limited, so a launch naming it can fail on the very models a cheap tier picks.
 */
export const SUBAGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
type SubagentEffort = typeof SUBAGENT_EFFORTS[number];

/** Effort tiers that may not launch further sub-agents or workflows of their own. */
export const LAUNCH_RESTRICTED_EFFORTS = ['low', 'medium'] as const satisfies readonly SubagentEffort[];

function isLaunchRestrictedEffort(effort: SubagentEffort): boolean {
    const restrictedEfforts: readonly SubagentEffort[] = LAUNCH_RESTRICTED_EFFORTS;
    return restrictedEfforts.includes(effort);
}

/**
 * Tools a launch-restricted tier may not call. Three names on purpose: the SDK's launch tool is
 * `Agent` (see `AgentInput` in `sdk-tools.d.ts`, and `agent-naming.ts`, which matches on that
 * name), while {@link EXPLICIT_TOOLS} and {@link buildAllowedTools} list `Task`; disallowing only
 * one of the two would silently leave the cheap tiers able to spawn.
 */
export const SUBAGENT_LAUNCH_TOOLS: readonly string[] = ['Agent', 'Task', 'Workflow'];

/** Model-pinned routes supplied by utraque. Names encode effort because AgentInput cannot. Cross-vendor routes retain their own restricted flag. */
export const CROSS_VENDOR_SUBAGENTS = {
    'astra-high':          { model: 'anthropic-compat.astra', effort: 'high', restricted: false },
    'luna-medium':         { model: 'anthropic-compat.luna', effort: 'medium', restricted: true },
    'terra-high':          { model: 'anthropic-compat.terra', effort: 'high', restricted: false },
    'sol-high':            { model: 'anthropic-compat.sol', effort: 'high', restricted: false },
    'deepseek-flash-low':  { model: 'anthropic-compat.deepseek-flash', effort: 'low', restricted: true },
    'deepseek-flash-high': { model: 'anthropic-compat.deepseek-flash', effort: 'high', restricted: false },
    'deepseek-pro-high':   { model: 'anthropic-compat.deepseek-v4-pro', effort: 'high', restricted: false },
} as const;

/**
 * Builds one Isambard sub-agent definition per effort tier, plus `general-purpose` as an alias of
 * the `high` tier — an explicit `subagent_type: 'general-purpose'` must NOT bypass Isambard's own
 * sub-agent prompt, identity and quota rules the way the old pinned-Sonnet definition did. The
 * name is kept rather than dropped because the SDK and Izzy's skills may still route to it.
 *
 * No tier pins a `model`: the launching `Agent` call carries `model`, and the Agent tool has no
 * `effort` field of its own, so the tier IS the effort knob (see the `## Managing quota` section
 * of both prompts, which teaches exactly that split).
 * @param subagentSystemPrompt Reads the CURRENT sub-agent system prompt — called at every session
 * open and reopen, so a session that reopens after an identity change carries the new identity
 * into everything it launches.
 * @returns The `agents` map for the SDK `Options`, keyed by sub-agent type
 */
export function buildSubagentAgents(subagentSystemPrompt: () => string, includeCrossVendor = true): Record<string, AgentDefinition> {
    const prompt = subagentSystemPrompt();

    /** One tier's definition: the shared prompt, its own effort, and a launch ban for the cheap tiers. */
    function tier(effort: typeof SUBAGENT_EFFORTS[number]): AgentDefinition {
        return {
            description: `General-purpose Isambard sub-agent at ${effort} effort; pass the model on the launch.`,
            prompt,
            effort,
            ...isLaunchRestrictedEffort(effort) ? { disallowedTools: [...SUBAGENT_LAUNCH_TOOLS] } : {},
        };
    }

    const crossVendor = includeCrossVendor
        ? Object.fromEntries(Object.entries(CROSS_VENDOR_SUBAGENTS).map(([name, route]): [string, AgentDefinition] => [name, {
            description: `Utraque ${route.model} sub-agent at ${route.effort} effort; select this named definition and omit the Agent model override.`,
            prompt,
            model:       route.model,
            effort:      route.effort,
            ...(route.restricted ? { disallowedTools: [...SUBAGENT_LAUNCH_TOOLS] } : {}),
        }]))
        : {};

    return {
        ...Object.fromEntries(SUBAGENT_EFFORTS.map((effort): [string, AgentDefinition] => [effort, tier(effort)])),
        'general-purpose': {
            ...tier('high'),
            description: 'General-purpose Isambard sub-agent — the same as `high`; pass the model on the launch.',
        },
        ...crossVendor,
    };
}

/**
 * The name each session role registers in the machine-wide Claude Code peer registry — the
 * string a peer passes to `SendMessage({ to })` and sees in `ListAgents`.
 *
 * Set two ways below, because they are two different things (block-0 probe,
 * 2026-09-09): `Options.title` sets the persisted session
 * title and the `session_title` field on every hook payload, but it NEVER reaches the peer
 * registry (a peer addressed by title got `No agent named 'Izzy-probe-B' is reachable`). The
 * only knob that sets the messaging identity is the `CLAUDE_CODE_SESSION_NAME` environment
 * variable. Both are set to this same string so the two identities cannot drift.
 *
 * Registration needs a writable `/tmp/cc-socks`, where the CLI binds its socket. If it is not
 * writable (in a sandbox, for example), the bind fails without an error from the SDK: the session
 * runs, but no peer can see or message it (same probe).
 *
 * The `Izzy-` prefix is load-bearing: `src/agent/prompts/system-prompt.ts` tells both sessions
 * that a listed peer WITHOUT it is most likely one of Craig's own Claude Code sessions, and
 * `src/agent/hooks/agent-naming.ts` stamps the same prefix on every sub-agent and workflow.
 */
export const SESSION_PEER_NAMES: Record<SessionRole, string> = {
    conversation: 'Izzy-main',
    perch:        'Izzy-perch',
};

/** Cron tools disallowed for every session — cron scheduling stays host-driven, not agent-driven. */
const DISALLOWED_CRON_TOOLS = ['CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup'];

/**
 * Server names appended to the base allowed-tools list when configured, in a fixed order.
 * `memory` is deliberately excluded — `mcp__memory__*` is unconditional in the base list below,
 * matching the one-shot path's historical behaviour.
 */
const OPTIONAL_MCP_SERVER_ORDER: Exclude<SessionMcpServerName, 'memory'>[] = [
    'discord', 'inbox', 'email', 'bsky', 'caldav', 'wikipedia', 'media', 'contacts', 'user-context', 'browser', 'health', 'zotero',
];

/**
 * Builds the mcpServers configuration object from the servers a session was given.
 * @param servers MCP servers configured for this session, by name
 * @returns A record of configured servers, or undefined when none are configured
 */
export function buildMcpServers(servers: SessionMcpServers): Record<string, McpServerConfig> | undefined {
    // Object.entries() on a Partial<Record<...>> loses the "value may be undefined" part of the
    // type (a known TS index-signature-inference quirk), so the array is recast to the accurate
    // shape before filtering.
    const entries = Object.entries(servers) as [SessionMcpServerName, McpServerConfig | undefined][];
    const configured = entries.filter((entry): entry is [SessionMcpServerName, McpServerConfig] => entry[1] !== undefined);
    if(configured.length === 0) {
        return undefined;
    }
    return Object.fromEntries(configured);
}

/**
 * Builds the allowedTools list based on which MCP servers are configured.
 * @param servers MCP servers configured for this session, by name
 * @returns The full allowedTools list for this session
 */
export function buildAllowedTools(servers: SessionMcpServers): string[] {
    const baseTools = [
        // Memory MCP tools (auto-approved)
        'mcp__memory__*',
        // Read-only and safe tools (auto-approved)
        'Read',
        'Glob',
        'Grep',
        'WebFetch',
        'WebSearch',
        // Task management (new task system)
        'TaskCreate',
        'TaskUpdate',
        'TaskGet',
        'TaskList',
        'SendMessage',
        'ListAgents',
        'Workflow',
        'Monitor',
        'ToolSearch',
        // Still required post-Phase-1 hook cutover — agent invokes these to collect/halt background tasks.
        'Task',
        'TaskOutput',
        'TaskStop',
        // Skills
        'Skill',
        // Bash commands (specific safe commands only)
        'Bash(git:*)',
        'Bash(bun run:*)',
        'Bash(bun test:*)',
        'Bash(bun lint:*)',
        'Bash(bun typecheck)',
        'Bash(ls:*)',
    ];

    // Stryker disable next-line llm: baseTools is a fresh local array never read again, so aliasing it instead of copying is unobservable.
    const tools = [...baseTools];
    // Stryker disable next-line llm: iterating this fixed array or a shallow copy visits the same elements; the loop does not mutate it.
    for(const name of OPTIONAL_MCP_SERVER_ORDER) {
        // Stryker disable next-line llm: adding || false cannot change the condition truthiness, so both forms always take the same branch.
        if(servers[name]) {
            tools.push(`mcp__${name}__*`);
        }
    }
    return tools;
}

/** Parameters for {@link buildSessionQueryOptions}. */
export interface BuildSessionQueryOptionsParams {
    /** Which session this options object is for. Tools/hooks are currently identical for both roles. */
    role:                 SessionRole
    /** System prompt with core identity, built by the caller */
    systemPrompt:         string
    /**
     * Returns the sub-agent system prompt every registered effort tier runs under. A getter, not
     * a string, because it is read at each open/reopen: a session reopened after an identity
     * change must launch sub-agents carrying the CURRENT identity, not the one this options
     * builder first saw.
     */
    subagentSystemPrompt: () => string
    /** MCP servers configured for this session, by name */
    mcpServers:           SessionMcpServers
    /** Plugin configurations */
    plugins?:             SdkPluginConfig[]
    /** Fully composed hook map (task-tracking, lifecycle, compaction, ...) */
    hooks:                Partial<Record<HookEvent, HookCallbackMatcher[]>>
    /** Session ID to resume, when resuming an existing session */
    resume?:              string
    /** Claude model to use for this session */
    mainModel:            string
    /** Fallback model to use when the primary model is unavailable */
    fallbackModel?:       string
    /** Returns true while the session is mid-interrupt, to classify the SDK's expected abort stderr as non-error */
    isInterrupting:       () => boolean
    /** Whether utraque model-pinned agent definitions should be registered. */
    crossVendorRoutes?:   boolean
    /** Environment after startup has configured SDK routing; defaults to the host environment. */
    envSource?:           EnvSource
}

/**
 * Builds the full Agent SDK `Options` object for a session query, minus `abortController`
 * (the one-shot path's concern only — sessions interrupt via `SessionQuery.interrupt()`).
 * @param params See {@link BuildSessionQueryOptionsParams}
 * @returns Query options object for Agent SDK, satisfying `Options`
 */
export function buildSessionQueryOptions(params: BuildSessionQueryOptionsParams) {
    const { role, systemPrompt, subagentSystemPrompt, mcpServers, plugins, hooks, resume, mainModel, fallbackModel, isInterrupting, crossVendorRoutes = true } = params;

    return {
        model:           mainModel,
        fallbackModel,
        // `snapshot: false` must stay off: by default the SDK records the system prompt and every tool's
        // model-facing definition in the transcript and replays the recorded ones on resume until the next
        // compaction, so a resumed (or requestReopen'd) session would keep a stale prompt and stale tools.
        systemPrompt:    { type: 'custom' as const, prompt: systemPrompt, snapshot: false },
        // Persisted session title only — NOT the messaging identity; see SESSION_PEER_NAMES.
        title:           SESSION_PEER_NAMES[role],
        tools:           EXPLICIT_TOOLS,
        agents:          buildSubagentAgents(subagentSystemPrompt, crossVendorRoutes),
        mcpServers:      buildMcpServers(mcpServers),
        plugins:         plugins && plugins.length > 0 ? plugins : undefined,
        permissionMode:  'acceptEdits' as const,
        // Only the MCP servers passed above: ignore .mcp.json, user settings, plugin and claude.ai-connector MCP.
        strictMcpConfig: true,
        sandbox:         {
            enabled:                  true,
            autoAllowBashIfSandboxed: true,
            excludedCommands:         ['git'],
        },
        disallowedTools:        DISALLOWED_CRON_TOOLS,
        perTaskStopAffordance:  true,
        allowedTools:           buildAllowedTools(mcpServers),
        // Current models return empty thinking blocks unless a display is requested. The turn synopsis feeds on that
        // text, so ask for summaries. The SDK's display type has no 'titles' value.
        thinking:               { type: 'adaptive' as const, display: 'summarized' as const },
        effort:                 'high' as const,
        // 'project' is what discovers Izzy's agents and skills in scratch/.claude. It would also pull in CLAUDE.md files;
        // see CLAUDE_CODE_DISABLE_CLAUDE_MDS in env below.
        settingSources:         ['project'] as SettingSource[],
        agentProgressSummaries: true,
        hooks,
        ...(resume && { resume }),
        env:                    {
            ...buildSdkEnvironment('session', params.envSource),
            // The peer-registry identity: the name `ListAgents` shows and `SendMessage({ to })`
            // addresses. `Options.title` does NOT set it (block-0 probe P1) — this env var is the
            // only knob that does, so unlike the rest of this block it is behaviour, not config,
            // and is deliberately left outside the Stryker-disabled region below.
            CLAUDE_CODE_SESSION_NAME:        SESSION_PEER_NAMES[role],
            // Defer rarely-used tool schemas behind ToolSearch once the tool set is large enough (SDK default threshold).
            ENABLE_TOOL_SEARCH:              'auto',
            // settingSources ['project'] is needed for Izzy's own agents/skills under scratch/.claude, but it also loads
            // ~/.claude/CLAUDE.md and the parent repo's .claude/CLAUDE.md (verified 2026-09-04). Those are Craig's
            // instructions for Claude Code, not Izzy's: drop every CLAUDE.md while keeping discovery.
            CLAUDE_CODE_DISABLE_CLAUDE_MDS:  '1',
            // Auto-memory would read and write ~/.claude/projects/<cwd>/memory. Izzy's memory is the SQLite store; keep ~/.claude out of it.
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        },
        stderr: (data: string) => {
            // Every branch stamps `role` so two concurrent sessions' interleaved SDK stderr can
            // be told apart in logs.
            // SDK writes "Operation aborted" + stack trace to stderr during expected abort
            if(isInterrupting() && data.includes('Operation aborted')) {
                logger.debug({ role, stderr: data }, 'Agent SDK stderr (abort)');
            } else if(data.includes('Error in hook callback') && data.includes('Stream closed')) {
                // SDK tries to ack the hook over the control channel after the input pipe closes.
                // The hook itself succeeded; this is a benign timing race on session stop.
                logger.debug({ role, stderr: data }, 'Agent SDK stderr (hook-close race)');
            } else {
                logger.error({ role, stderr: data }, 'Agent SDK stderr');
            }
        },
    } satisfies Options;
}
