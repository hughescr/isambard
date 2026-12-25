/**
 * Builds the two long-lived sessions, conversation and perch. One function, `buildSession`, builds
 * both: tool servers, system prompt, ledger, hooks, boot bundle, conductor, and the refresh after an
 * identity change. What a role does differently is in its {@link SessionPolicy}, which the public
 * constructors {@link createConversationConductor} and {@link createPerchConductor} write out.
 *
 * Nothing here opens a session. The session supervisor (`src/app/runtime.ts`) does, once the Discord
 * bot is ready. A conversation that cannot open ends the process with code 1, to be started again by
 * hand; a perch session that cannot open leaves perch disabled. There is no fallback agent.
 *
 * The boot bundle has two delivery paths (#98), fed by one builder per role: the fresh and
 * restart-resume bundles go to the conductor's `buildBootBundle`, which carries them in each
 * query's opening `[BOOT]` handshake, and the compaction bundle goes to the SessionStart
 * callback, the only source the real SDK fires it for
 * (anthropics/claude-agent-sdk-typescript#465).
 *
 * @module app/sessions
 */
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@hughescr/logger';
import { createMcpServerInstances, type McpSharedDeps } from './mcp-servers';
import { createQuotaPoller, type CreateQuotaPollerParams, type QuotaPoller } from './quota-poller';
import {
    attachTurnSynopsis,
    buildSessionQueryOptions,
    buildSessionSystemPrompt,
    buildSubagentSystemPrompt,
    createAgentNamingHooks,
    createBootBundleBuilder,
    createBootBundleHooks,
    createCompactionHooks,
    createConductor,
    createContextPolicy,
    createLedgerStore,
    createPeerMessageHooks,
    createSessionLifecycleHooks,
    createSynopsisBudget,
    createSynopsisGenerator,
    createTaskLaunchHooks,
    createTaskLaunchRegistry,
    composeAmbientLines,
    formatTimeHeader,
    mergeHookMaps,
    withAmbientLines,
    formatRecoveryOnlyBootBundle,
    type BootBundleRequest,
    type BuildBootBundleInput,
    type Clock,
    type Conductor,
    type ContextPolicy,
    type CreateBootBundleBuilderParams,
    type DeliverableEnvelope,
    type Envelope,
    type IdentitySource,
    type LedgerStore,
    type QueryEnvelope,
    type TaskQueryEnvelope,
    type ResumeStore,
    type SessionRole,
    type TimeHeaderProvider,
    type SessionJournal,
    type SessionQueryFn,
    type StateTopSetSource,
    type TurnResult,
    type CalendarAgendaSource,
    type PerchSlotHooks
} from '@/agent';
import { type UserId, type SessionConfig, loadRetryConfig  } from '@/config';
import type { ServiceHealthRegistry } from '@/services';

/** The subset of `ContextBuilder` the boot bundle and context policy depend on. */
type BootContextSource = CreateBootBundleBuilderParams['contextBuilder'];

/** How many distinct recently-submitted Discord authors the boot bundle's `recentUsers` section reports, most recent first. */
const RECENT_AUTHORS_LIMIT = 10;

/**
 * How far back a compaction's bundle shows events while `contextPolicy.eventsSinceMs()` has no mark
 * yet, for example when a compaction comes before the first Discord turn. Without it, such a bundle
 * would show no events at all. Matches the default of `sessionConfigSchema`'s `bootEventsWindowMs`.
 */
const DEFAULT_BOOT_EVENTS_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Dependencies for {@link createSessionAmbience}. */
export interface CreateSessionAmbienceParams {
    /** The zone every ambient wall-clock stamp is rendered in — `config.session.timezone`. */
    timezone: string
    clock:    Clock
    logger:   Pick<Logger, 'debug'>
    /**
     * Everything {@link createQuotaPoller} needs beyond the clock and logger: the injected
     * `fetch`, and optionally the gateway report's URL, its per-poll `headers` factory and the
     * poll interval. Required (rather than defaulted to the global `fetch`) so the process's one
     * real network dependency is named at the composition root, not hidden here.
     */
    quota:    Omit<CreateQuotaPollerParams, 'clock' | 'logger'>
}

