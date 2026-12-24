/**
 * Presence Manager
 *
 * Coordinates Discord presence updates and idle status refresh loops.
 * Throttling for conductor-mode ledger composition is handled upstream by
 * `presence-setup.ts`'s `setupConductorPresence`; this manager adds only one
 * filter of its own — an identical-activity dedupe (see `lastAppliedActivity`).
 *
 * Update behavior:
 * - Active phases (thinking, responding, using_tool) are applied immediately, but an activity
 *   identical (name AND type) to the last one Discord accepted is dropped rather than re-sent
 * - Idle transitions are applied immediately - they mark end of work
 * - A new idle phrase (a model call) is written only when an idle period starts and on each
 *   refresh interval; any other idle view just redraws the current phrase under the new prefix
 * - Idle refresh loop runs independently on its own schedule, and is EXEMPT from the dedupe:
 *   it doubles as a presence keep-alive, since Discord clears a bot's activity on a fresh
 *   IDENTIFY (not RESUME) and nothing else re-applies presence after a reconnect. The idle
 *   line is usually identical tick to tick, so deduping it would silence the keep-alive
 *   entirely and leave the bot showing no status until the next active phase.
 */

import type { Client as DiscordClient, ActivitiesOptions } from 'discord.js';
import { renderPresenceText, type PresenceView } from './presence-view.js';
import type { ActiveStatusGenerator } from './status-generator-active.js';
import type { IdlePhrase, IdleStatusGenerator } from './status-generator-idle.js';
import type { PresenceConfig } from './types.js';
import { withDiscordRetry } from '@/integrations/discord/retry';

/**
 * Dependencies for creating a presence manager.
 */
export interface PresenceManagerDeps {
    /** Discord client for setting presence */
    discordClient:         DiscordClient
    /** Generator for active status text */
    activeStatusGenerator: ActiveStatusGenerator
    /** Generator for idle status text */
    idleStatusGenerator:   IdleStatusGenerator
    /** Configuration for timing and rate limiting */
    config:                PresenceConfig
    /**
     * Remembers the idle phrase just accepted, for the generator's `getPreviousStatus`. Called here
     * and not by the generator, because only the manager knows that an answer came too late: a
     * late one must not replace the line that a failed generation falls back to.
     */
    setPreviousStatus?:    (text: string) => void
    /**
     * Q3/B4: optional recompose hook consulted every time the idle line is drawn, not only when a
     * fresh view arrives via `applyView`. Part of the composed prefix (e.g. the `⏸ perch` pause
     * marker) can change from wall-clock time alone: the daily cost ceiling clears at local
     * midnight, and a quota-window pause clears when its window rolls over, neither with a ledger
     * event. When omitted, the prefix and compacting marker of the last idle view passed to
     * `applyView` are drawn.
     */
    recomposeIdlePrefix?:  () => { prefix: string, compacting: boolean }
    /** Logger instance */
    logger: {
        debug: (message: unknown, ...args: unknown[]) => void
        info:  (message: unknown, ...args: unknown[]) => void
        error: (message: unknown, ...args: unknown[]) => void
    }
}

/** One unbroken stretch of idle views, from the first one until {@link PresenceManager.endIdlePeriod}. */
interface IdlePeriod {
    /** The refresh loop: writes a new phrase on every tick. */
    readonly timer: NodeJS.Timeout
    /** The last idle view passed to `applyView`. */
    view:           PresenceView
    /** The phrase on screen, kept apart from the prefix; `null` until the first one is written. */
    phrase:         IdlePhrase | null
}

/**
 * Presence manager coordinating Discord presence updates.
 *
 * The manager coordinates all presence updates with:
 * - Immediate updates for all phases (conductor-mode throttling handled upstream by presence-setup.ts)
 * - Automatic idle status refresh on an interval
 * - Views composed from the session ledgers as its only input: an idle view starts the idle loop
 *   (or redraws the idle line), a non-idle view stops it and applies the rendered active text
 * - Graceful error handling
 *
 * @example
 * ```typescript
 * const manager = new PresenceManager({
 *   discordClient: myClient,
 *   activeStatusGenerator: myActiveGen,
 *   idleStatusGenerator: myIdleGen,
 *   config: { updateThrottleMs: 10000, ... },
 *   logger: myLogger
 * });
 *
 * manager.start();
 * await manager.applyView(composePresence([conversationLedger, perchLedger]));
 * // A live turn: applies renderPresenceText(view, digest) immediately (throttling handled upstream)
 *
 * await manager.applyView(composePresence([conversationLedger, perchLedger]));
 * // Neither session live: an idle view, which starts the idle refresh loop
 *
 * manager.stop();
 * // Cleans up all timers
 * ```
 */
