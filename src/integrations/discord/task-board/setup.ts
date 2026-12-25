/**
 * Draws the task boards again on every ledger event, and on an interval while a board is running: its
 * elapsed times and clock go on when the SDK stream is silent, and a sub-agent that thinks sends
 * `task_progress` only about every thirty seconds.
 *
 * The fallback channel (see `compose.ts` for the tasks that need it) is looked up once per role at
 * setup, because one lookup per tick would read the database on every ledger event.
 *
 * @module integrations/discord/task-board/setup
 */
import type { Client } from 'discord.js';
import { composeTaskBoards } from './compose.js';
import { TaskBoardManager, type TaskBoardLogger } from './manager.js';
import type { LedgerStore } from '@/agent';
import type { TaskBoardConfig } from '@/config';

/** Wall clock used when the caller injects none. */
function systemNow(): Date {
    return new Date();
}

/** Construction inputs for {@link setupTaskBoard}. */
export interface SetupTaskBoardParams {
    readyClient:               Client
    /** Session ledgers to compose from — conventionally `[conversation, perch]`. */
    ledgers:                   readonly LedgerStore[]
    config:                    TaskBoardConfig
    /** IANA zone for the rendered footer clock. */
    timeZone:                  string
    logger:                    TaskBoardLogger
    /** Injectable clock; defaults to the system clock. */
    now?:                      () => Date
    /**
     * Resolves the channel a role's channel-less tasks post to (see the module doc). Called once
     * per distinct ledger role at setup; `undefined` (or a rejection, logged once) leaves that
     * role's channel-less tasks without a board. Omitted: no role has a fallback.
     */
    resolveFallbackChannelId?: (role: string) => Promise<string | undefined>
}

/** Result of {@link setupTaskBoard}. */
export interface TaskBoardSetupResult {
    /** Unsubscribes every ledger, clears the refresh interval and stops the manager. */
    stop: () => void
}

/**
 * Wires the live task board to the session ledgers. See the module doc for why the refresh
 * interval exists and when it runs.
 *
 * @param params See {@link SetupTaskBoardParams}.
 * @returns See {@link TaskBoardSetupResult}.
 */
export function setupTaskBoard(params: SetupTaskBoardParams): TaskBoardSetupResult {
    const {
        readyClient,
        ledgers,
        config,
        timeZone,
        logger,
        now = systemNow,
        resolveFallbackChannelId,
    } = params;

    const manager = new TaskBoardManager({
        client:         readyClient,
        logger,
        now,
        editIntervalMs: config.editIntervalMs,
        timeZone,
    });

    let refreshTimer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;
    const fallbackChannelIds: Record<string, string | undefined> = {};

    /** Composes every board from every ledger, applies them, and arms or clears the refresh. */
    function tick(): void {
        const views = composeTaskBoards(ledgers.map(store => store.get()), now(), { fallbackChannelIds });
        manager.applyViews(views);

        if(views.some(view => view.state === 'running')) {
            refreshTimer ??= setInterval(tick, config.refreshIntervalMs);
        } else {
            // `clearInterval(undefined)` is a no-op, so no armed guard is needed here.
            clearInterval(refreshTimer);
            refreshTimer = undefined;
        }
    }

    const unsubscribes = ledgers.map(store => store.subscribe(() => {
        tick();
    }));
    tick();

    /** Resolves `role`'s fallback once; a hit re-ticks so already-running channel-less tasks get their board now. */
    async function resolveFallback(role: string): Promise<void> {
        if(resolveFallbackChannelId === undefined) {
            return;
        }
        try {
            const channelId = await resolveFallbackChannelId(role);
            if(stopped || channelId === undefined) {
                return;
            }
            fallbackChannelIds[role] = channelId;
            tick();
        } catch (error) {
            logger.warn({ role, error, msg: 'Task board fallback channel lookup failed; channel-less tasks get no board' });
        }
    }

    for(const role of new Set(ledgers.map(store => store.get().role))) {
        void resolveFallback(role);
    }

    return {
        stop: (): void => {
            stopped = true;
            for(const unsubscribe of unsubscribes) {
                unsubscribe();
            }
            clearInterval(refreshTimer);
            manager.stop();
        },
    };
}
