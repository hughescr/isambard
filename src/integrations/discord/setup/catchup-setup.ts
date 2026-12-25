import { logger } from '@hughescr/logger';
import type { Client, Message } from 'discord.js';
import type { DiscordCapability } from '../capability';
import type { ResponseRouter } from '../channel-registry';
import type { InboxManager } from '../inbox';
import type { IngressGate } from '../ingress-gate';
import { sendEnvelopeResponse } from '../response-sender';
import { createChannelId, createUserId, isDmScope, type ChannelId, type ChannelScope } from '../types';
import {
    type PerchConfig, type ConversationSession, type QueryEnvelope, type UndeliveredEnvelope,
    type BootRecoveryRuntime, type TurnResult,
    buildDiscordEnvelope, buildCatchupEnvelope
} from '@/agent';
import { InvariantViolationError } from '@/errors';
import type { ServiceHealthRegistry } from '@/services';
import { resolveTimezone, truncateToWordBoundary } from '@/utils';

/**
 * Local shape covering exactly what boot-time envelope composition ({@link runConductorInboxInit})
 * reads from a replayed message — deliberately narrower than the inbox module's own
 * `UnreadMessage` type, which its barrel (`../inbox/index.ts`) does not re-export.
 */
interface ReplayableMessage {
    id:          string
    channelId:   ChannelId
    channelName: string
    guildId:     ChannelScope
    author:      string
    /** The real Discord user ID, absent in historical inbox rows. */
    authorId?:   string
    content:     string
    timestamp:   string
}

/**
 * Rendered as the replay envelope's `continuationNote` block (see {@link BuildDiscordEnvelopeParams}):
 * a crash-recovery replay is indistinguishable from a live message otherwise, so a reply already
 * posted before the crash (missed only by the delivery-guard write) would be answered a second
 * time with no signal to Izzy that it may be a repeat (the plan's own synthesis-risk mitigation).
 */
const REPLAY_CAVEAT = '[REPLAY NOTE] These messages were received before a restart and may already have been answered — check before repeating work.';

/** What happens next to a channel whose boot-time replay did not complete (logged). */
const REPLAY_RETRY_NOTE = 'the next boot replays this channel again';

/**
 * Fallback lookback window for the merged boot envelope's events-since-mark seeding (R1) when the
 * journal carries no `turn_completed`/`turn_failed` entry to derive `lastKnownAt` from (a
 * genuinely fresh journal). Matches `sessionConfigSchema`'s own `bootEventsWindowMs` default
 * (24h) — duplicated here since {@link RunConductorInboxInitParams} takes it as a plain optional
 * number, not the config object itself.
 */
const DEFAULT_BOOT_EVENTS_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Max characters per reply preview in the merged boot envelope. Both the redelivered and
 * queued-again sections summarize replies rather than repeating the full text.
 */
const RECOVERED_REPLY_PREVIEW_LENGTH = 200;
const UNHANDLED_INBOX_INITIALIZATION_PREFIX = 'Unhandled error in inbox';

function logUnhandledInboxInitializationError(error: unknown): void {
    logger.error({
        error,
        msg: `${UNHANDLED_INBOX_INITIALIZATION_PREFIX} initialization`,
    });
}

/**
 * The Discord-facing dependencies {@link submitAndDeliverConductorEnvelope} and
 * {@link submitConductorCatchUp} need to submit an envelope to the conductor and deliver its
 * response — shared by {@link runConductorInboxInit} (boot-time replay/catch-up) and the catch-up
 * after a new connection (`setup/reconnect-catchup.ts`), so both paths submit and deliver through
 * the exact same code rather than two independently-maintained copies.
 */
export interface SubmitConductorEnvelopeDeps extends Pick<ConversationSession, 'conductor'> {
    responseRouter:    ResponseRouter
    /** Forwarded verbatim to {@link sendEnvelopeResponse}, so a Discord outage queues the response in the outbox. */
    discordCapability: DiscordCapability
}

/**
 * Submits `envelope` and delivers its response, if there is one, through `conductor.deliver`, so that
 * no response is posted twice for one envelope id. A delivery failure (no well-known channel, or a
 * send that neither sent nor queued) is logged and swallowed; only a rejected `submit` rejects.
 * @returns How the turn ended. A turn that ran out of retries, was interrupted or was withdrawn
 * resolves too, so a caller that records the work as done must check for `status: 'completed'`.
 */
