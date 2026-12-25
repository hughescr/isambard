/**
 * The session supervisor: the composition root's owner of session open, failure, shutdown and
 * crash-recovery POLICY. The primitives it composes all live in `src/agent/session/`
 * (`Conductor.open`, `createShutdown`, `computeRecovery`/`lastKnownAt`, `runBootSequence`); the
 * platform side (the Discord bot) only signals readiness, attaches its post-open wiring and
 * supplies a replay/ingress-gate {@link BootRecoveryAdapter}.
 *
 * Policy, per role:
 *  - conversation — opened first, under {@link CONDUCTOR_OPEN_TIMEOUT_MS}. A rejected or timed-out
 *    open logs and calls the injected `exit(1)`: there is no fallback agent to degrade to. Nothing
 *    restarts the process; that is done by hand. Perch is not attempted.
 *  - perch — opened next, under the same timeout. A failure logs and leaves perch disabled for the
 *    rest of the process, with no restart and no retry.
 *
 * A session that opened, went away later and could not be reopened takes the same path
 * ({@link SessionSupervisor.sessionLost}, #282), and its owner is told in Discord. The application
 * is running by then, so a lost conversation stops it in the normal way before the `exit(1)`.
 *
 * Every session open goes through `Conductor.open()`, whose `[BOOT]` handshake is what makes the
 * real SDK emit its `system/init` frame at all (see `src/agent/session/conductor.ts`). Lifecycle
 * cancellation joins an open already underway, but never begins the next role after abort.
 *
 * @module app/runtime
 */
import type { Logger } from '@hughescr/logger';
import { stopThenExit } from './lifecycle';
import type { StartupChain } from './startup-chain';
import {
    computeRecovery,
    createShutdown,
    lastKnownAt,
    runBootSequence,
    type BootRecoveryAdapter,
    type BootRecoveryRuntime,
    type Clock,
    type Conductor,
    type SessionJournal,
    type SessionOpenOutcome,
    type SessionRole,
    type Shutdown,
    type TimerHandle
} from '@/agent';

/**
 * Bound on how long one conductor `open()` may take before it is treated as failed. `open()` only
 * rejects on an explicit session-closed error — a wedged CLI child (hung auth prompt, stalled
 * network, never emitting an init frame) leaves it pending forever. Racing against this timeout
 * turns a hang into the same failure a rejection takes: `exit(1)` for the conversation session,
 * perch disabled for the perch session.
 */
export const CONDUCTOR_OPEN_TIMEOUT_MS = 30_000;

/**
 * How far back boot-time crash recovery reads a session journal — matches `Conductor`'s own
 * internal recovery window (P8). `Conductor.open()` computes and consumes its own
 * `RecoveryResult` internally without exposing it, so the boot sequence recomputes it from a
 * fresh read over the same window.
 */
export const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** One long-lived session the supervisor opens and shuts down: a built, not-yet-opened conductor and its own journal. */
export interface SupervisedSession {
    conductor: Pick<Conductor, 'open' | 'shutdown'>
    journal:   SessionJournal
}

/** Dependencies and configuration for {@link createSessionSupervisor}. */
export interface CreateSessionSupervisorParams {
    /** The conversation session, when built. */
    conversation?:  SupervisedSession
    /** The perch session, when built (perch enabled). */
    perch?:         SupervisedSession
    /** Per-open bound; defaults to {@link CONDUCTOR_OPEN_TIMEOUT_MS}. */
    openTimeoutMs?: number
    /** Forwarded to every opened session's `shutdown()` — `config.session.shutdownTurnWaitMs`. */
    turnWaitMs:     number
    /** Bounds the whole cross-session shutdown — `config.session.shutdownDeadlineMs`. */
    deadlineMs:     number
    /** Replay durable notices through the live bridge after the conversation handshake. */
    replayNotices?: () => void
    /** Wait for the host's already-stopped producers before flushing the shared journal. */
    joinProducers?: () => Promise<void>
    /** Stops live ingress; the shutdown's first step. */
    stopIngress:    () => void | Promise<void>
    /** Stops the whole application, as a signal does. */
    stopApp:        () => Promise<void>
    /** Starts to post `text` where the owner sees it. Must not throw; a failed post is its own to log. */
    tellOwner:      (text: string) => void
    /** Terminates the process; called with `1` when the conversation open fails, or its session is lost. */
    exit:           (code: number) => void
    clock:          Clock
    logger:         Pick<Logger, 'info' | 'warn' | 'error'>
}