/**
 * The process-wide ambient surface both session roles share (session-peers block 4): one quota
 * poller holding the gateway's provider report, and one time-header provider per role.
 */
export interface SessionAmbience {
    /**
     * Registers a role's ledger store, keyed by the role the store itself carries. Registration
     * does two things: the ledger becomes readable by both roles' time-header providers, and its
     * `result` frames drive {@link QuotaPoller.noteResult} so a busy session refreshes promptly.
     */
    register:      (ledgerStore: LedgerStore) => void
    /**
     * The memoized {@link TimeHeaderProvider} for `role` — the same function object on every
     * call, so the one-time "shared with Craig's own sessions" note is spent once per session
     * rather than once per producer that asks for a header.
     */
    timeHeaderFor: (role: SessionRole) => TimeHeaderProvider
    /** The single poller both roles' headers read; the caller owns `start`/`stop`. */
    quotaPoller:   QuotaPoller
}

/** The other role, for the ambient other-session line. */
function otherRole(role: SessionRole): SessionRole {
    return role === 'conversation' ? 'perch' : 'conversation';
}

/**
 * Builds the shared ambient surface (session-peers block 4), including the process's ONE
 * {@link createQuotaPoller}.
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
    const quotaPoller = createQuotaPoller({ ...quota, clock, logger });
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
                other:            ledgers.get(otherRole(role))?.get(),
                now:              new Date(clock.now()),
                timezone,
                sharedQuotaNote:  !noteShown,
                providerSnapshot: quotaPoller.getSnapshot?.(),
            });
            // A header built before the role's ledger was registered returned above, without a
            // quota line, so it does not spend the one-time note.
            noteShown = true;
            return withAmbientLines(header, lines);
        };
    }

    return {
        register(ledgerStore: LedgerStore): void {
            ledgers.set(ledgerStore.get().role, ledgerStore);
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

/** What both constructors take. */
interface SessionParams {
    config:              SessionConfig
    /** Main model for the session (`config.agent.mainModel`, from ISAMBARD_MAIN_MODEL). */
    mainModel:           string
    /** Model used when the main one is unavailable (`config.agent.fallbackModel`, from ISAMBARD_FALLBACK_MODEL). */
    fallbackModel:       string
    queryFn:             SessionQueryFn
    /** What the tool servers of every session share. Each session builds its own servers from it, once: a server cannot serve two sessions. */
    mcpShared:           McpSharedDeps
    /** Builds the session's own email server. Both sessions get one, because perch triages the inbox too. */
    emailServerFactory?: () => McpServerConfig
    contextBuilder:      BootContextSource
    /** An identity that cannot be read when a session is built rejects the build, so no session opens without it. */
    identitySource:      Omit<IdentitySource, 'changed'>
    taskListReader:      CreateBootBundleBuilderParams['taskListReader']
    journal:             SessionJournal
    resumeStore:         ResumeStore
    clock:               Clock
    logger:              Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>
    /** Register model-pinned utraque sub-agents; false in direct-Claude mode. */
    crossVendorRoutes?:  boolean
    /**
     * The process-wide ambient surface. When given, the session's ledger is registered with it, so
     * that the other session's turns can see this one, and every time header comes from
     * `ambience.timeHeaderFor(role)`. Otherwise the headers are the bare `formatTimeHeader`.
     */
    ambience?:           SessionAmbience

    /** Fed every turn's accumulated thinking content by the session's turn synopsis producer (the idle Discord status's context buffer in `src/index.ts`). */
    onThinkingContentUpdate?: (content: string) => void
    /** Passed to the conductor: called once when the open session is gone and could not be reopened (#282). */
    onSessionLost?:           () => void
}

/** What both constructors return. `E` is the envelope that the reply of a background-work turn is delivered with. */
interface SessionResult<E extends DeliverableEnvelope> {
    /** Built, not opened. */
    conductor:           Conductor
    ledgerStore:         LedgerStore
    /**
     * Sets the function that delivers the reply of a turn that background work started. The Discord
     * objects it needs do not exist yet when the session is built, so `bot.ts` calls this once from
     * `clientReady`. Until then such a reply is logged as a warning and dropped.
     */
    setWakeTurnDelivery: (fn: WakeTurnDelivery<E>) => void
}