export async function submitAndDeliverConductorEnvelope(envelope: QueryEnvelope, deps: SubmitConductorEnvelopeDeps): Promise<TurnResult> {
    const { conductor, responseRouter, discordCapability } = deps;

    const result = await conductor.submit(envelope, { priority: 'normal' });
    if(!result.response) {
        return result;
    }
    try {
        await conductor.deliver(envelope.id, () => sendEnvelopeResponse({
            envelopeId: envelope.id,
            kind:       envelope.kind,
            channelId:  envelope.channelId,
            text:       result.response,
            responseRouter,
            discordCapability,
        }));
    } catch (err) {
        logger.warn({ err, envelopeId: envelope.id, msg: 'Conductor envelope delivery failed' });
    }
    return result;
}

/** Parameters for {@link submitConductorCatchUp}. `timeHeader` gets no timezone: a catch-up has no single user whose zone to render. */
export interface SubmitConductorCatchUpParams extends SubmitConductorEnvelopeDeps, Pick<ConversationSession, 'timeHeader'> {
    inboxManager: InboxManager
}

/**
 * Builds and submits the catch-up envelope after a new connection to Discord (see
 * `setup/reconnect-catchup.ts`). At boot, {@link runConductorInboxInit} submits its own, merged one.
 * @param params See {@link SubmitConductorCatchUpParams}.
 */
export async function submitConductorCatchUp(params: SubmitConductorCatchUpParams): Promise<void> {
    const { inboxManager, timeHeader, ...envelopeDeps } = params;
    const overview = inboxManager.getUnreadOverview();
    // What the overview counts: a message that becomes unread during the turn is not reported by it.
    const told = inboxManager.listUnread();
    const timezone = resolveTimezone();
    const envelope = buildCatchupEnvelope({
        unreadCount:  overview.totalUnread,
        channelCount: overview.channels.length,
        now:          new Date(),
        timezone,
        timeHeader:   timeHeader(),
    });
    // With no lost tasks passed, only unread mail makes a catch-up wake; the one caller
    // (`setup/reconnect-catchup.ts`) checks `hasUnreported` first. Before the envelope
    // contracts (#60) the conductor's own submit() threw here instead.
    if(envelope.mode === 'append') {
        throw new InvariantViolationError('submitConductorCatchUp', 'called with no unread mail — a catch-up with nothing unread opens no turn, so there is nothing to submit');
    }
    const { status } = await submitAndDeliverConductorEnvelope(envelope, envelopeDeps);
    if(status === 'completed') {
        await inboxManager.recordUnreadReported(told);
    }
}

/** Parameters for {@link runConductorInboxInit}: the opened conversation session, and what the bot adds. */
export interface RunConductorInboxInitParams extends SubmitConductorCatchUpParams, Pick<ConversationSession, 'contextPolicy'> {
    readyClient:         Client
    perchConfig:         PerchConfig | undefined
    ingressGate:         IngressGate<Message>
    /**
     * The session supervisor's half of boot recovery (`src/app/runtime.ts`): the journal read and
     * recovery computation ({@link BootRecoveryRuntime.loadRecovery}) and the boot sequence itself
     * ({@link BootRecoveryRuntime.runBoot}). This adapter decides when each runs.
     */
    recoveryRuntime:     BootRecoveryRuntime
    /**
     * Fallback lookback window for seeding the events mark when the journal carries no
     * `turn_completed`/`turn_failed` entry to derive `lastKnownAt` from. Defaults to
     * {@link DEFAULT_BOOT_EVENTS_WINDOW_MS} (24h, matching `sessionConfigSchema`'s own
     * `bootEventsWindowMs` default).
     */
    bootEventsWindowMs?: number
}