/** The session supervisor returned by {@link createSessionSupervisor}. */
export interface SessionSupervisor {
    /** Opens conversation then perch under per-role policy, skipping roles not yet started after abort. Single-flight: later calls return the first call's promise. */
    openSessions(signal?: AbortSignal): Promise<SessionOpenOutcome>
    /** The cross-session shutdown over exactly the sessions that opened; `undefined` until {@link openSessions} has settled with at least one open session. */
    readonly shutdown: Shutdown | undefined
    /** Runs boot-time crash recovery through `adapter` once the conversation session is open; a no-op otherwise. */
    runRecovery(adapter: BootRecoveryAdapter): Promise<void>
    /**
     * Applies the policy for a session that opened, went away and could not be reopened (#282).
     * Conversation: stops ingress, tells the owner, stops the application within its time limit and
     * exits with `1`. Perch: tells the owner; the conductor's `failed` lifecycle keeps perch off.
     */
    sessionLost(role: SessionRole): void
}

/**
 * Stop host ingress and start the shutdown budget before the conductors drain, but keep
 * outbound tools alive until their turns have finished. The shared flush, host and app
 * fallback join the same work. With no host, the fallback starts the budget itself. At the
 * deadline it stops waiting but cancels nothing: work left behind may write to a closed store and
 * lose that write, so the next start can repeat it.
 */
export function createProducerJoin(stop: () => readonly Promise<unknown>[], deadlineMs: number, clock: Clock, logger: Pick<Logger, 'warn'>): {
    begin:  (work: Promise<unknown>) => void
    finish: () => Promise<void>
} {
    let hostWork: Promise<unknown> | undefined;
    let expiresAt: number | undefined;
    let joining: Promise<void> | undefined;

    function begin(work: Promise<unknown>): void {
        hostWork = work;
        expiresAt = clock.now() + deadlineMs;
    }

    function finish(): Promise<void> {
        const remaining = expiresAt === undefined ? deadlineMs : Math.max(0, expiresAt - clock.now());
        joining ??= runWithin(() => Promise.allSettled([...stop(), hostWork]), remaining, 'the producers did not finish in time', clock).catch((error: unknown) => {
            logger.warn({ error, deadlineMs, msg: 'Shutdown could not wait for all producers; abandoning them' });
        });
        return joining;
    }

    return { begin, finish };
}

/** An operation of the application did not finish within its time limit. The message is Isambard's own, so the log shows it. */
export class DeadlineExceededError extends Error {
    override readonly name = 'DeadlineExceededError';
}

/** Bound an operation without leaving a timer behind when it finishes first. */
async function runWithin(run: () => Promise<unknown>, ms: number, message: string, clock: Clock): Promise<void> {
    let timer: TimerHandle | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = clock.setTimer(() => {
            reject(new DeadlineExceededError(message));
        }, ms);
    });
    try {
        await Promise.race([run(), timeout]);
    } finally {
        clock.clearTimer(timer!);
    }
}

/**
 * Builds the runtime half of boot-time crash recovery over one session journal: the recovery
 * window read, the recovery computation and the boot sequence itself.
 * @param journal The conversation session's journal.
 * @param clock Supplies "now" for the recovery window.
 * @param logger Records boot-recovery completion milestones.
 * @param openingAt When this process began to open the session. Only turns before it count for
 * `knownAt`: a replayed notice or a wake can finish a turn between the open and this read, and
 * would otherwise hide every event since the previous process's last turn.
 * @returns A {@link BootRecoveryRuntime} for a host's {@link BootRecoveryAdapter}.
 */
export function createBootRecoveryRuntime(journal: Pick<SessionJournal, 'readSince' | 'flush'>, clock: Clock, logger: Pick<Logger, 'info'>, openingAt: Date): BootRecoveryRuntime {
    return {
        loadRecovery: async () => {
            const entries = await journal.readSince(clock.now() - RECOVERY_WINDOW_MS);
            return { recovery: computeRecovery(entries), knownAt: lastKnownAt(entries.filter(entry => entry.at < openingAt)) };
        },
        runBoot: params => runBootSequence({ ...params, journal, logger }),
    };
}