type WakeTurnDelivery<E> = (envelope: E, result: TurnResult) => Promise<void>;

/** A boot bundle to build: one that the conductor asks for at an open, or the one after a compaction, which loses nothing. */
type BundleRequest = BootBundleRequest | { kind: 'compact', lostTasks: string[], undelivered: string[] };

/** Everything that one role does differently from the other. {@link buildSession} does the rest, the same for both. */
interface SessionPolicy<E extends DeliverableEnvelope> {
    /** Also selects the prompt, the peer name, the bundle's sections and, in `createMcpServerInstances`, the browser server. */
    role:                      SessionRole
    /** Whether a Discord message that a tool sends in a notification turn is marked as such, so that its discard notice wakes nobody (#141). Notifications go to the conversation only. */
    marksNotificationSends:    boolean
    /** The `[Channels]` section of a fresh bundle. */
    channelListProvider?:      () => Promise<string | undefined>
    /** Chooses what a boot bundle contains, and renders it with `render`, which adds the kind and the running tasks. */
    buildBootBundle:           (request: BundleRequest, render: (input: Omit<BuildBootBundleInput, 'kind' | 'activeTasks'>) => Promise<string>) => Promise<string>
    /** What the handshake carries when the bundle fails or is late; omitted, only the bare `[BOOT]` marker. */
    renderBootBundleFallback?: (request: BootBundleRequest) => string
    /** Runs after the conductor has heard that a compaction ended. */
    onCompacted:               () => void
    /** Makes the envelope that a background-work reply is delivered with. */
    toDeliverable:             (envelope: TaskQueryEnvelope) => E
    /** Decides when the session may close and resume with the prompt of a changed identity: calls `reopen` now or later. */
    scheduleIdentityReopen:    (reopen: () => void) => void
}