export class PresenceManager {
    /** The current idle period, or `null` while not idle. Its identity marks an answer as current or late. */
    private idlePeriod:          IdlePeriod | null = null;
    /**
     * The last activity Discord actually accepted (name + type), used to drop an update that
     * would change nothing — the composition upstream can legitimately produce the same text
     * twice (a digest bypass followed by the next ledger tick), and re-sending it spends a
     * Discord API call to repaint the identical status. Deliberately NOT set when the apply
     * failed, nor when there was no `client.user` to call `setActivity` on, so a retry of the
     * same activity still goes out.
     */
    private lastAppliedActivity: { name: string, type: ActivitiesOptions['type'] } | null = null;

    constructor(private readonly deps: PresenceManagerDeps) {}

    /**
     * Update Discord presence, unless the activity is identical (name AND type) to the last one
     * Discord accepted. The idle refresh loop deliberately does NOT come through here — see
     * {@link forcePresenceUpdate}.
     */
    private async applyPresenceUpdate(activity: ActivitiesOptions): Promise<void> {
        if(this.lastAppliedActivity?.name === activity.name && this.lastAppliedActivity.type === activity.type) {
            this.deps.logger.debug({ activity }, 'Presence unchanged, skipping update');
            return;
        }

        await this.forcePresenceUpdate(activity);
    }

    /**
     * Actually update Discord presence, with no dedupe: used by the idle refresh loop, whose
     * periodic re-push is also the presence keep-alive after a gateway IDENTIFY clears the bot's
     * activity. The idle line is usually word-for-word the same tick to tick, so it would be
     * deduped away — leaving Discord showing nothing at all — if it went through
     * {@link applyPresenceUpdate}. Still records `lastAppliedActivity`, so a following non-idle
     * apply of the same text is deduped normally.
     */
    private async forcePresenceUpdate(activity: ActivitiesOptions): Promise<void> {
        try {
            // A destroyed/disconnected client can retain user but has no usable shard. Do not
            // send or remember an apply unless ready: discord.js setActivity starts an unawaited
            // gateway send whose rejection cannot be caught here. A not-yet-ready client's
            // first real apply must also not be deduped away.
            // Use low retry count for presence updates (not critical)
            const sent = await withDiscordRetry(
                () => {
                    const user = this.deps.discordClient.user;
                    if(!user || !this.deps.discordClient.isReady()) {
                        return Promise.resolve(false);
                    }
                    user.setActivity(activity);
                    return Promise.resolve(true);
                },
                { policy: { maxAttempts: 2 } }
            );
            // Only an apply that actually reached Discord is remembered — see lastAppliedActivity.
            if(sent) {
                this.lastAppliedActivity = { name: activity.name, type: activity.type };
                this.deps.logger.info({ activity }, 'Updated Discord presence');
            }
        } catch (error) {
            this.deps.logger.error({ error, activity }, 'Failed to update Discord presence');
        }
    }

    /**
     * Asks the model for a new idle phrase and draws it.
     *
     * The interval callback may already be queued when `period` ends, so check that before
     * spending a model call, and again when the answer arrives: the session can go busy while
     * Haiku is writing, and drawing then would paint "💤" over an active status.
     */
    private async refreshIdlePhrase(period: IdlePeriod): Promise<void> {
        if(this.idlePeriod !== period) {
            return;
        }

        const phrase = await this.deps.idleStatusGenerator.generate();

        if(this.idlePeriod !== period) {
            this.deps.logger.debug('Ignoring idle phrase, its idle period has ended');
            return;
        }

        period.phrase = phrase;
        if(phrase.text !== undefined) {
            this.deps.setPreviousStatus?.(phrase.text);
        }
        // Forced, not deduped: this periodic re-push is the presence keep-alive (see
        // forcePresenceUpdate) and the idle line is usually identical tick to tick.
        await this.forcePresenceUpdate(this.composeIdleActivity(phrase, period.view));
    }