/**
 * Creates the session supervisor. See the module doc for the per-role policy.
 * @param params See {@link CreateSessionSupervisorParams}.
 * @returns A {@link SessionSupervisor}.
 */
export function createSessionSupervisor(params: CreateSessionSupervisorParams): SessionSupervisor {
    const { conversation, perch, openTimeoutMs = CONDUCTOR_OPEN_TIMEOUT_MS, turnWaitMs, deadlineMs, stopIngress, stopApp, tellOwner, exit, clock, logger } = params;

    let openPromise: Promise<SessionOpenOutcome> | undefined;
    let shutdown: Shutdown | undefined;
    // Set only once the conversation session has actually opened — the one precondition for
    // boot-time crash recovery.
    let openedConversation: { journal: SessionJournal, openingAt: Date } | undefined;

    function buildShutdown(opened: { name: string, session: SupervisedSession }[]): void {
        if(opened.length > 0) {
            // Arm conductor deadlines before createShutdown arms its outer timer. Otherwise
            // the outer timer can release storage a timer turn ahead of the terminal appends.
            // createShutdown calls stopIngress once, then joins each session concurrently.
            const sessions = opened.map(({ name, session }) => {
                let closing: Promise<void>;
                return {
                    name,
                    start(): void {
                        closing = session.conductor.shutdown({ turnWaitMs, deadlineMs });
                    },
                    shutdown: () => closing,
                };
            });
            shutdown = createShutdown({
                sessions,
                journal: {
                    flush: async () => {
                        await params.joinProducers?.();
                        await Promise.allSettled(opened.map(({ session }) => session.journal.flush()));
                    },
                },
                stopIngress: async () => {
                    await stopIngress();
                    for(const session of sessions) {
                        session.start();
                    }
                },
                clock,
                turnWaitMs,
                deadlineMs,
                logger,
            });
        }
    }

    function replayPendingNotices(signal: AbortSignal): void {
        if(signal.aborted) {
            return;
        }
        try {
            params.replayNotices?.();
        } catch (err) {
            logger.error({ error: err, msg: 'Pending notice replay failed; continuing startup' });
        }
    }

    async function doOpen(signal: AbortSignal): Promise<SessionOpenOutcome> {
        const opened: { name: string, session: SupervisedSession }[] = [];

        let conversationState: SessionOpenOutcome['conversation'] = 'absent';
        if(conversation && !signal.aborted) {
            const openingAt = new Date(clock.now());
            try {
                await runWithin(() => conversation.conductor.open(), openTimeoutMs, 'conductor.open() timed out', clock);
            } catch (err) {
                logger.error({ error: err, msg: 'Conductor open() failed — exiting; start Izzy again by hand' });
                exit(1);
                return { conversation: 'failed', perch: 'absent' };
            }
            conversationState = 'open';
            openedConversation = { journal: conversation.journal, openingAt };
            // Stryker disable next-line ArrayMethodSwap: opened is newly allocated and empty here, so either insertion makes conversation its sole first entry.
            opened.push({ name: 'conversation', session: conversation });
            replayPendingNotices(signal);
        }

        let perchState: SessionOpenOutcome['perch'] = 'absent';
        if(perch && !signal.aborted) {
            try {
                await runWithin(() => perch.conductor.open(), openTimeoutMs, 'perch conductor.open() timed out', clock);
                perchState = 'open';
                opened.push({ name: 'perch', session: perch });
            } catch (err) {
                logger.error({ error: err, msg: 'Perch conductor open() failed — perch disabled for this process, no restart' });
                perchState = 'disabled';
            }
        }

        buildShutdown(opened);
        return { conversation: conversationState, perch: perchState };
    }

    return {
        openSessions(signal = new AbortController().signal): Promise<SessionOpenOutcome> {
            openPromise ??= doOpen(signal);
            return openPromise;
        },

        get shutdown(): Shutdown | undefined {
            return shutdown;
        },

        async runRecovery(adapter: BootRecoveryAdapter): Promise<void> {
            if(openedConversation) {
                await adapter.recover(createBootRecoveryRuntime(openedConversation.journal, clock, logger, openedConversation.openingAt));
            }
        },

        sessionLost(role: SessionRole): void {
            // The notice can arrive after the next start, so it gives the time and reads as past.
            const ended = `Izzy's ${role} session ended at <t:${Math.floor(clock.now() / 1000)}:f> and could not be reopened`;
            if(role === 'perch') {
                logger.error({ msg: 'Perch session lost and could not be reopened — perch disabled for this process, no restart' });
                tellOwner(`${ended}. Perch time is off until the next restart; everything else keeps running. The log has the error.`);
                return;
            }
            logger.error({ msg: 'Conversation session lost and could not be reopened — shutting down; start Izzy again by hand' });
            void stopIngress();
            // Before the stop, which refuses new sends but finishes the ones already accepted.
            tellOwner(`${ended}, so Izzy shut down. They answer nothing until someone starts them again by hand. The log has the error.`);
            stopThenExit({ stop: stopApp, deadlineMs, clock, logger, exit, exitCode: 1, cause: { reason: 'conversation session lost' } });
        },
    };
}