/** Builds one session of either role. The caller opens the conductor when it decides opening is safe. */
async function buildSession<E extends DeliverableEnvelope>(params: SessionParams, policy: SessionPolicy<E>): Promise<SessionResult<E>> {
    const {
        config, mainModel, fallbackModel, queryFn, mcpShared, emailServerFactory, contextBuilder, identitySource, taskListReader,
        journal, resumeStore, clock, logger, crossVendorRoutes, ambience, onThinkingContentUpdate, onSessionLost,
    } = params;
    const { role } = policy;

    // One provider for every time header of this session, so the ambient lines about the other
    // session and the quota ride along on every turn.
    const headerFor: TimeHeaderProvider = ambience?.timeHeaderFor(role) ?? formatTimeHeader;
    const timeHeader = (): string => headerFor(config.timezone);

    // The conductor's open() seeds it with the launches of the previous process, before any hook can fire.
    const taskLaunches = createTaskLaunchRegistry({ journal });

    const mcpServers = createMcpServerInstances(mcpShared, {
        role,
        emailServerFactory,
        inNotificationTurn: policy.marksNotificationSends ? () => getConductor().status().turn?.kind === 'notification' : undefined,
    });

    // The revision is read before the await: a write that lands between this read and the
    // subscription below reaches no listener, and the session would keep a stale identity.
    const revisionAtStart = identitySource.revision();
    const identity = await identitySource.get();
    // An identity change replaces both prompts, and every open and reopen reads them anew. Both come
    // from one read, so a session and everything it launches agree about who Isambard is.
    let systemPrompt = buildSessionSystemPrompt({ role, identity });
    let subagentSystemPrompt = buildSubagentSystemPrompt({ identity });

    const ledgerStore = createLedgerStore(role, { logger });
    ambience?.register(ledgerStore);
    const bundleBuilder = createBootBundleBuilder({
        role, contextBuilder, taskListReader, timeHeader,
        channelListProvider: policy.channelListProvider,
        now:                 () => clock.now(),
        bootEventsWindowMs:  config.bootEventsWindowMs,
    });

    async function buildBootBundle(request: BundleRequest): Promise<string> {
        return policy.buildBootBundle(request, async input => bundleBuilder.build({
            ...input,
            kind:        request.kind,
            // The conductor builds the fresh bundle of an in-process reopen while the ledger still
            // lists the old session's tasks. The reopen's own `[BOOT]` text has already named them as
            // probably ended (#62), so the bundle must not call them running.
            activeTasks: request.kind !== 'compact' && request.cause !== 'boot'
                ? []
                : ledgerStore.get().tasks.map(task => task.description || task.id),
        }));
    }

    // Built once and shared by every query. The hooks fire only after open(), when the conductor
    // declared below exists.
    const hooks = mergeHookMaps(
        createBootBundleHooks(async () => buildBootBundle({ kind: 'compact', lostTasks: [], undelivered: [] })),
        createCompactionHooks({
            onCompactionStart: (trigger) => { getConductor().compactionStarted(trigger); },
            onCompactionEnd:   () => {
                getConductor().compactionCompleted();
                policy.onCompacted();
            },
        }),
        createSessionLifecycleHooks(),
        createTaskLaunchHooks({
            registry:  taskLaunches,
            conductor: {
                status:        () => getConductor().status(),
                adoptWakeTurn: (input) => { getConductor().adoptWakeTurn(input); },
            },
            logger, clock,
        }),
        createPeerMessageHooks({
            conductor: { adoptPeerTurn: (envelope) => { getConductor().adoptPeerTurn(envelope); } },
            timezone:  config.timezone,
            timeHeader, clock, logger,
        }),
        createAgentNamingHooks({ logger })
    );

    let deliverWakeTurn: WakeTurnDelivery<E> | undefined;

    const conductor = createConductor({
        role, queryFn, clock, ledgerStore, config, journal, resumeStore, buildBootBundle, logger, taskLaunches, onSessionLost,
        buildOptions: resume => buildSessionQueryOptions({
            role, systemPrompt, mcpServers, hooks, resume, mainModel, fallbackModel, crossVendorRoutes,
            subagentSystemPrompt: () => subagentSystemPrompt,
        }),
        retryPolicy:              loadRetryConfig().claude,
        renderBootBundleFallback: policy.renderBootBundleFallback,
        onWakeTurnSettled:        async (envelope, result) => {
            if(deliverWakeTurn === undefined) {
                logger.warn({ envelopeId: envelope.id }, 'wake turn settled before delivery was attached');
                return;
            }
            await deliverWakeTurn(policy.toDeliverable(envelope), result);
        },
    });
    function getConductor(): Conductor {
        return conductor;
    }

    /** The refreshes run one after another, so that the prompt of the last write wins and not that of the slowest read. */
    let identityRefresh: Promise<void> = Promise.resolve();

    /**
     * Rebuilds both prompts from the current identity and, if the system prompt has changed, has the
     * session closed and resumed: the SDK fixes a `systemPrompt` when the query starts.
     */
    function scheduleIdentityRefresh(): void {
        const previous = identityRefresh;
        identityRefresh = (async (): Promise<void> => {
            await previous;
            try {
                const revision = identitySource.revision();
                const next = await identitySource.get();
                if(identitySource.revision() !== revision) {
                    // A newer write came during the read. It has queued its own refresh, and this text is out of date.
                    return;
                }
                const nextSystemPrompt = buildSessionSystemPrompt({ role, identity: next });
                if(nextSystemPrompt === systemPrompt) {
                    // Not every write to the identity changes the prompt, and a reopen would then change nothing.
                    return;
                }
                systemPrompt = nextSystemPrompt;
                subagentSystemPrompt = buildSubagentSystemPrompt({ identity: next });
                policy.scheduleIdentityReopen(() => {
                    conductor.requestReopen('an identity change');
                });
            } catch (error: unknown) {
                logger.error({ error }, `Rebuilding the ${role} system prompt after an identity change failed`);
            }
        })();
    }

    identitySource.onChange(scheduleIdentityRefresh);
    if(identitySource.revision() !== revisionAtStart) {
        // A write landed before the subscription. A needless refresh is free: an unchanged prompt reopens nothing.
        scheduleIdentityRefresh();
    }

    // #39: the generator and the budget are this session's own. With a shared generator one session's
    // Haiku call aborted the other's, and with a shared budget a busy session would starve the other's
    // "working on …" line. Attached before open(), so that the line does not depend on Discord presence.
    // The generator keeps the identity read above when the identity changes. Never detached.
    attachTurnSynopsis({
        conductor,
        ledgerStore,
        generator: createSynopsisGenerator({ identityContext: identity, now: () => clock.now() }),
        budget:    createSynopsisBudget({ now: () => clock.now() }),
        clock,
        onThinkingContentUpdate,
    });

    return {
        conductor,
        ledgerStore,
        setWakeTurnDelivery: (fn) => { deliverWakeTurn = fn; },
    };
}