    /** `phrase` under the current prefix (see {@link PresenceManagerDeps.recomposeIdlePrefix}). */
    private composeIdleActivity(phrase: IdlePhrase, view: PresenceView): ActivitiesOptions {
        return { name: renderPresenceText({ ...view, ...this.deps.recomposeIdlePrefix?.() }, phrase.text), type: phrase.type };
    }

    /**
     * Applies a composed {@link PresenceView} (P11 conductor-mode presence): the first idle view
     * starts an idle period, which writes a phrase at once and on every interval. A later idle
     * view of the same period only redraws that phrase: an idle-to-idle prefix change (a
     * background task starting/finishing while otherwise idle) must reach Discord right away, not
     * lag by up to `idleRefreshIntervalMs`, but needs no model call, and an unchanged line is not
     * sent again. The loop itself is never restarted, so the periodic cadence is
     * unaffected. Non-idle views stop the idle refresh loop and apply
     * `renderPresenceText(view, digest)`, where `digest` is the winning turn's synopsis
     * (`view.synopsis`) or, when it has none yet, `activeStatusGenerator.generate(view.phase).name`
     * — a static label. The activity type always comes from the active generator.
     */
    async applyView(view: PresenceView): Promise<void> {
        if(view.phase.type === 'idle') {
            await (this.idlePeriod ? this.redrawIdle(this.idlePeriod, view) : this.startIdleRefresh(view));
            return;
        }

        this.endIdlePeriod();
        const generated = this.deps.activeStatusGenerator.generate(view.phase);
        const text = renderPresenceText(view, view.synopsis ?? generated.name);
        await this.applyPresenceUpdate({ name: text, type: generated.type });
    }

    /** Draws the phrase of `period` for a later idle view, without a model call and only if the line changed. */
    private async redrawIdle(period: IdlePeriod, view: PresenceView): Promise<void> {
        period.view = view;
        // Nothing to redraw until the first phrase is written; it then lands under this view's prefix.
        if(period.phrase !== null) {
            await this.applyPresenceUpdate(this.composeIdleActivity(period.phrase, view));
        }
    }

    /**
     * Start an idle period and its periodic refresh.
     * Returns a promise that resolves after the first refresh completes.
     */
    private async startIdleRefresh(view: PresenceView): Promise<void> {
        // The period is registered SYNCHRONOUSLY, before the first (awaited) generation:
        // registering it only after that await let a second caller arriving mid-generation (the
        // second session going idle at boot) see no period and start a second loop — two Haiku
        // idle refreshes every interval for the life of the process.
        const period: IdlePeriod = {
            timer: setInterval(() => {
                void this.refreshIdlePhrase(period);
            }, this.deps.config.idleRefreshIntervalMs),
            view,
            phrase: null,
        };
        this.idlePeriod = period;
        this.deps.logger.debug({ intervalMs: this.deps.config.idleRefreshIntervalMs }, 'Started idle status refresh');

        // Generate immediately and wait for it
        await this.refreshIdlePhrase(period);
    }

    /**
     * Ends the idle period, if there is one: stops its periodic refresh and makes any answer still
     * on its way late. {@link applyView} does this for a non-idle view; the caller must do it for
     * a turn whose view it holds back, or the idle line could be drawn over that turn.
     */
    endIdlePeriod(): void {
        if(this.idlePeriod) {
            clearInterval(this.idlePeriod.timer);
            this.idlePeriod = null;
            this.deps.logger.debug('Stopped idle status refresh');
        }
    }

    /**
     * Start the presence manager. Logs only: the idle refresh loop starts on the first idle
     * {@link applyView}, not here.
     */
    start(): void {
        this.deps.logger.info('Starting presence manager');
    }

    /**
     * Stop the presence manager (clears all timers).
     */
    stop(): void {
        this.deps.logger.info('Stopping presence manager');
        this.endIdlePeriod();
    }
}