/**
 * The Discord side of the recovery at a start, run once after the conversation session has opened. It
 * loads the unread mail, delivers the replies that a crash left undelivered, replays the messages
 * that were received but not handled, opens the ingress gate, and then tells Izzy about the unread
 * mail, the lost tasks, the recent events and those replies in ONE merged envelope.
 *
 * - The gate opens in every case, also with nothing to recover and after a failure, or the live
 *   messages in its buffer would never be answered.
 * - The lost tasks are those that `Conductor.open()` found. The replies to deliver come from a fresh
 *   read of the journal, because a reply can finish between that open and this function.
 * - In perch's `triggerOnStartup` test mode there is no merged envelope. The recovery still runs, so
 *   that nothing from a crash is dropped silently.
 */
export async function runConductorInboxInit(params: RunConductorInboxInitParams): Promise<void> {
    const {
        inboxManager, readyClient, perchConfig, ingressGate,
        conductor, contextPolicy, timeHeader, recoveryRuntime, responseRouter, discordCapability,
        bootEventsWindowMs,
    } = params;

    const envelopeDeps: SubmitConductorEnvelopeDeps = { conductor, responseRouter, discordCapability };

    // Report only committed outcomes, separating replies posted to Discord from those in the outbox.
    const redeliveredTexts: string[] = [];
    const queuedTexts: string[] = [];

    async function deliverUndelivered(item: UndeliveredEnvelope): Promise<void> {
        try {
            const deliverResult = await conductor.deliver(item.envelopeId, async () => {
                const target = responseRouter.resolveDeliveryTarget({ kind: item.envelopeKind, channelId: item.channelId === undefined ? undefined : createChannelId(item.channelId) });
                let channelId: ChannelId | undefined;
                switch(target.kind) {
                    case 'origin': {
                        channelId = target.channelId;
                        break;
                    }
                    case 'well-known': {
                        // Sender resolves this mapping and converts a missing channel into skipped.
                        channelId = undefined;
                        break;
                    }
                    case 'fallback': {
                        const fallback = await responseRouter.routeToFallback(item.responseText);
                        channelId = fallback.targetChannelId;
                        break;
                    }
                }
                return sendEnvelopeResponse({
                    envelopeId: item.envelopeId,
                    kind:       item.envelopeKind,
                    channelId,
                    text:       item.responseText,
                    responseRouter,
                    discordCapability,
                });
            });
            if(deliverResult.outcome === 'committed') {
                const previews = deliverResult.disposition === 'sent' ? redeliveredTexts : queuedTexts;
                previews.push(truncateToWordBoundary(item.responseText, RECOVERED_REPLY_PREVIEW_LENGTH));
            }
        } catch (err) {
            logger.warn({ err, envelopeId: item.envelopeId, msg: 'Boot-time undelivered redelivery failed' });
        }
    }

    const timezone = resolveTimezone();

    /**
     * Submits one channel's replay envelope and, only when its turn completed, advances that
     * channel's HANDLED watermark to its newest replayed message. A completed turn with no reply
     * counts: Izzy saw the messages and chose not to answer. A failed, interrupted or withdrawn
     * turn, or a rejected submission, must NOT advance the watermark, or a later boot could never
     * replay the unanswered messages.
     *
     * Adds the message ids of a completed turn to `completedIds` and takes them out of the unread
     * mail before it records the watermark: even if that write fails, Izzy has seen them.
     */
    async function submitReplayChannel(channelId: ChannelId, channelMessages: readonly ReplayableMessage[], completedIds: Set<string>): Promise<void> {
        const newest = channelMessages[channelMessages.length - 1]!;
        const envelope = buildDiscordEnvelope({
            messages: channelMessages.map(message => ({
                messageId: message.id,
                content:   `${message.author}: ${message.content}`,
            })),
            authorId:         newest.authorId === undefined ? undefined : createUserId(newest.authorId),
            authorName:       newest.author,
            channelId,
            channelName:      newest.channelName,
            isDM:             isDmScope(newest.guildId),
            now:              new Date(),
            timezone,
            timeHeader:       timeHeader(),
            continuationNote: REPLAY_CAVEAT,
        });
        const result = await submitAndDeliverConductorEnvelope(envelope, envelopeDeps);
        if(result.status !== 'completed') {
            logger.warn({
                channelId,
                status: result.status,
                err:    result.status === 'failed' ? result.error : undefined,
                msg:    `Boot-time replay turn did not complete — ${REPLAY_RETRY_NOTE}`,
            });
            return;
        }
        for(const message of channelMessages) {
            completedIds.add(message.id);
        }
        inboxManager.markReplayed(channelId, completedIds);
        // Stryker disable next-line llm: submitReplay groups messages by message.channelId, so newest.channelId always equals channelId here and the swap is unobservable.
        await inboxManager.recordReplayed(channelId, newest.id, newest.timestamp);
    }

    /** Submits one replay turn per channel and returns the ids of the messages whose turn completed. */
    async function submitReplay(messages: readonly ReplayableMessage[]): Promise<ReadonlySet<string>> {
        const completedIds = new Set<string>();
        const byChannel = new Map<ChannelId, ReplayableMessage[]>();
        for(const message of messages) {
            // Stryker disable next-line llm: get returns a truthy array or undefined, and message.channelId is already a string, so || and + '' are equivalent mutations.
            const existing = byChannel.get(message.channelId) ?? [];
            // Stryker disable next-line llm: spreading a fresh single-element array appends exactly the same one value.
            existing.push(message);
            // Stryker disable next-line llm: only array contents are observed, so storing a value-equal shallow copy cannot change behavior.
            byChannel.set(message.channelId, existing);
        }

        for(const [channelId, channelMessages] of byChannel) {
            try {
                // eslint-disable-next-line no-await-in-loop -- submit each channel envelope and watermark in source order
                await submitReplayChannel(channelId, channelMessages, completedIds);
            } catch (err) {
                logger.warn({ err, channelId, msg: `Boot-time replay failed — ${REPLAY_RETRY_NOTE}` });
            }
        }
        return completedIds;
    }

    /**
     * Submits the merged envelope, or nothing at all when there is nothing to report. Unread mail or a
     * lost task opens a turn; anything else, such as a channel that could not be searched, is
     * appended without one.
     *
     * The events mark moves to the time of the read, also when there was nothing to report. It stays
     * after a rejected submission, a withdrawn turn or a refused append, because Izzy never saw those
     * events. A turn that failed or was interrupted counts as having shown them, so the mark moves.
     * The unread mail counts as reported unless the turn that had to report it did not complete: the
     * next boot then looks for the same mail again.
     */
    async function submitMergedBootEnvelope(lostTasks: string[]): Promise<void> {
        const eventsRead = await contextPolicy.eventsDelta();
        let isMailReported = true;
        let areEventsSurfaced = true;

        const overview = inboxManager.getUnreadOverview();
        // What the overview counts: a message that becomes unread during the turn is not reported by it.
        const told = inboxManager.listUnread();
        const unsearched = inboxManager.listUnsearched();
        // Stryker disable next-line llm: InboxManager.getUnreadOverview sums filter(...).length values from zero, so totalUnread is never negative and `<= 0` is unreachable.
        const hasNothingToReport = overview.totalUnread === 0
          && unsearched.length === 0
          && lostTasks.length === 0
          && eventsRead.events.length === 0
          && redeliveredTexts.length === 0
          && queuedTexts.length === 0;

        if(!hasNothingToReport) {
            const envelope = buildCatchupEnvelope({
                unreadCount:  overview.totalUnread,
                channelCount: overview.channels.length,
                now:          new Date(),
                timezone,
                timeHeader:   timeHeader(),
                unsearched,
                eventsDelta:  eventsRead.events,
                lostTasks,
                redelivered:  redeliveredTexts,
                queued:       queuedTexts,
            });

            if(envelope.mode === 'query') {
                const { status } = await submitAndDeliverConductorEnvelope(envelope, envelopeDeps);
                isMailReported = status === 'completed';
                areEventsSurfaced = status !== 'withdrawn';
            } else {
                // Without a turn there is no unread mail to report, so a refusal concerns only the events.
                areEventsSurfaced = conductor.appendWithoutTurn(envelope);
            }
        }

        if(areEventsSurfaced) {
            contextPolicy.markEventsSeen(eventsRead.readAtMs);
        }
        if(isMailReported) {
            await inboxManager.recordUnreadReported(told);
        }
    }

    /**
     * Sets the events mark to `knownAt`, or to the start of the fallback window. Call it BEFORE the
     * ingress gate opens: from then on a live turn can read and move the mark, and setting it back
     * later would race with that turn.
     */
    function seedEventsMark(knownAt: Date | undefined): void {
        const seedMs = knownAt?.getTime() ?? (Date.now() - (bootEventsWindowMs ?? DEFAULT_BOOT_EVENTS_WINDOW_MS));
        contextPolicy.markEventsSeenAt(seedMs);
    }

    const skipCatchUp = Boolean(perchConfig?.testMode?.triggerOnStartup);

    // Tracks whether the runtime's boot sequence was actually reached — once it is, ITS OWN
    // `finally` guarantees the gate opens exactly once, so the backstop below must not double-open
    // it.
    let bootSequenceStarted = false;
    try {
        inboxManager.setBotUserId(readyClient.user!.id);
        try {
            await inboxManager.loadUnread();
        } catch (err) {
            // The recovery below needs no list of the channels.
            logger.error({ err, msg: 'Cannot search for missed messages at the start: the next search has to find them' });
        }

        const { recovery, lostTasks, knownAt } = await recoveryRuntime.loadRecovery();

        // The mark belongs to the merged envelope, so it is left alone when there is none.
        if(!skipCatchUp) {
            seedEventsMark(knownAt);
        }

        bootSequenceStarted = true;
        try {
            await recoveryRuntime.runBoot<ReplayableMessage>({
                recovery,
                deliver:         deliverUndelivered,
                replayUnhandled: () => inboxManager.replayUnhandled(),
                submitReplay,
                ingressGate,
            });
        } catch (err) {
            // The report below does not depend on the replay.
            logger.error({ err, msg: 'Cannot replay unanswered messages at the start: the next start has to find them' });
        }

        if(!skipCatchUp) {
            try {
                await submitMergedBootEnvelope(lostTasks);
            } catch (err) {
                logger.warn({ err, msg: 'Boot-time catch-up envelope submission failed' });
            }
        }
    } finally {
        // Backstop for a failure BEFORE the boot sequence is ever reached (e.g. the recovery load
        // itself rejects) — without this, such a failure would leave the gate
        // stuck in `buffering` forever, since the boot sequence's own `finally` never gets a
        // chance to run.
        if(!bootSequenceStarted) {
            ingressGate.open(new Set());
        }
    }
}

