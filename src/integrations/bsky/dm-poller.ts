/**
 * Polls Bluesky for new unread DMs, while the service is available, and raises one notification, which
 * does not wake Izzy, for each batch of conversations with a new message. A second `start()`, or a
 * `stop()` before any start, does nothing.
 *
 * The conversations are stored as seen only after the notification was accepted, so none is lost;
 * its key ({@link batchKey}) keeps a repeat of the same batch from being announced again.
 *
 * @module integrations/bsky/dm-poller
 */
import { logger as defaultLogger, type Logger } from '@hughescr/logger';
import type { BskyCheckpointManager, ConversationWithMessage } from './checkpoint';
import type { BlueskyClient } from './client';
import type { NotifyFn } from '@/agent';
import type { ServiceHealthRegistry } from '@/services';

/** Default DM poll interval: 2 minutes. */
export const DEFAULT_DM_POLL_INTERVAL_MS = 120_000;

/** Dependencies for {@link createBskyDmPoller}. */
export interface BskyDmPollerOptions {
    client:            BlueskyClient
    checkpointManager: BskyCheckpointManager
    notify:            NotifyFn
    healthRegistry:    ServiceHealthRegistry
    /** Defaults to {@link DEFAULT_DM_POLL_INTERVAL_MS}. */
    intervalMs?:       number
    logger?:           Logger
}

/** An idempotently start/stoppable DM poller — see the module doc for the tick contract. */
export interface BskyDmPoller {
    start(): void
    /** Cancel the interval immediately and join all overlapping ticks. */
    stop(): Promise<void>
}

/**
 * Notification key of a batch: all its message ids, sorted. Every id counts because the bridge
 * reports a repeated key as accepted without announcing it, and an accepted batch is stored as seen.
 */
function batchKey(convos: ConversationWithMessage[]): string {
    return JSON.stringify(convos.map(convo => convo.lastMessage.id).toSorted((a, b) => a.localeCompare(b)));
}

/**
 * Builds a health-gated Bluesky DM poller. Returned unstarted — the caller decides when to
 * `start()`/`stop()` it (mirrors `bskyReconnectionLoop`, built by `setupBsky` but started/stopped
 * by `src/index.ts`).
 */
export function createBskyDmPoller(options: BskyDmPollerOptions): BskyDmPoller {
    const { client, checkpointManager, notify, healthRegistry } = options;
    const intervalMs = options.intervalMs ?? DEFAULT_DM_POLL_INTERVAL_MS;
    const log = options.logger ?? defaultLogger;

    const ticks = new Set<Promise<void>>();
    let intervalHandle: ReturnType<typeof setInterval> | null = null;

    /**
     * Reports a failed tick. The logger is itself fallible, and this runs inside tick()'s catch
     * handler, so a throw here would reject the unawaited tick() promise (fatal under Bun). When the
     * logger is the thing that is broken there is nowhere left to report to, so that case alone is
     * swallowed.
     */
    function logTickFailure(err: unknown): void {
        try {
            log.error({ err, msg: 'Bluesky DM poll tick failed' });
        } catch{
            // The logger itself failed: there is no remaining channel to report through.
        }
    }

    /** Never rejects: every failure, from the health check through to the logger, is contained here. */
    async function tick(): Promise<void> {
        try {
            if(!healthRegistry.isAvailable('bsky')) {
                return;
            }
            const { conversations } = await client.listConversations(undefined, undefined, 'unread');
            const newConvos = await checkpointManager.findNewDirectMessages(conversations);
            if(newConvos.length === 0) {
                return;
            }
            const accepted = notify({
                source: 'bsky-dm',
                text:   `${newConvos.length} new unread Bluesky conversation(s)`,
                wake:   false,
                key:    batchKey(newConvos),
            });
            // Accepted means handed over, not read. A refused batch (the conductor cannot take work
            // yet, see notification-bridge.ts's module doc) stays new for the next tick, and so does
            // an accepted one whose save fails, so its messages can be announced twice.
            if(accepted) {
                await checkpointManager.markDirectMessagesSeen(newConvos);
            }
        } catch (err) {
            logTickFailure(err);
        }
    }

    return {
        start(): void {
            if(intervalHandle) {
                return;
            }
            intervalHandle = setInterval(() => {
                // Never retain a completed poll behind a hung sibling. tick contains all errors.
                const current = tick();
                ticks.add(current);
                void current.finally(() => {
                    ticks.delete(current);
                });
            }, intervalMs);
        },
        async stop(): Promise<void> {
            if(intervalHandle) {
                clearInterval(intervalHandle);
                intervalHandle = null;
            }
            await Promise.all(ticks);
        },
    };
}
