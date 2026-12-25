/**
 * Bridges the long-lived conversation {@link Conductor} onto Discord's `MessageProcessor`
 * contract (P9, design section 3.1/6): every call builds one envelope from its batch (attachments
 * fetched, names resolved, the per-turn channel list, the author's own timezone for the stamp
 * and time header), submits it to the conductor with the coordinator's own `AbortSignal` (so the
 * existing debounce/withdraw/interrupt contract at message-coordinator.ts is preserved
 * unmodified), and maps the settled `TurnResult` back onto `ProcessResult`, with what the conductor
 * recorded of an interrupted turn's partial work. It wires NO turn synopsis handler: that lives in
 * the session core (`src/agent/session/turn-synopsis.ts`), attached once per session by
 * `src/app/sessions.ts`, so every turn kind gets one — not only a human Discord envelope.
 * The coordinator's own continuation-context handling
 * (message-coordinator.ts) turns that captured progress into a `ContinuationContext` on the NEXT
 * processor call; this module renders its `partialWork` into a `[RESUME NOTE]` block (via
 * `buildContinuationNote`) on the resubmitted envelope, so the interruption's progress still reaches
 * Claude even though the interrupting messages arrive as a fresh envelope.
 *
 * It writes no state-machine state at all: presence and activity-phase transitions are read
 * directly off the conductor's own ledger (composed by `presence-setup.ts`'s
 * `setupConductorPresence`), never written by this processor.
 *
 * @module integrations/discord/setup/conductor-processor
 */
import type { Logger } from '@hughescr/logger';
import { withAttachmentNotes } from '../attachments';
import type { MessageProcessor, ProcessResult } from '../message-coordinator';
import type { DiscordMessageContext } from '../types';
import { processAttachments, toPlatformImages } from './attachment-processing';
import type { ResolvedDiscordNames } from './discord-envelope-provider';
import {
    buildContinuationNote, buildDiscordEnvelope,
    type ContextBuilder, type ConversationSession, type StateTopSetDelta
} from '@/agent';

/**
 * The slice of `discord-envelope-provider.ts` this processor depends on, gathered into one
 * dependency object so `createConductorProcessor`'s own parameter list stays flat. Each member
 * is a closure already bound to a `ChannelRegistryManager`/`Client` pair (see that module's own
 * `resolveNames`/`channelListProvider` factories) — this processor never sees either directly.
 */
export interface DiscordEnvelopeDeps {
    resolveNames: (context: DiscordMessageContext) => Promise<ResolvedDiscordNames>
    channelList:  () => Promise<string[]>
}

/** Dependencies for {@link createConductorProcessor}. The time header is rendered in the author's timezone. */
export interface CreateConductorProcessorParams extends Pick<ConversationSession, 'conductor' | 'contextPolicy' | 'timeHeader'> {
    envelopeProvider: DiscordEnvelopeDeps
    /** Only the two members this processor needs: the author's stored timezone, and their `[About this user]` memory block text. */
    contextBuilder:   Pick<ContextBuilder, 'loadUserTimezone' | 'loadUserMemories'>
    /** Resolves a possibly-`undefined` stored timezone to a definite IANA zone — injected so tests do not depend on the server's real timezone or `src/utils/time.ts`'s `DateTime.local()` fallback. */
    resolveTimezone:  (userTimezone?: string) => string
    logger:           Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>
}

/** An empty `ProcessResult` for the (unreachable in production — the coordinator never calls a processor with an empty batch) empty-contexts guard. */
function emptyResult(): ProcessResult {
    return { response: null, wasInterrupted: false };
}

/** `delta` itself when at least one of its three lists is non-empty, else `undefined` — the `stateChanged` param's "nothing to show" collapse, matching `newEvents`'s own empty-array-to-undefined pattern. */
function stateChangedOrUndefined(delta: StateTopSetDelta): StateTopSetDelta | undefined {
    // Stryker disable next-line llm: array lengths are nonnegative integers, and A || (C && !A) is equivalent to A || C (covers 30068/30071/30085).
    return delta.added.length > 0 || delta.removed.length > 0 || delta.changed.length > 0 ? delta : undefined;
}

/**
 * Creates the conductor-backed `MessageProcessor` that `coordinator-setup.ts` installs.
 * @param params See {@link CreateConductorProcessorParams}.
 * @returns A `MessageProcessor` — see `message-coordinator.ts`.
 */
