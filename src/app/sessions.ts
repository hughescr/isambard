/**
 * Assembles the long-lived conversation conductor (P9, design section 6): the conductor's own
 * MCP server instance set (role `'conversation'`), its once-per-process system prompt (identity
 * loaded from `IdentityCache`), the boot bundle wiring, and the merged hook map a session's Agent
 * SDK `Options` need (PreCompact/PostCompact -> ledger + `ContextPolicy.resetAll()`,
 * Stop/StopFailure lifecycle logging, task-tracking logging).
 *
 * The boot bundle has two delivery paths (#98), fed by one builder per role: the fresh and
 * restart-resume bundles go to the conductor's `buildBootBundle`, which carries them in each
 * query's opening `[BOOT]` handshake, and the compaction bundle goes to the SessionStart
 * callback, the only source the real SDK fires it for
 * (anthropics/claude-agent-sdk-typescript#465).
 *
 * `createConversationConductor` BUILDS but never OPENS the conductor. The session supervisor
 * (`src/app/runtime.ts`) opens it, sequenced by `startSessions` after the Discord bot signals
 * readiness (the guild cache and channel registry exist). A conversation open that rejects or
 * times out exits the process with code 1, to be started again by hand; there is no
 * fallback agent.
 *
 * Two completeness-critic gaps this module closes (see the work-package brief):
 *  - Post-compaction reset: the compaction sink calls `contextPolicy.resetAll()` on
 *    `PostCompact`, and the boot-bundle builder feeds `activeTasks` from
 *    `ledgerStore.get().tasks` and `recentUsers` from the Discord authors of recently submitted
 *    `discord`-kind envelopes — tracked here (not on `Conductor`'s public interface, which has no
 *    concept of "recent author") by wrapping the conductor's own `submit()`.
 *  - Idle-status inputs (`addRecentMessage`, the activity-log write) are NOT this module's
 *    concern — they stay in the coordinator/processor layer per the brief.
 *
 * @module app/sessions
 */
import type { HookCallbackMatcher, HookEvent, McpServerConfig, Options, SdkPluginConfig } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@hughescr/logger';
import { createMcpServerInstances, type McpSharedDeps } from './mcp-servers';
import { createQuotaPoller, type CreateQuotaPollerParams, type QuotaPoller } from './quota-poller';
// The same window drives this module's own recovery reads ({@link loadBootRecovery}: the
// pre-open `bootLostTasks` snapshot and both roles' task-launch seeds) and the session supervisor's
// boot-time recovery; perch's boot bundles take theirs from the conductor's own read instead (#98).
import { RECOVERY_WINDOW_MS } from './runtime';
import {
    attachTurnSynopsis,
    buildSessionQueryOptions,
    buildSessionSystemPrompt,
    buildSubagentSystemPrompt,
    computeRecovery,
    createAgentNamingHooks,
    createBootBundleBuilder,
    createBootBundleHooks,
    createCompactionHooks,
    createCompactionTelemetry,
    createCompactionThresholdTuner,
    createConductor,
    createContextPolicy,
    createLedgerStore,
    createPeerMessageHooks,
    createSessionLifecycleHooks,
    createSynopsisBudget,
    createSynopsisGenerator,
    createTaskLaunchHooks,
    createTaskLaunchRegistry,
    createTaskTrackingHooks,
    composeAmbientLines,
    formatTimeHeader,
    mergeHookMaps,
    taskLaunchEntries,
    withAmbientLines,
    QUOTA_LINE_PREFIX,
    formatRecoveryOnlyBootBundle,
    type BootBundleRequest,
    type BootKind,
    type Clock,
    type CompactionSink,
    type CompactionTelemetry,
    type Conductor,
    type ContextPolicy,
    type CreateBootBundleBuilderParams,
    type DeliverableEnvelope,
    type Envelope,
    type LedgerStore,
    type QueryEnvelope,
    type TaskQueryEnvelope,
    type ResumeStore,
    type SessionOpenCause,
    type SessionRole,
    type TimeHeaderProvider,
    type SessionJournal,
    type SessionMcpServers,
    type SessionQueryFn,
    type StateTopSetSource,
    type TurnResult,
    type CalendarAgendaSource,
    type PerchSlotHooks
} from '@/agent';
import { type UserId, type SessionConfig, loadRetryConfig  } from '@/config';
import type { ServiceHealthRegistry } from '@/services';

/**
 * The subset of `IdentityCache` both conductors depend on: read the current identity, hear when
 * it changes, and tell whether the value a read returned has already been superseded.
 *
 * Every member is REQUIRED on purpose (no optionals): a composition root that wires a plain
 * `{ get }` object would otherwise type-check while leaving the session's system prompt frozen at
 * its startup identity forever, which is exactly the bug this interface exists to prevent.
 */
interface IdentitySource {
    /** The current identity text, loading it on a cold slot. */
    get:      () => Promise<string>
    /** Registers a listener fired after every identity invalidation/replacement; returns an unsubscribe. */
    onChange: (listener: () => void) => () => void
    /** Monotonic revision, bumped by every invalidation/replacement — see `IdentityCache.revision`. */
    revision: () => number
}

/** The subset of `ContextBuilder` the boot bundle and context policy depend on. */
type BootContextSource = CreateBootBundleBuilderParams['contextBuilder'];

/** Structurally matches `TaskListReader` — see `CreateBootBundleBuilderParams`'s own note. */
type TaskListSource = CreateBootBundleBuilderParams['taskListReader'];

/** How many distinct recently-submitted Discord authors the boot bundle's `recentUsers` section reports, most recent first. */
const RECENT_AUTHORS_LIMIT = 10;

/**
 * Fallback lookback window for a `compact` boot bundle's events section when
 * `contextPolicy.eventsSinceMs()` has no mark yet (R1: e.g. a compaction firing before any
 * Discord turn or boot envelope has ever called `markEventsSeenAt`/`markEventsSeen`). Without
 * this fallback, such a compaction would render NO events section at all — strictly less context
 * than the pre-R1 bundle, which always injected a 24h window. Matches
 * `sessionConfigSchema`'s own `bootEventsWindowMs` default and `catchup-setup.ts`'s identically-named
 * constant.
 */