/** Dependencies and configuration for {@link createConversationConductor}. */
export interface CreateConversationConductorParams extends SessionParams {
    /** Wider than perch's, for the {@link ContextPolicy}: what changed in the state memories and in the agenda. */
    contextBuilder:      BootContextSource & StateTopSetSource & CalendarAgendaSource
    /** Drives the `[Service health]` note of the {@link ContextPolicy}. Omitted, there is never a note. */
    healthRegistry?:     Pick<ServiceHealthRegistry, 'buildStatusSummary' | 'getAll'>
    /** Builds the `[Channels]` boot-bundle section. Invoked lazily, only when a fresh bundle is built for an open — never at construction. */
    channelListProvider: () => Promise<string | undefined>
}

/** What {@link createConversationConductor} returns. */
export interface ConversationConductorResult extends SessionResult<Envelope> {
    contextPolicy: ContextPolicy
}

/**
 * Builds the conversation session. It differs from perch in this:
 *  - A {@link ContextPolicy} keeps what the turns have already shown, so a turn carries only what
 *    changed. A compaction resets it, because the summary may have dropped what was shown.
 *  - No boot bundle names lost tasks or undelivered replies, not even when a full build fails: the
 *    catch-up text of the same start (`catchup-setup.ts`) reports them, and they must not come twice.
 *  - A fresh bundle lists the channels and the people who wrote last.
 *  - Tool sends in a notification turn are marked.
 * @param params See {@link CreateConversationConductorParams}.
 * @returns See {@link ConversationConductorResult}; the conductor has NOT been opened.
 */
export async function createConversationConductor(params: CreateConversationConductorParams): Promise<ConversationConductorResult> {
    const { contextBuilder, healthRegistry, channelListProvider, clock } = params;
    const contextPolicy = createContextPolicy({ now: () => clock.now(), contextBuilder, healthRegistry });

    /** Who wrote to Izzy on Discord last, most recent first. */
    let recentAuthors: UserId[] = [];
    function recordRecentAuthor(authorId: UserId | undefined): void {
        // Stryker disable next-line llm: authorId is a validated non-empty Discord user ID or undefined, never null or '', so the loose-undefined and falsy variants of this guard coincide with the strict one.
        if(authorId === undefined) {
            return;
        }
        recentAuthors = [authorId, ...recentAuthors.filter(id => id !== authorId)].slice(0, RECENT_AUTHORS_LIMIT);
    }

    const { conductor, ...session } = await buildSession<Envelope>(params, {
        role:                   'conversation',
        marksNotificationSends: true,
        channelListProvider,
        async buildBootBundle({ kind }, render) {
            const input = { lostTasks: [], undelivered: [], recentUsers: recentAuthors };
            if(kind !== 'compact') {
                return render(input);
            }
            // The marks advance only once the bundle is built, and to what was read before the build, so
            // that a change during the build is still shown later (#270).
            const readAtMs = clock.now();
            const stateRead = await contextPolicy.stateTopSetDelta();
            const text = await render({ ...input, eventsSinceMs: contextPolicy.eventsSinceMs() ?? (readAtMs - DEFAULT_BOOT_EVENTS_WINDOW_MS) });
            contextPolicy.markEventsSeen(readAtMs);
            contextPolicy.markStateReseeded(stateRead);
            return text;
        },
        // What the compaction's own bundle showed stays the baseline.
        onCompacted:            () => { contextPolicy.resetAll(); },
        toDeliverable:          envelope => envelope,
        scheduleIdentityReopen: (reopen) => { reopen(); },
    });

    return {
        ...session,
        contextPolicy,
        // Only a caller of submit() sees who wrote an envelope, so submit() is wrapped to record it.
        conductor: {
            ...conductor,
            submit: (envelope: QueryEnvelope, options) => {
                // Stryker disable next-line LlmComparison: QueryEnvelope.kind is the closed EnvelopeKind union, and 'discord' is the only member that starts with 'discord', so startsWith('discord') selects exactly the same envelopes as ===.
                if(envelope.kind === 'discord') {
                    recordRecentAuthor(envelope.authorId);
                }
                return conductor.submit(envelope, options);
            },
        },
    };
}