/** The platform side of session startup — structurally satisfied by the Discord bot. */
export interface SessionHost {
    /** Resolves once the platform can host sessions (Discord: the guild cache and channel registry exist). */
    readonly ready:           Promise<void>
    /** Runs the platform's post-open wiring for `outcome`, and keeps `shutdown` for its own stop sequence. */
    attachSessions(outcome: SessionOpenOutcome, shutdown: Pick<Shutdown, 'run'> | undefined): Promise<void>
    /** The platform's replay/ingress-gate side of boot-time crash recovery. */
    readonly recoveryAdapter: BootRecoveryAdapter
}

/** Parameters for {@link startSessions}. */
export interface StartSessionsParams {
    host:       SessionHost
    supervisor: SessionSupervisor
    logger:     Pick<Logger, 'info' | 'error'>
    /** Lifecycle cancellation; abort releases the readiness wait and skips subsequent stages. */
    signal?:    AbortSignal
}

/**
 * The startup sequence, in its one required order: wait for the host's readiness, open the
 * sessions, attach the host's post-open wiring, then run boot-time crash recovery. Cancellation
 * releases a never-ready host immediately; an in-flight stage is joined before returning, so the
 * stop path can shut down all opened sessions without racing attachment or recovery. Never rejects —
 * a failure is logged and the remaining steps are skipped, exactly as a throw inside the host's
 * readiness handler used to skip the rest of its setup.
 * @param params See {@link StartSessionsParams}.
 */
export async function startSessions(params: StartSessionsParams): Promise<void> {
    const { host, supervisor, logger, signal = new AbortController().signal } = params;
    // Read through a function: cancellation can change across awaits, despite TypeScript's
    // narrowing of the readonly AbortSignal.aborted property.
    const isAborted = (): boolean => signal.aborted;
    if(isAborted()) {
        return;
    }
    let onAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
        onAbort = resolve;
    });
    signal.addEventListener('abort', onAbort);
    try {
        await Promise.race([host.ready, aborted]);
        if(isAborted()) {
            return;
        }
        const outcome = await supervisor.openSessions(signal);
        if(isAborted()) {
            return;
        }
        await host.attachSessions(outcome, supervisor.shutdown);
        if(isAborted()) {
            return;
        }
        logger.info({ conversation: outcome.conversation, perch: outcome.perch, msg: 'Sessions opened and attached to Discord' });
        await supervisor.runRecovery(host.recoveryAdapter);
    } catch (err) {
        logger.error({ err, msg: 'Session startup failed' });
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

/** Dependencies for host-first session teardown, including sessions that never attached. */
export interface StopSessionsParams {
    startup:    Pick<StartupChain, 'stop'>
    host:       { stop(fallbackShutdown?: Pick<Shutdown, 'run'>): Promise<void> }
    supervisor: Pick<SessionSupervisor, 'shutdown'>
}

/**
 * Abort and join startup before host teardown. Hand the supervisor's shutdown to the host
 * even if startup never reached attachment, so active turns drain before the host closes
 * its outbound sends. Keep an idempotent safety net in case host stop fails.
 */
export async function stopSessions({ startup, host, supervisor }: StopSessionsParams): Promise<void> {
    await startup.stop();
    try {
        await host.stop(supervisor.shutdown);
    } finally {
        await supervisor.shutdown?.run();
    }
}