const DEFAULT_BOOT_EVENTS_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * True when a bundle's context is already covered by an in-process reopen's own `[BOOT]` handshake
 * (#62): the `fresh` bundle the conductor builds for a reopen whose resume failed, but never a
 * later `compact` in that session. The handshake names the background tasks the reopen probably
 * cut off, and the host kept its queue, so such a bundle must not list the old session's tasks as
 * still running. The conductor builds it before the replacement's `finishOpen`, while the ledger
 * still lists the old tasks, so this has to key on the cause rather than on the ledger. (The
 * conductor never builds anything for a reopen whose resume succeeds, and passes no recovery for
 * a reopen at all.)
 */
function coveredByReopenHandshake(kind: BootKind, cause: SessionOpenCause): boolean {
    return cause !== 'boot' && kind !== 'compact';
}

/**
 * Reads `journal` over {@link RECOVERY_WINDOW_MS}, once per process and before the session opens:
 * the descriptions of the tasks lost at the restart, and the raw `task_launched`
 * rows in the same window (R2) — the boot-time seed for each role's own
 * `TaskLaunchRegistry`, so a launch recorded just before a crash still resolves its
 * channel/author if the wake arrives after restart. Never call it later: a task that is still
 * running looks lost in the journal (#289). Never rejects: a `readSince` failure degrades
 * to no lost tasks (and no seed rows) rather than blocking construction,
 * logged as `'${roleLabel} boot-bundle recovery read failed; continuing with an empty recovery
 * section'`. Shared by both session roles so the recovery-read/format/degrade behaviour cannot
 * drift between them.
 */
async function loadBootRecovery(
    journal: SessionJournal, clock: Clock, logger: Pick<Logger, 'warn'>, roleLabel: 'Conversation' | 'Perch'
): Promise<{ lostTasks: string[], taskLaunches: ReturnType<typeof taskLaunchEntries> }> {
    try {
        const entries = await journal.readSince(clock.now() - RECOVERY_WINDOW_MS);
        const recovery = computeRecovery(entries);
        return {
            // eslint-disable-next-line typescript/prefer-nullish-coalescing -- an empty description is as useless as a missing one, so it also falls back to the task id
            lostTasks:    recovery.lostTasks.map(task => task.description || task.taskId),
            taskLaunches: taskLaunchEntries(entries),
        };
    } catch (err) {
        logger.warn({ err }, `${roleLabel} boot-bundle recovery read failed; continuing with an empty recovery section`);
        return { lostTasks: [], taskLaunches: [] };
    }
}

/**
 * #39 / P14: wires one session's turn synopsis producer — the session core's
 * `attachTurnSynopsis` — to the conductor and ledger this module just built for that session,
 * with that session's OWN generator and `SynopsisBudget` (never shared with the other session:
 * a shared generator let one session's Haiku call abort the other's, and a shared budget would
 * let a busy session starve the other's "working on …" line). Wired here, at construction and
 * before `open()`, so the synopsis the OTHER session reads in its ambient line never depends on
 * Discord presence being configured. Fire-and-forget for process lifetime, like the compaction
 * tuner beside it: no conductor-scoped ledgerStore subscription has a disposal path today.
 *
 * The generator takes the identity read at construction; like before the move, it is not
 * rebuilt when the identity changes.
 */
function attachSessionTurnSynopsis(params: {
    conductor:                Pick<Conductor, 'subscribeTurn'>
    ledgerStore:              LedgerStore
    identity:                 string
    clock:                    Clock
    onThinkingContentUpdate?: (content: string) => void
}): void {
    const { conductor, ledgerStore, identity, clock, onThinkingContentUpdate } = params;
    attachTurnSynopsis({
        conductor,
        ledgerStore,
        generator: createSynopsisGenerator({ identityContext: identity, now: () => clock.now() }),
        budget:    createSynopsisBudget({ now: () => clock.now() }),
        clock,
        onThinkingContentUpdate,
    });
}

/** Dependencies for {@link createSessionAmbience}. */
export interface CreateSessionAmbienceParams {
    /** The zone every ambient wall-clock stamp is rendered in — `config.session.timezone`. */
    timezone: string
    clock:    Clock
    /** `warn` is the quota poller's one loud path: a usage endpoint answering in unexpected units. */
    logger:   Pick<Logger, 'debug' | 'warn'>
    /**
     * Everything {@link createQuotaPoller} needs beyond the ledgers registered here: the
     * injected `fetch`, and optionally the usage endpoint's URL, its per-poll `headers` factory
     * and the poll interval. Required (rather than defaulted to the global `fetch`) so the
     * process's one real network dependency is named at the composition root, not hidden here.
     */
    quota:    Omit<CreateQuotaPollerParams, 'clock' | 'logger' | 'ledgers'>
}

/**
 * The process-wide ambient surface both session roles share (session-peers block 4): one quota
 * poller feeding both ledgers, and one time-header provider per role.
 */
export interface SessionAmbience {
    /**
     * Registers a role's ledger store, keyed by the role the store itself carries. Registration
     * does three things: the ledger becomes readable as "the other session" by the OTHER role's
     * time-header provider, it becomes a dispatch target for the shared quota poller, and its
     * `result` frames drive {@link QuotaPoller.noteResult} so a busy session refreshes promptly.
     */
    register:      (ledgerStore: LedgerStore) => void
    /**
     * The memoized {@link TimeHeaderProvider} for `role` — the same function object on every
     * call, so the one-time "shared with Craig's own sessions" note is spent once per session
     * rather than once per producer that asks for a header.
     */
    timeHeaderFor: (role: SessionRole) => TimeHeaderProvider
    /** The single poller both ledgers are subscribed to; the caller owns `start`/`stop`. */
    quotaPoller:   QuotaPoller
}

/** The other role, for the ambient other-session line. */
function otherRole(role: SessionRole): SessionRole {
    return role === 'conversation' ? 'perch' : 'conversation';
}

/**
 * Builds the shared ambient surface (session-peers block 4). ONE {@link createQuotaPoller} is
 * built here and handed the live registration array, so a ledger registered after construction
 * (perch is built after conversation, and only when enabled) is still a dispatch target — the
 * poller iterates that array at poll time rather than copying it.
 *
 * Each role's provider renders `formatTimeHeader` VERBATIM (`src/agent/time-header.ts`'s bound
 * instance stays pure and ledger-unaware) and appends the lines `composeAmbientLines` builds from
 * that role's own ledger
 * and the other role's. Before a role's ledger is registered there is nothing ambient to say, so
 * the provider degrades to the bare header.
 * @param params See {@link CreateSessionAmbienceParams}.
 * @returns A {@link SessionAmbience}.
 */
export function createSessionAmbience(params: CreateSessionAmbienceParams): SessionAmbience {
    const { timezone, clock, logger, quota } = params;

    const ledgers = new Map<SessionRole, LedgerStore>();
    // Handed to the poller by reference — see this function's doc for why it must stay live.
    const quotaTargets: LedgerStore[] = [];
    const quotaPoller = createQuotaPoller({ ...quota, clock, logger, ledgers: quotaTargets });
    const providers = new Map<SessionRole, TimeHeaderProvider>();

    /** One role's provider, holding that role's own one-time-note latch. */
    function buildProvider(role: SessionRole): TimeHeaderProvider {
        let noteShown = false;
        return (userTimezone?: string): string => {
            const header = formatTimeHeader(userTimezone);
            // Stryker disable next-line llm: role is SessionRole (conversation or perch), so role || empty is always role.
            const self = ledgers.get(role)?.get();
            if(self === undefined) {
                return header;
            }
            const lines = composeAmbientLines({
                self,
                // Stryker disable next-line llm: LedgerStore.get() returns a Ledger object, so appending || undefined cannot change this optional lookup.
                other:                ledgers.get(otherRole(role))?.get(),
                now:                  new Date(clock.now()),
                timezone,
                sharedQuotaNote:      !noteShown,
                providerSnapshot:     quotaPoller.getSnapshot?.(),
                anthropicQuotaSource: quota.anthropicQuotaSource,
            });
            // Spent only when a quota line actually rendered: a header built before the first
            // rate_limit_event or poll must not burn the one-time note on nothing.
            // Stryker disable next-line llm: Array.some() is already false for an empty array, so a length guard cannot change the result.
            if(lines.some(line => line.startsWith(QUOTA_LINE_PREFIX))) {
                noteShown = true;
            }
            return withAmbientLines(header, lines);
        };
    }

    return {
        register(ledgerStore: LedgerStore): void {
            ledgers.set(ledgerStore.get().role, ledgerStore);
            // Stryker disable next-line ArrayMethodSwap: quotaTargets is only iterated by the poller, which dispatches the same quota_polled event to every ledger, so registration order is unobservable.
            quotaTargets.push(ledgerStore);
            ledgerStore.subscribe((_ledger, event) => {
                if(event.type === 'sdk_frame' && event.frame.type === 'result') {
                    quotaPoller.noteResult();
                }
            });
        },
        timeHeaderFor(role: SessionRole): TimeHeaderProvider {
            const existing = providers.get(role);
            if(existing !== undefined) {
                return existing;
            }
            const provider = buildProvider(role);
            providers.set(role, provider);
            return provider;
        },
        quotaPoller,
    };
}

/** Dependencies and configuration for {@link createConversationConductor}. */
export interface CreateConversationConductorParams {
    config:              SessionConfig
    /** Main model for the session (`config.agent.mainModel`, from ISAMBARD_MAIN_MODEL). */
    mainModel:           string
    /** Model used when the main one is unavailable (`config.agent.fallbackModel`, from ISAMBARD_FALLBACK_MODEL). */
    fallbackModel:       string
    queryFn:             SessionQueryFn
    /** Shared MCP dependencies (P2's `createMcpSharedDeps`); this module builds its own instance set from it, once. */
    mcpShared:           McpSharedDeps
    /** Optional email MCP server factory (see `CreateMcpServerInstancesOptions`). */
    emailServerFactory?: () => McpServerConfig
    plugins?:            SdkPluginConfig[]
    /** Widened past the boot bundle's own `BootContextSource` to also cover `contextPolicy`'s `stateTopSetDelta`/`markStateTopSetSeen` gate (Q9) and `calendarAgenda` gate (Q12) — perch's `CreatePerchConductorParams` stays at the narrower `BootContextSource` since it has no `ContextPolicy`. */
    contextBuilder:      BootContextSource & StateTopSetSource & CalendarAgendaSource
    /** Q12: drives `contextPolicy.healthNote()`/`markHealthSeen()` — the `[Service health]` envelope section pushed on change. Omit to leave the gate permanently disabled (`healthNote()` always returns `undefined`), exactly like omitting `healthRegistry` from `CreateContextPolicyParams` itself. `getAll` feeds the non-volatile change-detection fingerprint; `buildStatusSummary` renders the body. */
    healthRegistry?:     Pick<ServiceHealthRegistry, 'buildStatusSummary' | 'getAll'>
    identityCache:       IdentitySource
    taskListReader:      TaskListSource
    journal:             SessionJournal
    resumeStore:         ResumeStore
    /** Builds the `[Channels]` boot-bundle section. Invoked lazily, only when a fresh bundle is built for an open — never at construction. */
    channelListProvider: () => Promise<string | undefined>
    clock:               Clock
    logger:              Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>
    /** Register model-pinned utraque sub-agents; false in direct-Claude mode. */
    crossVendorRoutes?:  boolean
    /**
     * Session-peers block 4: the process-wide ambient surface. When given, this conductor's
     * ledger is registered with it (so the OTHER role's turns can see this one, and the shared
     * quota poller can dispatch into it) and every time header this module produces comes from
     * `ambience.timeHeaderFor(role)` — the bare `formatTimeHeader(config.timezone)` otherwise.
     */
    ambience?:           SessionAmbience

    /** Fed every turn's accumulated thinking content by this session's turn synopsis producer (the idle Discord status's context buffer in `src/index.ts`). */
    onThinkingContentUpdate?: (content: string) => void
    /** Passed to the conductor: called once when the open session is gone and could not be reopened (#282). */
    onSessionLost?:           () => void
}

/** What {@link createConversationConductor} returns. */
export interface ConversationConductorResult {
    conductor:           Conductor
    ledgerStore:         LedgerStore
    contextPolicy:       ContextPolicy
    compactionTelemetry: CompactionTelemetry
    /**
     * R1: background-task descriptions lost at restart, captured by reading `journal` HERE —
     * before this function returns, and therefore necessarily before the caller ever calls the
     * returned `conductor.open()` — for the merged Discord boot envelope
     * (`catchup-setup.ts`'s `runConductorInboxInit`/`submitMergedBootEnvelope`) to render.
     *
     * This timing is load-bearing, not incidental: `Conductor.open()`'s own boot recovery
     * (`runBootRecovery`) journals a `task_lost` entry for each of these same tasks via a
     * fire-and-forget `journal.append` (write-through, not awaited — see `journal.ts`'s module
     * doc). A read of the journal AFTER `open()` has run — as `runConductorInboxInit` used to do,
     * recomputing recovery on its own — races that write; in production, with the channel
     * registry hydration and other boot work that runs between `open()` and
     * `runConductorInboxInit` (reached through the session supervisor's boot recovery), that
     * write reliably lands first, and
     * `computeRecovery` treats a task with its own `task_lost` entry as already resolved — so the
     * post-open read would see NO lost tasks at all, even when this boot genuinely lost one.
     * Reading here, before `open()` is even called, cannot race that write.
     */
    bootLostTasks:       string[]
    /**
     * Late-binds the delivery function for a settled background-work wake turn (R2) — the
     * Discord client/responseRouter this needs do not exist yet when this function returns, so
     * the caller (`bot.ts`'s `clientReady`, once it has built them) calls this once. Before it is
     * called, a settled wake turn logs `'wake turn settled before delivery was attached'` and is
     * dropped rather than silently discarded with no trace.
     */
    setWakeTurnDelivery: (fn: (envelope: Envelope, result: TurnResult) => Promise<void>) => void
}

/**
 * Builds the conversation conductor's MCP server set, system prompt, hooks, ledger and context
 * policy, and returns a {@link Conductor} that has NOT been opened. The caller is responsible for
 * calling `conductor.open()` when it decides opening is safe.
 * @param params See {@link CreateConversationConductorParams}.
 * @returns `{ conductor, ledgerStore, contextPolicy, compactionTelemetry, bootLostTasks }` — see {@link ConversationConductorResult}.
 */
export async function createConversationConductor(params: CreateConversationConductorParams): Promise<ConversationConductorResult> {
    const {
        config, queryFn, mcpShared, emailServerFactory, plugins, contextBuilder, healthRegistry,
        identityCache, taskListReader, journal, resumeStore, channelListProvider, clock, logger, ambience, crossVendorRoutes, mainModel, fallbackModel,
        onThinkingContentUpdate, onSessionLost,
    } = params;

    // Session-peers block 4: every time header this role produces — here (the peer-message hook)
    // and at every other producer the composition root wires — comes from this one provider, so
    // the ambient other-session/quota lines ride along on every turn.
    const timeHeader: TimeHeaderProvider = ambience?.timeHeaderFor('conversation') ?? formatTimeHeader;

    // R1: see ConversationConductorResult.bootLostTasks's own doc for why this MUST be read here
    // — before conductor.open() is ever called by this function's caller — rather than from the
    // boot bundle below (which renders no lost tasks at all; see buildBootBundleText's own doc)
    // or from `catchup-setup.ts` after open() has run.
    const { lostTasks: bootLostTasks, taskLaunches: bootTaskLaunches } = await loadBootRecovery(journal, clock, logger, 'Conversation');

    // R2: seeded here (before open()) for the same reason bootLostTasks is read here — a launch
    // recorded just before a crash must resolve its channel/author if the wake arrives on this
    // fresh process, and the registry needs to be ready before any hook can possibly fire.
    const taskLaunchRegistry = createTaskLaunchRegistry({ journal });
    taskLaunchRegistry.seed(bootTaskLaunches);

    const role: SessionRole = 'conversation';
    const mcpInstances = createMcpServerInstances(mcpShared, {
        role,
        emailServerFactory,
        // Read at send time, after construction, from the conductor declared below. Discard
        // notices open their turns on this (the notification bridge's) conductor (#141).
        inNotificationTurn: () => getInnerConductor().status().turn?.kind === 'notification',
    });
    const sessionMcpServers: SessionMcpServers = {
        memory:         mcpInstances.memoryMcpServer,
        discord:        mcpInstances.discordMcpServer,
        inbox:          mcpInstances.inboxMcpServer,
        bsky:           mcpInstances.bskyMcpServer,
        caldav:         mcpInstances.caldavMcpServer,
        wikipedia:      mcpInstances.wikipediaMcpServer,
        contacts:       mcpInstances.contactsMcpServer,
        'user-context': mcpInstances.personContextMcpServer,
        media:          mcpInstances.mediaMcpServer,
        browser:        mcpInstances.browserMcpServer,
        email:          mcpInstances.emailMcpServer,
        health:         mcpInstances.healthMcpServer,
        zotero:         mcpInstances.zoteroMcpServer,
    };

    // Rebuilt whenever the identity behind them changes (see scheduleIdentityRefresh below).
    // `buildOptions` reads these VARIABLES at every open and reopen rather than capturing their
    // values, so the next session the conductor opens carries the current identity.
    // `revisionAtStart` is captured before the await: a write landing between this read and the
    // subscription below would otherwise fire no listener anybody had registered yet, and the
    // session would stay frozen at a stale identity for the life of the process.
    const revisionAtStart = identityCache.revision();
    const identity = await identityCache.get();
    let systemPrompt = buildSessionSystemPrompt({ role: 'conversation', identity });
    // The prompt every effort tier's sub-agents run under, from the same identity read as the
    // session's own prompt, so a session and everything it launches never disagree about who
    // Isambard is.
    let subagentSystemPrompt = buildSubagentSystemPrompt({ identity });

    const ledgerStore = createLedgerStore('conversation', { logger });
    ambience?.register(ledgerStore);
    const contextPolicy = createContextPolicy({
        now: () => clock.now(),
        contextBuilder,
        healthRegistry,
    });
    const bootBundleBuilder = createBootBundleBuilder({
        role:               'conversation',
        contextBuilder, taskListReader, channelListProvider,
        now:                () => clock.now(),
        bootEventsWindowMs: config.bootEventsWindowMs,
        // Session-peers block 4: a boot turn opens with the same ambient header every other
        // envelope carries, rather than with no time context at all.
        timeHeader:         () => timeHeader(config.timezone),
    });

    // Bounded, most-recent-first, de-duplicated record of who Izzy has recently been talking to
    // on Discord — closed over here rather than exposed on Conductor's public interface (which
    // has no concept of "recent author"); the only observer of a submitted Envelope's authorId
    // is whoever calls submit(), so this module wraps the conductor's own submit() to capture it.
    let recentAuthors: UserId[] = [];
    function recordRecentAuthor(authorId: UserId | undefined): void {
        // Stryker disable next-line llm: authorId is a validated non-empty Discord user ID or undefined, never null or '', so the loose-undefined and falsy variants of this guard coincide with the strict one.
        if(authorId === undefined) {
            return;
        }
        recentAuthors = [authorId, ...recentAuthors.filter(id => id !== authorId)].slice(0, RECENT_AUTHORS_LIMIT);
    }

    /**
     * Builds the conversation boot bundle of `kind` for a query opened for `cause`: `fresh` and
     * `restart_resume` for the conductor's `[BOOT]` handshake (#98), `compact` for the
     * SessionStart callback. Deliberately renders NEITHER lost tasks NOR undelivered envelopes
     * (always `[]`, so `boot-bundle.ts` omits those sections entirely — its own `renderListSection`
     * renders nothing for an empty list), ignoring the recovery the conductor offers: that content
     * is the exclusive responsibility of the merged Discord boot envelope
     * (`catchup-setup.ts`'s `runConductorInboxInit`/`submitMergedBootEnvelope`), which
     * arrives in the SAME boot sequence moments after this handshake — see design decision 2, "the
     * boot bundle and the Discord catch-up merge into ONE boot envelope". Feeding the same
     * journal-derived recovery into both would inject the same "lost tasks"/"undelivered replies"
     * content twice on every restart. For the same reason conversation wires no recovery-only
     * fallback: a failed build pushes the bare marker. Perch has no such merged envelope, so its
     * own builder (below) renders the conductor's recovery.
     *
     * At boot the ledger is newly created and holds no tasks, so a `restart_resume` bundle is
     * normally `''` and fetches nothing: the conductor then pushes its bare resume marker. The
     * `fresh` fallback of a reopen whose resume failed passes NO `activeTasks`
     * ({@link coveredByReopenHandshake}): the ledger still lists the old session's tasks until the
     * replacement's `finishOpen`, but the reopen handshake has already told the model they were
     * probably terminated.
     *
     * `compact` renders "events since the mark" via `contextPolicy.eventsSinceMs()` (the mark
     * survives `resetAll()` — see context-policy.ts's own module doc), falling back to
     * {@link DEFAULT_BOOT_EVENTS_WINDOW_MS} when no mark has been seeded yet (e.g. perch's
     * `testMode.triggerOnStartup` suppresses the boot envelope that would normally seed it, and a
     * compaction fires before any Discord turn seeds it either) so a compaction re-seed never
     * renders zero events purely because nothing has called `markEventsSeenAt`/`markEventsSeen`
     * yet — strictly less context than the pre-R1 bundle would be a regression, not an
     * improvement. The mark advances via `markEventsSeen()` once the bundle has actually been
     * built, so a later compaction does not replay the same events again. It advances to the time
     * just before the build read the events, so one written during the build is shown later. For the
     * same reason the state fingerprints are read before the build renders the state (#270).
     */
    async function buildBootBundleText(kind: Exclude<BootKind, 'reopen'>, cause: SessionOpenCause): Promise<string> {
        const readAtMs = clock.now();
        const stateRead = kind === 'compact' ? await contextPolicy.stateTopSetDelta() : undefined;
        const eventsSinceMs = kind === 'compact'
            ? contextPolicy.eventsSinceMs() ?? (readAtMs - DEFAULT_BOOT_EVENTS_WINDOW_MS)
            : undefined;

        const text = await bootBundleBuilder.build({
            kind,
            eventsSinceMs,
            lostTasks:   [],
            undelivered: [],
            recentUsers: recentAuthors,
            activeTasks: coveredByReopenHandshake(kind, cause) ? [] : ledgerStore.get().tasks.map(task => task.description),
        });

        if(stateRead) {
            contextPolicy.markEventsSeen(readAtMs);
            contextPolicy.markStateReseeded(stateRead);
        }

        return text;
    }

    // Q4: structured per-compaction telemetry, fed only from this role's ledgerStore. The getter
    // runs after construction, so it can capture the conductor declared below and read its live
    // threshold after a later setCompactionThresholdPercent() call.
    const compactionTelemetry = createCompactionTelemetry({
        getThresholdPercent: () => getInnerConductor().getCompactionThresholdPercent(),
    });
    ledgerStore.subscribe((_ledger, event) => compactionTelemetry.record(event));

    const compactionSink: CompactionSink = {
        onCompactionStart: (trigger) => {
            getInnerConductor().compactionStarted(trigger);
        },
        onCompactionEnd: () => {
            getInnerConductor().compactionCompleted();
            // Gap: re-arm both context-policy gates (per-user memory, events delta) as if this
            // were a cold start, so the next turn re-injects rather than assuming the compacted
            // transcript still remembers what was already shown. The state that the compaction
            // bundle showed stays the baseline. The summary itself is not persisted (see
            // conductor.ts's module doc).
            contextPolicy.resetAll();
        },
    };

    // R2: hooks store these callbacks during construction and invoke them only after open().
    // They can therefore capture the conductor declared below directly.
    const taskLaunchConductor: Pick<Conductor, 'status' | 'adoptWakeTurn'> = {
        status:        () => getInnerConductor().status(),
        adoptWakeTurn: (input) => { getInnerConductor().adoptWakeTurn(input); },
    };

    // Session-peers block 2: the UserPromptSubmit hook adopts inbound peer turns after open().
    const peerMessageConductor: Pick<Conductor, 'adoptPeerTurn'> = {
        adoptPeerTurn: (envelope) => { getInnerConductor().adoptPeerTurn(envelope); },
    };

    // R2: late-bound the same way — the Discord client/responseRouter a delivery function needs
    // do not exist until `bot.ts`'s `clientReady` calls the returned `setWakeTurnDelivery`. Before
    // that, a settled wake turn is logged and dropped rather than silently lost with no trace.
    let wakeTurnDelivery: ((envelope: Envelope, result: TurnResult) => Promise<void>) | undefined;
    async function onWakeTurnSettled(envelope: Envelope, result: TurnResult): Promise<void> {
        if(wakeTurnDelivery === undefined) {
            logger.warn({ envelopeId: envelope.id }, 'wake turn settled before delivery was attached');
            return;
        }
        await wakeTurnDelivery(envelope, result);
    }
    function setWakeTurnDelivery(fn: (envelope: Envelope, result: TurnResult) => Promise<void>): void {
        wakeTurnDelivery = fn;
    }

    // Every hook but the compaction boot bundle's, built once and shared by every query. The
    // boot-bundle hook is built per query in buildOptions, bound to that query's open cause (#62).
    const sharedHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = mergeHookMaps(
        createCompactionHooks(compactionSink),
        createSessionLifecycleHooks({}),
        createTaskTrackingHooks(),
        createTaskLaunchHooks({ registry: taskLaunchRegistry, conductor: taskLaunchConductor, logger, clock }),
        createPeerMessageHooks({
            conductor: peerMessageConductor, timezone: config.timezone, timeHeader: () => timeHeader(config.timezone), clock, logger,
        }),
        createAgentNamingHooks({ logger })
    );

    function buildOptions(resume: string | undefined, cause: SessionOpenCause): Options {
        return buildSessionQueryOptions({
            role:                 'conversation',
            systemPrompt,
            // A getter, read at every open and reopen — see BuildSessionQueryOptionsParams.
            subagentSystemPrompt: () => subagentSystemPrompt,
            mcpServers:           sessionMcpServers,
            plugins,
            // The compaction boot-bundle hook comes first (SessionStart[0]) and is bound to THIS
            // query's cause. Fresh and restart-resume bundles go in the conductor's handshake (#98).
            hooks:                mergeHookMaps(createBootBundleHooks(async () => buildBootBundleText('compact', cause)), sharedHooks),
            resume,
            mainModel,
            fallbackModel,
            crossVendorRoutes,
            // The per-open InterruptFlag conductor.ts creates in openWithHandle() is private to
            // that module and not threaded into this callback's signature (only `resume` and the
            // open cause are), so this session's SDK stderr classifier cannot distinguish an
            // expected interrupt-abort's stderr from a real error. A deliberate, low-risk
            // simplification: it only affects log level (debug vs error) for one specific stderr
            // string, never functional behaviour.
            isInterrupting:       () => false,
        });
    }

    const retryPolicy = loadRetryConfig().claude;

    const innerConductor = createConductor({
        role:            'conversation',
        queryFn,
        buildOptions,
        clock,
        readRss:         () => process.memoryUsage().rss,
        ledgerStore,
        config,
        retryPolicy,
        journal,
        resumeStore,
        // #98: the fresh/restart_resume bundle rides in the opening [BOOT] handshake. The
        // conductor's recovery is ignored here — see buildBootBundleText's doc.
        buildBootBundle: async ({ kind, cause }) => buildBootBundleText(kind, cause),
        logger,
        taskLaunches:    taskLaunchRegistry,
        onWakeTurnSettled,
        onSessionLost,
    });
    function getInnerConductor(): Conductor {
        return innerConductor;
    }

    /**
     * Serialized chain of identity refreshes: two writes in quick succession reload in order, so
     * the prompt the session ends up with is the one the LAST write produced rather than whichever
     * load happened to settle last.
     */
    let identityRefresh: Promise<void> = Promise.resolve();

    /**
     * Rebuilds both prompts from the current identity and, if the rendered system prompt actually
     * changed, asks the conductor for a controlled reopen — the only way to change an SDK
     * `systemPrompt`, which is fixed at `query()` time.
     */
    function scheduleIdentityRefresh(): void {
        const previous = identityRefresh;
        identityRefresh = (async (): Promise<void> => {
            await previous;
            try {
                const revision = identityCache.revision();
                const next = await identityCache.get();
                if(identityCache.revision() !== revision) {
                    // Superseded mid-load: a newer write has already queued its own refresh, and
                    // acting on this value would install an identity known to be out of date.
                    return;
                }
                const nextSystemPrompt = buildSessionSystemPrompt({ role: 'conversation', identity: next });
                if(nextSystemPrompt === systemPrompt) {
                    // An identity-layer write that did not change what loadCoreIdentity renders.
                    // A reopen would restart the session to install a byte-identical prompt.
                    return;
                }
                systemPrompt = nextSystemPrompt;
                subagentSystemPrompt = buildSubagentSystemPrompt({ identity: next });
                innerConductor.requestReopen('an identity change');
            } catch (error: unknown) {
                logger.error({ error }, 'Rebuilding the conversation system prompt after an identity change failed');
            }
        })();
    }

    // The unsubscribe is deliberately dropped: this subscription's lifetime is the process's.
    identityCache.onChange(scheduleIdentityRefresh);
    if(identityCache.revision() !== revisionAtStart) {
        // A write landed in the startup window described above. A spurious refresh is free here,
        // because an unchanged prompt reopens nothing.
        scheduleIdentityRefresh();
    }

    // Thin wrapper: every method delegates to innerConductor unchanged except submit(), which
    // additionally records the envelope's author (see recordRecentAuthor above) before
    // delegating — transparent to any caller (e.g. the conductor processor), which sees an
    // ordinary Conductor.
    const conductor: Conductor = {
        ...innerConductor,
        submit: (envelope: QueryEnvelope, options) => {
            // Stryker disable next-line LlmComparison: QueryEnvelope.kind is the closed EnvelopeKind union, and 'discord' is the only member that starts with 'discord', so startsWith('discord') selects exactly the same envelopes as ===.
            if(envelope.kind === 'discord') {
                recordRecentAuthor(envelope.authorId);
            }
            return innerConductor.submit(envelope, options);
        },
    };

    // Q11: nudges the guard's live threshold toward config.compactTargetIntervalMs, clamped to
    // [compactThresholdMinPercent, compactThresholdMaxPercent] — both default to
    // compactThresholdPercent, so with none of the three set this is a permanent no-op (see
    // compaction-tuner.ts's module doc). Fire-and-forget for process lifetime, matching
    // src/index.ts's own health-registry/cost-ceiling subscribers — no disposal path exists for
    // any conductor-scoped ledgerStore subscription today.
    createCompactionThresholdTuner({
        ledgerStore,
        telemetry:           compactionTelemetry,
        config,
        getThresholdPercent: () => conductor.getCompactionThresholdPercent(),
        setThresholdPercent: (percent) => { conductor.setCompactionThresholdPercent(percent); },
        clock,
        logger,
    });

    attachSessionTurnSynopsis({ conductor: innerConductor, ledgerStore, identity, clock, onThinkingContentUpdate });

    return {
        conductor, ledgerStore, contextPolicy, compactionTelemetry, bootLostTasks, setWakeTurnDelivery,
    };
}

/** Dependencies and configuration for {@link createPerchConductor}. */
export interface CreatePerchConductorParams {
    config:              SessionConfig
    /** Main model for the session (`config.agent.mainModel`, from ISAMBARD_MAIN_MODEL). */
    mainModel:           string
    /** Model used when the main one is unavailable (`config.agent.fallbackModel`, from ISAMBARD_FALLBACK_MODEL). */
    fallbackModel:       string
    queryFn:             SessionQueryFn
    /** Shared MCP dependencies (P2's `createMcpSharedDeps`); this module builds its OWN instance set from it — a second, distinct set from the conversation conductor's own (a shared instance cannot serve two concurrent sessions). */
    mcpShared:           McpSharedDeps
    /** Optional email MCP server factory (see `CreateMcpServerInstancesOptions`) — a fresh instance for this session, exactly as the conversation conductor gets. Perch turns triage the inbox, so they need the same email tools (unified tool set; first perch soak 2026-09-06 found them missing). */
    emailServerFactory?: () => McpServerConfig
    plugins?:            SdkPluginConfig[]
    contextBuilder:      BootContextSource
    identityCache:       IdentitySource
    taskListReader:      TaskListSource
    journal:             SessionJournal
    resumeStore:         ResumeStore
    clock:               Clock
    logger:              Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>
    /** Register model-pinned utraque sub-agents; false in direct-Claude mode. */
    crossVendorRoutes?:  boolean
    /**
     * Session-peers block 4: the process-wide ambient surface. When given, this conductor's
     * ledger is registered with it (so the OTHER role's turns can see this one, and the shared
     * quota poller can dispatch into it) and every time header this module produces comes from
     * `ambience.timeHeaderFor(role)` — the bare `formatTimeHeader(config.timezone)` otherwise.
     */
    ambience?:           SessionAmbience

    /** See {@link CreateConversationConductorParams.onThinkingContentUpdate}. */
    onThinkingContentUpdate?: (content: string) => void
    /** See {@link CreateConversationConductorParams.onSessionLost}. */
    onSessionLost?:           () => void
}

/** What {@link createPerchConductor} returns. */
export interface PerchConductorResult {
    conductor:           Conductor
    ledgerStore:         LedgerStore
    compactionTelemetry: CompactionTelemetry
    /**
     * Late-binds the delivery function for a settled background-work wake turn (R2) — see
     * {@link ConversationConductorResult.setWakeTurnDelivery}'s identical doc. The envelope
     * `fn` receives always has `kind: 'perch'` (rewritten here from the conductor's own
     * synthesized `'task'` kind) so `ResponseRouter`'s existing well-known-channel mapping routes
     * it to `perch-time` — see this module's own Q12 perch-decision doc above for why perch has
     * no origin channel of its own to fall back to instead. The delivery projection drops the
     * launch record's channel while the original envelope and journal retain it for recovery;
     * it is a {@link DeliverableEnvelope}, not a submitted {@link Envelope}.
     */
    setWakeTurnDelivery: (fn: (envelope: DeliverableEnvelope, result: TurnResult) => Promise<void>) => void
    /**
     * The perch driver's slot-boundary callbacks, to be handed to `createPerchDriver` (via
     * `bot.ts` / `perch-setup.ts`). They exist so an identity change can wait: the long-lived
     * perch SDK session runs time-boxed slots, and closing it mid-slot would abort the slot turn,
     * so a prompt refresh is held until `onSlotEnd` and applied between slots.
     */
    slotHooks:           PerchSlotHooks
}

/**
 * Builds the perch conductor's OWN MCP server set (role `'perch'` — no browser, since the single
 * Bun.WebView belongs to the conversation session; every other server, email included, is the
 * unified set — see `createMcpServerInstances`'s own role-gating doc), system prompt, hooks, and
 * ledger, and
 * returns a {@link Conductor} that has NOT been opened — mirrors
 * {@link createConversationConductor}'s own build-only contract exactly; the session supervisor
 * (`src/app/runtime.ts`) opens it after the conversation conductor, and a perch open that rejects
 * or times out leaves perch disabled for the process, with no restart.
 *
 * Unlike the conversation conductor, perch's boot bundle renders crash recovery, so a background
 * task a prior process started but never finished, or a perch-channel Discord turn that finished
 * but was never confirmed delivered, is actually reported — the folded "perch conductor boot" gap
 * this package closes. Its boot bundles (#98) render the recovery `Conductor.open()` itself just
 * read, so a boot open adds no journal read of its own, and a failed or slow full build still
 * renders that recovery ({@link formatRecoveryOnlyBootBundle}) because the conductor has already
 * journaled those tasks as lost; a compaction loses nothing, so its bundle lists the running tasks
 * instead (#289); an in-process reopen renders none (see
 * `buildBootBundleText`). Also unlike conversation,
 * there is no `ContextPolicy`: perch's boot bundle carries no per-user memory block to gate (see
 * `boot-bundle.ts`'s perch variant), so there is nothing for a compaction to reset.
 *
 * Q12 perch decision (pinned, deliberate): this is also why perch gets none of the Discord
 * conductor's memory-tuning deltas (Q9's `stateTopSetDelta`, Q12's `calendarAgenda`/`healthNote`)
 * — with no `ContextPolicy` here, there is no mark/delta baseline to diff against. Perch turns
 * instead carry the FULL context every time (`buildPerchContext`: full agenda, full health, top-3
 * state — see `agent/perch/envelope.ts`'s own module doc for the fuller rationale), which is the
 * right tradeoff for a session that runs only a handful of turns per day rather than a wrong one
 * to fix later.
 * @param params See {@link CreatePerchConductorParams}.
 * @returns `{ conductor, ledgerStore, compactionTelemetry }` — see {@link PerchConductorResult}.
 */
export async function createPerchConductor(params: CreatePerchConductorParams): Promise<PerchConductorResult> {
    const {
        config, queryFn, mcpShared, emailServerFactory, plugins, contextBuilder, identityCache, taskListReader, journal, resumeStore, clock, logger, ambience, crossVendorRoutes, mainModel, fallbackModel,
        onThinkingContentUpdate, onSessionLost,
    } = params;

    // Session-peers block 4: see createConversationConductor's identical provider comment.
    const timeHeader: TimeHeaderProvider = ambience?.timeHeaderFor('perch') ?? formatTimeHeader;

    // R2: seeded here (before open()), for the same reason createConversationConductor's own
    // bootTaskLaunches read is — see that function's identical comment.
    const { taskLaunches: bootTaskLaunches } = await loadBootRecovery(journal, clock, logger, 'Perch');
    const taskLaunchRegistry = createTaskLaunchRegistry({ journal });
    taskLaunchRegistry.seed(bootTaskLaunches);

    const role: SessionRole = 'perch';
    const mcpInstances = createMcpServerInstances(mcpShared, { role, emailServerFactory });
    const sessionMcpServers: SessionMcpServers = {
        memory:         mcpInstances.memoryMcpServer,
        discord:        mcpInstances.discordMcpServer,
        inbox:          mcpInstances.inboxMcpServer,
        bsky:           mcpInstances.bskyMcpServer,
        caldav:         mcpInstances.caldavMcpServer,
        wikipedia:      mcpInstances.wikipediaMcpServer,
        contacts:       mcpInstances.contactsMcpServer,
        'user-context': mcpInstances.personContextMcpServer,
        media:          mcpInstances.mediaMcpServer,
        health:         mcpInstances.healthMcpServer,
        email:          mcpInstances.emailMcpServer,
        zotero:         mcpInstances.zoteroMcpServer,
        // No browser (single Bun.WebView — conversation only).
    };

    // See createConversationConductor's identical block: rebuilt on an identity change, read by
    // buildOptions at every open and reopen, with the pre-await revision closing the startup window.
    const revisionAtStart = identityCache.revision();
    const identity = await identityCache.get();
    let systemPrompt = buildSessionSystemPrompt({ role: 'perch', identity });
    // See createConversationConductor's identical comment: one identity read feeds both prompts.
    let subagentSystemPrompt = buildSubagentSystemPrompt({ identity });

    const ledgerStore = createLedgerStore('perch', { logger });
    ambience?.register(ledgerStore);
    const bootBundleBuilder = createBootBundleBuilder({
        role:               'perch',
        contextBuilder, taskListReader,
        now:                () => clock.now(),
        bootEventsWindowMs: config.bootEventsWindowMs,
        // Session-peers block 4: see createConversationConductor's identical comment.
        timeHeader:         () => timeHeader(config.timezone),
    });

    /**
     * Builds the perch boot bundle of `kind` from crash recovery plus the ledger's own live task
     * descriptions: `fresh`/`restart_resume` for the conductor's `[BOOT]` handshake (#98), fed the
     * recovery the conductor itself just read (empty for a reopen's fresh fallback, whose reopen
     * handshake already names what it cut off), and `compact` for the SessionStart callback, fed
     * empty recovery because a compaction loses nothing (#289). No bundle reads the journal itself.
     */
    async function buildBootBundleText(kind: Exclude<BootKind, 'reopen'>, recovery: Pick<BootBundleRequest, 'lostTasks' | 'undelivered'>): Promise<string> {
        const { lostTasks, undelivered } = recovery;

        return bootBundleBuilder.build({
            kind,
            lostTasks,
            undelivered,
            // Stryker disable next-line ArrayDeclaration: the shared input requires this field, but every perch formatter branch ignores recentUsers by design
            recentUsers: [],
            activeTasks: ledgerStore.get().tasks.map(task => task.description || task.id),
        });
    }

    // Q4: the telemetry getter runs after construction and reads the live threshold.
    const compactionTelemetry = createCompactionTelemetry({
        getThresholdPercent: () => getConductor().getCompactionThresholdPercent(),
    });
    ledgerStore.subscribe((_ledger, event) => compactionTelemetry.record(event));

    const compactionSink: CompactionSink = {
        onCompactionStart: (trigger) => {
            getConductor().compactionStarted(trigger);
        },
        onCompactionEnd: () => {
            // No ContextPolicy to reset (perch injects no per-user memory block), and the summary
            // is not persisted (see conductor.ts's module doc): only the conductor hears of it.
            getConductor().compactionCompleted();
        },
    };

    // R2: hooks store these callbacks during construction and invoke them only after open().
    const taskLaunchConductor: Pick<Conductor, 'status' | 'adoptWakeTurn'> = {
        status:        () => getConductor().status(),
        adoptWakeTurn: (input) => { getConductor().adoptWakeTurn(input); },
    };

    // Session-peers block 2: see createConversationConductor's identical pass-through.
    const peerMessageConductor: Pick<Conductor, 'adoptPeerTurn'> = {
        adoptPeerTurn: (envelope) => { getConductor().adoptPeerTurn(envelope); },
    };

    // R2: late-bound the same way as createConversationConductor's own onWakeTurnSettled, with
    // one difference (the Q12 perch decision, see PerchConductorResult.setWakeTurnDelivery's own
    // doc): the envelope handed to `fn` always has `kind` rewritten to `'perch'`, so it routes to
    // the well-known perch-time channel. Only the delivery projection drops the launch channel;
    // the original envelope and persisted journal keep it for recovery.
    let wakeTurnDelivery: ((envelope: DeliverableEnvelope, result: TurnResult) => Promise<void>) | undefined;
    async function onWakeTurnSettled(envelope: TaskQueryEnvelope, result: TurnResult): Promise<void> {
        if(wakeTurnDelivery === undefined) {
            logger.warn({ envelopeId: envelope.id }, 'wake turn settled before delivery was attached');
            return;
        }
        const { channelId: _launchChannel, ...deliveryEnvelope } = envelope;
        await wakeTurnDelivery({ ...deliveryEnvelope, kind: 'perch' }, result);
    }
    function setWakeTurnDelivery(fn: (envelope: DeliverableEnvelope, result: TurnResult) => Promise<void>): void {
        wakeTurnDelivery = fn;
    }

    // Every hook, built once and shared by every query. The compaction boot-bundle hook comes first
    // (SessionStart[0]); unlike conversation's it needs no open cause, since perch's compaction
    // bundle is the same after every open. Fresh and restart-resume bundles go in the handshake (#98).
    const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = mergeHookMaps(
        createBootBundleHooks(async () => buildBootBundleText('compact', { lostTasks: [], undelivered: [] })),
        createCompactionHooks(compactionSink),
        createSessionLifecycleHooks({}),
        createTaskTrackingHooks(),
        createTaskLaunchHooks({ registry: taskLaunchRegistry, conductor: taskLaunchConductor, logger, clock }),
        createPeerMessageHooks({
            conductor: peerMessageConductor, timezone: config.timezone, timeHeader: () => timeHeader(config.timezone), clock, logger,
        }),
        createAgentNamingHooks({ logger })
    );

    function buildOptions(resume: string | undefined): Options {
        return buildSessionQueryOptions({
            role:                 'perch',
            systemPrompt,
            // See createConversationConductor: read at every open and reopen, not captured here.
            subagentSystemPrompt: () => subagentSystemPrompt,
            mcpServers:           sessionMcpServers,
            plugins,
            hooks,
            resume,
            mainModel,
            fallbackModel,
            crossVendorRoutes,
            // See createConversationConductor's identical comment: no per-open InterruptFlag is
            // threaded into this callback, so the stderr classifier cannot distinguish an
            // expected interrupt-abort's stderr from a real error — log-level only, no functional effect.
            isInterrupting:       () => false,
        });
    }

    const retryPolicy = loadRetryConfig().claude;

    const conductor = createConductor({
        role:                     'perch',
        queryFn,
        buildOptions,
        clock,
        readRss:                  () => process.memoryUsage().rss,
        ledgerStore,
        config,
        retryPolicy,
        journal,
        resumeStore,
        // #98: the fresh/restart_resume bundle rides in the opening [BOOT] handshake, fed the
        // conductor's own recovery read. If the full build fails or times out, the recovery the
        // conductor has already journaled as task_lost is still rendered, with no fetch.
        buildBootBundle:          async ({ kind, lostTasks, undelivered }) => buildBootBundleText(kind, { lostTasks, undelivered }),
        renderBootBundleFallback: ({ kind, lostTasks, undelivered }) => formatRecoveryOnlyBootBundle({
            role: 'perch', kind, lostTasks, undelivered,
        }),
        logger,
        taskLaunches: taskLaunchRegistry,
        onWakeTurnSettled,
        onSessionLost,
    });
    function getConductor(): Conductor {
        return conductor;
    }

    /** True between `onSlotStart` and `onSlotEnd` — i.e. while a perch slot turn is live. */
    let slotActive = false;
    /** True once an identity change has rebuilt the prompts but the reopen has not been asked for. */
    let identityReopenPending = false;
    /** See createConversationConductor's identical chain. */
    let identityRefresh: Promise<void> = Promise.resolve();

    /** Asks for the deferred reopen, if one is owed and no slot is currently running. */
    function maybeReopenForIdentity(): void {
        if(!identityReopenPending || slotActive) {
            return;
        }
        identityReopenPending = false;
        conductor.requestReopen('an identity change');
    }

    /** See createConversationConductor's `scheduleIdentityRefresh` — identical but for the deferral. */
    function scheduleIdentityRefresh(): void {
        const previous = identityRefresh;
        identityRefresh = (async (): Promise<void> => {
            await previous;
            try {
                const revision = identityCache.revision();
                const next = await identityCache.get();
                if(identityCache.revision() !== revision) {
                    return;
                }
                const nextSystemPrompt = buildSessionSystemPrompt({ role: 'perch', identity: next });
                if(nextSystemPrompt === systemPrompt) {
                    return;
                }
                // Stryker disable next-line llm: buildSessionSystemPrompt returns a primitive string, so concatenating an empty string is the identity.
                systemPrompt = nextSystemPrompt;
                subagentSystemPrompt = buildSubagentSystemPrompt({ identity: next });
                identityReopenPending = true;
                maybeReopenForIdentity();
            } catch (error: unknown) {
                logger.error({ error }, 'Rebuilding the perch system prompt after an identity change failed');
            }
        })();
    }

    identityCache.onChange(scheduleIdentityRefresh);
    if(identityCache.revision() !== revisionAtStart) {
        scheduleIdentityRefresh();
    }

    /** Handed to the perch driver by the composition root — see {@link PerchConductorResult.slotHooks}. */
    const slotHooks: PerchSlotHooks = {
        onSlotStart: () => { slotActive = true; },
        onSlotEnd:   () => {
            slotActive = false;
            maybeReopenForIdentity();
        },
    };

    // Q11: see createConversationConductor's identical wiring/comment above.
    createCompactionThresholdTuner({
        ledgerStore,
        telemetry:           compactionTelemetry,
        config,
        getThresholdPercent: () => conductor.getCompactionThresholdPercent(),
        setThresholdPercent: (percent) => { conductor.setCompactionThresholdPercent(percent); },
        clock,
        logger,
    });

    attachSessionTurnSynopsis({ conductor, ledgerStore, identity, clock, onThinkingContentUpdate });

    return {
        conductor, ledgerStore, compactionTelemetry, setWakeTurnDelivery, slotHooks,
    };
}