/** Dependencies and configuration for {@link createPerchConductor}. */
export type CreatePerchConductorParams = SessionParams;

/** What {@link createPerchConductor} returns. */
export interface PerchConductorResult extends SessionResult<DeliverableEnvelope> {
    /**
     * The perch driver's slot-boundary callbacks, to be handed to `createPerchDriver` (via
     * `bot.ts` / `perch-setup.ts`). They exist so an identity change can wait: the long-lived
     * perch SDK session runs time-boxed slots, and closing it mid-slot would abort the slot turn,
     * so a prompt refresh is held until `onSlotEnd` and applied between slots.
     */
    slotHooks: PerchSlotHooks
}

/**
 * Builds the perch session. It differs from the conversation in this:
 *  - There is no {@link ContextPolicy}. Perch runs only a handful of turns a day, and each one
 *    carries its full context (`agent/perch/envelope.ts`), so there is no baseline to keep.
 *  - Its boot bundles report the lost tasks and undelivered replies that `Conductor.open()` found,
 *    since no catch-up text does. They do so even when the full build fails, because the conductor
 *    has already journaled those tasks as lost and will not report them again. A reopen and a
 *    compaction (#289) report none.
 *  - A reply to background work goes to the perch channel, whatever channel the work came from.
 *  - A changed identity waits until no slot runs.
 * @param params See {@link CreatePerchConductorParams}.
 * @returns See {@link PerchConductorResult}; the conductor has NOT been opened.
 */
export async function createPerchConductor(params: CreatePerchConductorParams): Promise<PerchConductorResult> {
    let slotActive = false;
    /** The reopen that a changed identity still owes; one is enough for any number of changes. */
    let pendingReopen: (() => void) | undefined;

    function reopenBetweenSlots(): void {
        if(slotActive) {
            return;
        }
        const reopen = pendingReopen;
        pendingReopen = undefined;
        reopen?.();
    }

    const session = await buildSession<DeliverableEnvelope>(params, {
        role:                   'perch',
        marksNotificationSends: false,
        buildBootBundle:        async ({ lostTasks, undelivered }, render) => render({
            lostTasks,
            undelivered,
            // Stryker disable next-line ArrayDeclaration: the shared input requires this field, but every perch formatter branch ignores recentUsers by design
            recentUsers: [],
        }),
        renderBootBundleFallback: ({ kind, lostTasks, undelivered }) => formatRecoveryOnlyBootBundle({ role: 'perch', kind, lostTasks, undelivered }),
        onCompacted:              () => undefined,
        // The kind 'perch' routes the reply to the well-known perch channel, and a channel would win over
        // it. The journal keeps the original envelope for recovery.
        toDeliverable:            ({ channelId: _launchChannel, ...envelope }) => ({ ...envelope, kind: 'perch' }),
        scheduleIdentityReopen:   (reopen) => {
            pendingReopen = reopen;
            reopenBetweenSlots();
        },
    });

    return {
        ...session,
        slotHooks: {
            onSlotStart: () => { slotActive = true; },
            onSlotEnd:   () => {
                slotActive = false;
                reopenBetweenSlots();
            },
        },
    };
}