export function createConductorProcessor(params: CreateConductorProcessorParams): MessageProcessor {
    const { conductor, contextPolicy, timeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger } = params;

    return async (contexts, continuationContext, abortSignal): Promise<ProcessResult> => {
        const first = contexts[0];
        // Stryker disable next-line llm: DiscordMessageContext[] cannot contain null, so loose null and strict undefined checks accept the same reachable values (covers 30161).
        if(first === undefined) {
            logger.warn('createConductorProcessor: processor called with an empty context batch');
            return emptyResult();
        }

        // One message at a time, so that each note stands after the message that it belongs to.
        const attached = await Promise.all(contexts.map(context => processAttachments(context)));
        const texts = contexts.map(({ content }, index) => withAttachmentNotes(content, attached[index]!.contentAdditions));
        const platformImages = toPlatformImages(attached.flatMap(({ images }) => images));

        // Gap 1/4 (timezone): every envelope stamp and time header uses the AUTHOR's own zone —
        // resolveTimezone's fallback (server zone) only kicks in when nothing is stored for them.
        // Resolved BEFORE the Promise.all below (rather than alongside it, as loadUserTimezone
        // used to run) because Q12's calendarAgenda() needs the resolved zone as an argument, not
        // a promise of one.
        const storedTimezone = await contextBuilder.loadUserTimezone(first.userId);
        const timezone = resolveTimezone(storedTimezone);

        const [names, channelList, eventsRead, stateRead, calendarAgenda, memoryBlock] = await Promise.all([
            envelopeProvider.resolveNames(first),
            envelopeProvider.channelList(),
            contextPolicy.eventsDelta(),
            contextPolicy.stateTopSetDelta(),
            // Q12: an unexpected calendar error must not take the whole turn down with it. An ordinary
            // CalDAV failure does not reject: the agenda names what could not be read.
            contextPolicy.calendarAgenda(first.userId, timezone).catch((err: unknown) => {
                logger.warn({ err }, 'calendarAgenda failed; envelope sent without a calendar section this turn');
                return undefined;
            }),
            // R1: the memory block is loaded on every message (one query, as the one-shot path
            // always did) — the fingerprint decision below, not the query itself, gates injection.
            contextBuilder.loadUserMemories(first.userId),
        ]);

        // R1: fingerprint-based, not time-windowed — true when this exact block content has never
        // been shown to this user, or differs from what was last shown (see context-policy.ts).
        const shouldInjectMemory = contextPolicy.shouldInjectUserMemory(first.userId, memoryBlock);
        const userMemoryBlock = shouldInjectMemory ? memoryBlock : undefined;
        // An interrupted turn's captured partial work (message-coordinator.ts's own continuation-context
        // handling), rendered as a `[RESUME NOTE]` block so it still reaches Claude even though the
        // interrupting messages arrive as a fresh envelope rather than a continuation of the old one.
        const continuationNote = continuationContext ? buildContinuationNote(continuationContext.partialWork) : undefined;
        const now = new Date();
        const healthNote = contextPolicy.healthNote();

        // The coordinator merges the messages of one channel that wait together into one batch. The
        // turn carries all their texts, and the ids of the first message, which is the one answered.
        const envelope = buildDiscordEnvelope({
            messages:        [{ messageId: first.messageId, content: texts.join('\n\n') }],
            authorId:        first.userId,
            channelId:       first.channelId,
            ...names,
            now,
            timezone,
            timeHeader:      timeHeader(timezone),
            newEvents:       eventsRead.events.length > 0 ? eventsRead.events : undefined,
            stateChanged:    stateChangedOrUndefined(stateRead.delta),
            calendarAgenda:  calendarAgenda?.text,
            healthNote:      healthNote?.text,
            // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- intentional: an empty-string memory block must collapse to undefined too, not just null/undefined, so `??` would be wrong here
            userMemoryBlock: userMemoryBlock || undefined,
            channelList:     channelList.length > 0 ? channelList.join('\n') : undefined,
            images:          platformImages.length > 0 ? platformImages : undefined,
            continuationNote,
        });

        const result = await conductor.submit(envelope, {
            priority: 'urgent', requestingChannelId: first.channelId, signal: abortSignal,
        });

        logger.info({
            envelopeId: envelope.id, contextUsagePercent: result.contextUsagePercent, status: result.status,
        }, 'Conductor turn settled');

        // Gap 2 (post-compaction reset inputs): only mark when the envelope actually reached the
        // SDK — a withdrawn envelope's memory block/events delta/state-top-set delta were never
        // shown to Claude, so marking them seen would wrongly skip the real injection next time
        // (Q9: `markStateTopSetSeen` gated here exactly like `markEventsSeen`). Every mark takes the
        // read that this envelope was built from, not the present state (#270): what the perch
        // session, or Izzy, wrote during the turn is new to the next one. `markInjected` is
        // unconditional on a non-withdrawn submit (R1) — not further gated on `shouldInjectMemory`
        // — because the fingerprint recorded is always the block actually loaded this turn: when
        // `shouldInjectMemory` was false the block was unchanged, so re-recording the same
        // fingerprint is a no-op; when it was true, this is exactly the mark the next turn's
        // comparison needs.
        if(result.status !== 'withdrawn') {
            // All synchronous, in-memory marks: none can throw and take the completed reply down.
            contextPolicy.markEventsSeen(eventsRead.readAtMs);
            contextPolicy.markStateTopSetSeen(stateRead);
            contextPolicy.markInjected(first.userId, memoryBlock);
            contextPolicy.markCalendarSeen(first.userId, calendarAgenda);
            contextPolicy.markHealthSeen(healthNote);
        }

        // The note about an earlier run did not reach the SDK either, so the next run must carry it.
        const unsentWork = result.status === 'withdrawn' ? continuationContext?.partialWork : undefined;

        return {
            response:       result.response,
            sessionId:      result.sessionId,
            // The Discord MessageProcessor contract's boolean: the turn was cut short, whether it
            // reached the SDK (interrupted) or not (withdrawn).
            wasInterrupted: result.status === 'interrupted' || result.status === 'withdrawn',
            partialWork:    result.partialWork ?? unsentWork,
            envelopeId:     envelope.id,
        };
    };
}