/** Parameters for {@link setupInboxAndCatchUp}. */
interface SetupInboxParams extends RunConductorInboxInitParams {
    /** Optional health registry — when provided, catch-up defers until Discord is online. */
    healthRegistry?: ServiceHealthRegistry
}

/**
 * Runs {@link runConductorInboxInit} once Discord is online, and logs its failure.
 *
 * @param params See {@link SetupInboxParams}.
 * @returns A promise settling once inbox initialization finishes — including the deferred
 * discord-online path, when Discord was not yet available at call time.
 */
export function setupInboxAndCatchUp({ healthRegistry, ...initParams }: SetupInboxParams): Promise<void> {
    async function runInboxInit(): Promise<void> {
        try {
            logger.info({ msg: 'Starting inbox initialization...' });

            await runConductorInboxInit(initParams);
        } catch (error) {
            logger.warn({
                error,
                msg: 'Failed to load inbox on startup',
            });
        }
    }

    // If Discord is not yet available, defer inbox init until it comes online (one-shot subscriber).
    // P10: the returned promise settles only once that deferred run actually happens, not when
    // the subscription is merely registered — a caller awaiting `setupInboxAndCatchUp` needs to
    // know inbox init genuinely finished, however long Discord takes to come online.
    if(healthRegistry && !healthRegistry.isAvailable('discord')) {
        logger.info({ msg: 'Discord not yet available — deferring inbox initialization until Discord is online' });
        return new Promise<void>((resolve) => {
            const unsubscribe = healthRegistry.subscribe((change) => {
                if(change.service === 'discord' && change.newState === 'online') {
                    unsubscribe();
                    void runInboxInit()
                        .catch(logUnhandledInboxInitializationError)
                        .finally(() => resolve());
                }
            });
        });
    }

    return runInboxInit().catch((error) => {
        logger.error({
            error,
            msg: 'Unhandled error in inbox initialization',
        });
    });
}
