import { logger } from '@hughescr/logger';
import type { Client, Message, TextChannel } from 'discord.js';
import { type ArrivalOrder, createArrivalOrder } from './arrival-order';
import type { AttachmentMetadata } from './attachments/types';
import type { DiscordCapability } from './capability';
import type { ChannelRegistryManager, DMTracker, ResponseRouter } from './channel-registry';
import { inferImageContentType } from './content-type';
import type { InboxManager } from './inbox';
import type { IngressGate } from './ingress-gate';
import { mentionsUser } from './mentions';
import type { MessageCoordinator } from './message-coordinator';
import { isUnknownMessageError } from './outbox-replay';
import { sendEnvelopeResponse } from './response-sender';
import { withDiscordRetry } from './retry';
import { type DiscordMessageContext, type UserId, type ChannelId, type ExchangeSpeaker, createChannelId, createUserId, isDmScope, scopeOf  } from './types';
import { buildDiscordEnvelope, formatTimeHeader, type QuestionRegistry, type AnswerClassifier, type Conductor, type ContextBuilder, type DiscordQueryEnvelope, type TimeHeaderProvider, type TurnResult } from '@/agent';
import { raceDeadline } from '@/services';
import { resolveTimezone, singlePostNonce } from '@/utils';

/** Type guard: check if a channel supports typing indicators (has sendTyping). */
function isTypingChannel(channel: unknown): channel is { sendTyping(): Promise<void> } {
    return typeof channel === 'object' && channel !== null && 'sendTyping' in channel;
}

function channelDisplayName(message: Message): string {
    return 'name' in message.channel && typeof message.channel.name === 'string' && message.channel.name.trim() !== ''
        ? message.channel.name
        : message.channel.id;
}

/**
 * Helper function to extract attachment metadata from a Discord message.
 * Converts Discord.js Attachment objects to AttachmentMetadata.
 *
 * @param message Discord message with attachments
 * @returns Array of attachment metadata
 */
export function extractAttachmentMetadata(message: Message): AttachmentMetadata[] {
    if(message.attachments.size === 0) {
        return [];
    }

    return [...message.attachments.values()].map(attachment => ({
        // Stryker disable next-line llm: attachment.url is a non-nullable string; `x || ''` is an identity for every string value (the only falsy string is '' itself).
        url:         attachment.url,
        filename:    attachment.name,
        contentType: inferImageContentType(attachment.name, attachment.contentType),
        // Stryker disable next-line llm: discord.js Attachment.size is a non-nullable number, so `size || 0` is an identity for every real payload value (0 stays 0).
        size:        attachment.size,
        width:       attachment.width ?? undefined,
        height:      attachment.height ?? undefined,
    }));
}

/**
 * Creates a handler for the Discord 'clientReady' event.
 *
 * The handler logs when the bot successfully connects to Discord.
 *
 * @returns Event handler function for the 'clientReady' event
 *
 * @example
 * ```typescript
 * const client = new Client({ intents: [...] });
 * client.on('clientReady', createReadyHandler());
 * ```
 */
function readyHandler(client: Client): void {
    if(client.user) {
        logger.info(`Discord bot ready: Logged in as ${client.user.tag}`);
    } else {
        logger.info('Discord bot ready: Logged in (user not available)');
    }
}

export function createReadyHandler(): (client: Client) => void {
    return readyHandler;
}

/**
 * Creates a handler for the Discord 'error' event.
 *
 * The handler logs Discord client errors for debugging and monitoring.
 *
 * @returns Event handler function for the 'error' event
 *
 * @example
 * ```typescript
 * const client = new Client({ intents: [...] });
 * client.on('error', createErrorHandler());
 * ```
 */
function errorHandler(error: Error): void {
    logger.error({ error, msg: `Discord client error: ${error.message}` });
}

export function createErrorHandler(): (error: Error) => void {
    return errorHandler;
}

/**
 * Options for configuring the message handler.
 */
interface MessageHandlerOptions {
    /**
     * The bot's user ID (used to detect @mentions and ignore own messages).
     */
    botUserId: UserId

    /**
     * Channel registry for dynamic channel management.
     * Used to determine if messages should be processed.
     */
    channelRegistry: ChannelRegistryManager

    /**
     * Optional callback to track recent message content for context-aware idle status.
     */
    addRecentMessage?: (content: string, author: ExchangeSpeaker) => void

    /**
     * Message coordinator for multi-message handling with interruption support.
     * Handles batching and processing messages through the coordinator.
     * Read for each message that the gate lets pass, because it can exist later than the handler.
     */
    coordinator: MessageCoordinator

    /**
     * Optional question registry for answer correlation.
     */
    questionRegistry?: QuestionRegistry

    /**
     * Optional answer classifier for message classification.
     */
    answerClassifier?: AnswerClassifier

    /**
     * Optional inbox manager for tracking channel activity and unread messages.
     */
    inboxManager?: InboxManager

    /**
     * Optional DM tracker for tracking DM channels.
     */
    dmTracker?: DMTracker

    /**
     * The ingress gate: the checkpoint is written first (receipt-time lastSeen, unconditionally),
     * then the inbox bookkeeping (channel-metadata refresh) and `addRecentMessage` also run
     * unconditionally — regardless of what the gate decides — before the gate decides whether the
     * message dispatches now ('pass') or is buffered/dropped by the boot sequence's gate. A
     * message arriving during boot's replay is routed to the coordinator (or the perch conductor)
     * exactly once via the gate's `onDrain`, not by this handler — but its checkpoint/inbox
     * bookkeeping already happened here at receipt time even when the boot sequence's replay
     * later excludes it from `onDrain` entirely (see `dispatchAdmittedMessage`'s own doc for why
     * those two are NOT gated on admission).
     */
    ingressGate: IngressGate<Message>

    /**
     * Optional perch-channel routing (conductor mode). When supplied, an ADMITTED message
     * (see {@link dispatchAdmittedMessage}'s own doc for why this is gated by `ingressGate` first)
     * in the well-known `perch-time` channel is submitted to the perch conductor instead of the
     * (conversation) coordinator. Omitted whenever no perch conductor exists. Read for each
     * message, like `coordinator`.
     */
    perch?: PerchRoutingDeps
}

/**
 * The perch conductor's own delivery surface (P12): `submit` to run the perch-channel turn,
 * `deliver` for the same idempotent, journal-backed delivery the conversation coordinator uses
 * (`setup/coordinator-setup.ts`) — never a raw `sendEnvelopeResponse` call, so a crash between
 * `submit` resolving and the response landing is recovered exactly like any other conductor
 * delivery (see `createPerchConductor`'s own boot-bundle recovery, `src/app/sessions.ts`).
 */
export interface PerchRoutingDeps {
    conductor:         Pick<Conductor, 'submit' | 'deliver'>
    responseRouter:    ResponseRouter
    discordCapability: DiscordCapability
    /**
     * Resolves the author's stored timezone for the envelope stamp — the same `discord`-kind
     * envelope convention `conductor-processor.ts` uses for the conversation path. Omitted (or a
     * lookup that resolves `undefined`) falls back to `resolveTimezone()`'s own server-zone
     * default, exactly as before this field existed.
     */
    contextBuilder?:   Pick<ContextBuilder, 'loadUserTimezone'>
    /**
     * Session-peers block 4: renders the perch-channel envelope's time header, called with the
     * author's resolved timezone. The composition root supplies the perch role's provider (which
     * appends the ambient other-session/quota lines); omitted, this falls back to the bare
     * `formatTimeHeader`, exactly as before that block.
     */
    timeHeader?:       TimeHeaderProvider
}

/**
 * Creates a handler for the Discord 'messageCreate' event.
 *
 * The handler processes messages based on the following rules:
 * - Ignores all bot messages (including its own)
 * - Responds to:
 *   1. Direct messages (DMs)
 *   2. Messages that @mention the bot
 *   3. Messages in monitored channels
 *
 * When a message matches these criteria:
 * 1. Converts the Discord.js Message to DiscordMessageContext
 * 2. Hands off to the message coordinator for batching and processing
 * 3. Coordinator handles interruption, batching, and response routing
 *
 * Additional features:
 * - Routes a well-known perch-channel message to the perch conductor instead of the coordinator
 * - Tracks pending questions and correlates answers
 * - Updates inbox checkpoints for catch-up tracking
 *
 * @param options - Configuration for the message handler
 * @returns Event handler function for the 'messageCreate' event
 *
 * @example
 * ```typescript
 * const client = new Client({ intents: [...] });
 * const coordinator = new MessageCoordinator({ onResponse: ... });
 *
 * client.on('messageCreate', createMessageHandler({
 *   botUserId: myBotUserId,
 *   channelRegistry: myChannelRegistry,
 *   coordinator: coordinator,
 *   ingressGate: myIngressGate,
 * }));
 * ```
 */
/**
 * Helper function to update channel metadata in inbox manager.
 * This is a synchronous operation that just updates the cache.
 */
function updateChannelMetadataInInbox(
    message: Message,
    inboxManager: InboxManager
): void {
    inboxManager.updateChannelMetadata(
        createChannelId(message.channel.id),
        channelDisplayName(message),
        scopeOf(message)
    );
}

/**
 * Helper function to refresh channel metadata in the inbox. The caller only runs it for a message
 * that warrants a response — presence/activity-phase transitions are driven entirely by the
 * conductor's own turn lifecycle (composed in `presence-setup.ts`), never by this handler.
 */
function refreshInboxChannelMetadata(
    message: Message,
    inboxManager: InboxManager | undefined
): void {
    if(inboxManager) {
        updateChannelMetadataInInbox(message, inboxManager);
    }
}

/**
 * Records the receipt of a message that warrants a response. Never rejects: Izzy gets a live message
 * also when its receipt cannot be saved, and then only a crash before the answer loses it.
 */
async function updateInboxCheckpoint(
    message: Message,
    inboxManager: InboxManager | undefined
): Promise<void> {
    try {
        await inboxManager?.recordActivity(
            createChannelId(message.channel.id),
            scopeOf(message),
            message.id,
            message.createdAt.toISOString()
        );
    } catch (err) {
        logger.error({ err, channelId: message.channel.id, messageId: message.id, msg: 'Cannot save the receipt of a message; Izzy gets it anyway' });
    }
}

/**
 * Helper function to check if a message should be ignored.
 * Returns true if the message is from a bot or from the bot itself.
 */
function shouldIgnoreMessage(message: Message, botUserId: UserId): boolean {
    // Ignore bot messages
    if(message.author.bot) {
        return true;
    }

    // Ignore messages from the bot itself
    if(message.author.id === botUserId) {
        return true;
    }

    return false;
}

/** How long the lookup of a reply's original message can hold back a channel: as long as discord.js waits for one request. */
const REFERENCE_LOOKUP_LIMIT_SECONDS = 15;

/**
 * Whether a message is a reply to the bot, or can be one: an original message that cannot be
 * fetched, or not in time, counts as the bot's own, so that no reply to the bot is lost. One that
 * was deleted does not.
 */
async function isReplyTo(message: Message, botUserId: UserId): Promise<boolean> {
    if(!message.reference?.messageId) {
        return false;
    }
    try {
        const fetched = await raceDeadline(message.fetchReference(), REFERENCE_LOOKUP_LIMIT_SECONDS * 1000, () => {
            logger.warn({ channelId: message.channel.id, messageId: message.id, msg: `No original message for a reply after ${REFERENCE_LOOKUP_LIMIT_SECONDS} seconds: taking it as a reply to the bot` });
        });
        return fetched === undefined || fetched.value.author.id === botUserId;
    } catch (err) {
        if(isUnknownMessageError(err)) {
            return false;
        }
        logger.warn({ err, channelId: message.channel.id, messageId: message.id, msg: 'Cannot fetch the original message of a reply: taking it as a reply to the bot' });
        return true;
    }
}

/**
 * Helper function to determine response context for a message.
 * Returns an object with isDM, isMention, isReplyToBot, and shouldRespond. `isReplyToBot` is only
 * looked up, and so only true, for a message that is not processed without it: the lookup holds
 * back the later messages of the channel.
 */
async function determineResponseContext(
    message: Message,
    botUserId: UserId,
    channelRegistry: ChannelRegistryManager
): Promise<{ isDM: boolean, isMention: boolean, isReplyToBot: boolean, shouldRespond: boolean }> {
    const isDM = isDmScope(scopeOf(message));
    const isMention = mentionsUser(message.content, botUserId);
    const channelId = createChannelId(message.channel.id);

    // Muting applies at the channel level only. Threads inherit their parent channel's mute state.
    // For thread messages, check parent channel mute state
    // If parent is muted, threads inherit the mute unless override conditions apply
    const passesMute = async (isReplyToBot: boolean): Promise<boolean> => {
        const isProcessed = await channelRegistry.shouldProcess(channelId, isDM, isMention, isReplyToBot);
        if(isProcessed && message.channel.isThread() && message.channel.parentId) {
            const parentChannelId = createChannelId(message.channel.parentId);
            // Check if parent channel is muted. Override conditions (mention, reply) still apply - if someone @mentions Izzy in a thread of a muted channel, still respond.
            return channelRegistry.shouldProcess(parentChannelId, false, isMention, isReplyToBot);
        }
        return isProcessed;
    };

    if(await passesMute(false)) {
        return { isDM, isMention, isReplyToBot: false, shouldRespond: true };
    }
    const isReplyToBot = await isReplyTo(message, botUserId);
    return { isDM, isMention, isReplyToBot, shouldRespond: isReplyToBot && await passesMute(true) };
}

/**
 * Helper function to check for pending questions and handle answers/interruptions/unrelated.
 * Returns true if message was handled (early return), false to continue normal processing.
 */
async function handlePendingQuestion(
    message: Message,
    questionRegistry: QuestionRegistry,
    answerClassifier: AnswerClassifier,
    isMention: boolean
): Promise<boolean> {
    // For threads, use parent channel ID for lookup; for regular channels, use the channel ID
    let lookupChannelId: ChannelId;
    let lookupThreadId: string | undefined;

    if(message.channel.isThread()) {
        // Thread messages: parent channel + thread ID
        // Stryker disable next-line llm: parentId is a snowflake id or null, so ?? and || differ only for an impossible empty string.
        lookupChannelId = createChannelId(message.channel.parentId ?? message.channel.id);
        lookupThreadId = message.channel.id;
    } else {
        // Regular channel messages: just channel ID, no thread
        lookupChannelId = createChannelId(message.channel.id);
        lookupThreadId = undefined;
    }

    const pendingQuestion = questionRegistry.findPendingQuestion(
        lookupChannelId,
        lookupThreadId
    );

    if(!pendingQuestion) {
        return false;
    }

    const classification = await answerClassifier.classify(pendingQuestion, {
        content:             message.cleanContent,
        authorId:            message.author.id,
        channelId:           message.channel.id,
        threadId:            lookupThreadId,
        referencedMessageId: message.reference?.messageId,
        isBotMentioned:      isMention,
        targetUserId:        pendingQuestion.targetUserId,
    });

    logger.debug({
        questionId: pendingQuestion.questionId,
        channelId:  lookupChannelId,
        threadId:   lookupThreadId,
        classification,
        msg:        `Message classified as ${classification}`,
    });

    if(classification === 'answer') {
        logger.info({
            questionId:  pendingQuestion.questionId,
            responderId: message.author.id,
            messageId:   message.id,
            msg:         'Question resolved with text answer',
        });

        // Resolve the question - don't send to coordinator
        questionRegistry.resolveWithAnswer(pendingQuestion.questionId, {
            content:     message.cleanContent,
            responderId: createUserId(message.author.id),
            messageId:   message.id,
            channelId:   lookupChannelId,
            threadId:    lookupThreadId,
        });
        return true; // Early return
    }

    if(classification === 'interruption') {
        logger.info({
            questionId: pendingQuestion.questionId,
            msg:        'Question cancelled due to interruption',
        });

        // Cancel pending question and continue to normal processing
        questionRegistry.cancel(pendingQuestion.questionId);
        return false;
    }

    // Unrelated — send polite reply and keep question pending
    logger.debug({
        questionId: pendingQuestion.questionId,
        msg:        'Message classified as unrelated, question still pending',
    });
    // One nonce for every try, so that a retry after a lost response does not post it twice.
    const nonce = singlePostNonce();
    await withDiscordRetry(
        async () => {
            await message.reply({
                content: "I'm not sure if this message is for me. If you'd like my help, please @mention me!",
                ...nonce,
            });
        }
    );
    return true; // Early return - don't continue processing
}

/**
 * Converts a Discord.js Message into a DiscordMessageContext and hands it off to the message
 * coordinator (batching, interruption, and onResponse are the coordinator's concern from here).
 *
 * Extracted so both call sites — the handler's own 'pass'/no-gate dispatch below, and the ingress
 * gate's `onDrain` callback (wired up where the gate is constructed) — share exactly one path
 * into the coordinator, rather than re-deriving the context independently.
 */
export function dispatchToCoordinator(
    message: Message,
    botUserId: UserId,
    coordinator: MessageCoordinator,
    content = message.cleanContent
): void {
    // Stryker disable next-line llm: extractAttachmentMetadata always returns an array, so the || [] fallback is unreachable.
    const attachments = extractAttachmentMetadata(message);
    const context: DiscordMessageContext = {
        guildId:     scopeOf(message),
        channelId:   createChannelId(message.channel.id),
        userId:      createUserId(message.author.id),
        // Stryker disable next-line llm: User.username is a non-nullable string in discord.js 14, so the ?? '' fallback is unreachable.
        username:    message.author.username,
        messageId:   message.id,
        content,
        timestamp:   message.createdAt.toISOString(),
        botUserId,
        attachments: attachments.length > 0 ? attachments : undefined,
    };

    const channel = isTypingChannel(message.channel) ? message.channel : undefined;
    coordinator.handleMessage(context, message, channel);
}

/** Per perch conductor, the order of the submissions and that of their outcomes: live messages and those from the ingress gate share both. */
const perchOrders = new WeakMap<PerchRoutingDeps['conductor'], { submitted: ArrivalOrder, settled: ArrivalOrder }>();

/** Tells Izzy that the text after it is not all: the perch session can have done a part of the work already. */
const PERCH_CUT_SHORT_NOTE = '[Note from the host, not from the author: Izzy-perch began to work on this message and was cut short. Check what is already done before you repeat it.]';

/** The envelope of a perch-channel message. */
async function buildPerchEnvelope(message: Message, perch: PerchRoutingDeps): Promise<DiscordQueryEnvelope> {
    const channelId = createChannelId(message.channel.id);
    const channel = message.channel as TextChannel;
    // Same `discord`-kind envelope convention conductor-processor.ts uses for the conversation
    // path: the author's own stored timezone, falling back to resolveTimezone()'s server-zone
    // default when nothing is stored (or no contextBuilder was supplied at all).
    const storedTimezone = await perch.contextBuilder?.loadUserTimezone(message.author.id);
    const timezone = resolveTimezone(storedTimezone);

    return buildDiscordEnvelope({
        messages: [{
            messageId: message.id,
            content:   `${message.author.username}: ${message.cleanContent}`,
        }],
        authorId:    createUserId(message.author.id),
        authorName:  message.author.username,
        channelId,
        channelName: channel.name,
        isDM:        false,
        now:         new Date(),
        timezone,
        // Stryker disable next-line llm: timeHeader is a function or undefined, so ?? and || are identical.
        timeHeader:  (perch.timeHeader ?? formatTimeHeader)(timezone),
    });
}

/**
 * Runs the perch turn of a message, submitted in the order of `inOrder`: priority `'normal'` so it
 * never interrupts a running perch slot turn (see `perch-driver.ts`'s own overlap contract — this
 * is a completely separate queue from the slot envelopes it submits). Undefined when the perch
 * session refused the message, or was lost for good before its turn (#282). Never rejects.
 */
async function runPerchTurn(message: Message, perch: PerchRoutingDeps, inOrder: ArrivalOrder): Promise<TurnResult | undefined> {
    const requestingChannelId = createChannelId(message.channel.id);
    try {
        // In an object, so that the next message does not wait for the turn.
        const { turn } = await inOrder(requestingChannelId, async () => ({
            turn: perch.conductor.submit(await buildPerchEnvelope(message, perch), { priority: 'normal', requestingChannelId }),
        }));
        return await turn;
    } catch (err) {
        logger.error({ err, channelId: requestingChannelId, msg: 'Perch-channel envelope submission failed; the conversation gets the message' });
        return undefined;
    }
}

/**
 * Ends the perch turn of a message. Only a completed turn handles the message, also when Izzy chose
 * not to reply; the channel's HANDLED watermark then advances, and a response is delivered to the
 * originating channel through `perch.conductor.deliver` (the same idempotent, journal-backed path
 * `coordinator-setup.ts` uses for conversation turns) rather than a raw send, so a crash between
 * the turn settling and the send landing is recovered on the next boot.
 * @returns `false`, with nothing recorded, when the turn did not complete: the caller must send
 *   the message elsewhere.
 */
async function settlePerchTurn(message: Message, result: TurnResult | undefined, perch: PerchRoutingDeps, inboxManager?: InboxManager): Promise<boolean> {
    if(result?.status !== 'completed') {
        return false;
    }
    const { envelopeId, response } = result;
    const channelId = createChannelId(message.channel.id);

    if(response) {
        try {
            await perch.conductor.deliver(envelopeId, () => sendEnvelopeResponse({
                envelopeId,
                kind:              'discord',
                channelId,
                text:              response,
                responseRouter:    perch.responseRouter,
                discordCapability: perch.discordCapability,
            }));
        } catch (err) {
            logger.error({ err, channelId: message.channel.id, msg: 'Perch-channel response delivery failed' });
        }
    }

    if(inboxManager) {
        try {
            await inboxManager.recordHandled(channelId, message.id, message.createdAt.toISOString());
        } catch (err) {
            logger.warn({ err, channelId: message.channel.id, msg: 'Failed to record handled watermark for perch-channel message' });
        }
    }
    return true;
}

/**
 * The subset of {@link MessageHandlerOptions} {@link dispatchAdmittedMessage} needs. Neither
 * `addRecentMessage` nor the inbox-metadata refresh appears here — both run at receipt time in
 * {@link createMessageHandler} itself; see {@link dispatchAdmittedMessage}'s own doc for why.
 */
interface DispatchAdmittedMessageOptions {
    channelRegistry: ChannelRegistryManager
    inboxManager?:   InboxManager
    perch?:          PerchRoutingDeps
}

/**
 * Everything that happens for a message ONCE it is admitted — passed straight through by the
 * handler's own 'pass' branch, or replayed later by the boot sequence's ingress-gate drain — so a
 * perch-channel message arriving during boot is buffered exactly like any other (the folded gap
 * this function closes): the ingress gate decides admission FIRST, and only an admitted message
 * ever reaches the perch-vs-coordinator routing decision below.
 *
 * The inbox-metadata refresh/`addRecentMessage` are deliberately NOT here — the caller
 * (`createMessageHandler`) runs those at RECEIPT time, ahead of the ingress gate, alongside
 * `updateInboxCheckpoint`. If they lived here instead, a message the boot sequence's
 * replay already answered (its replay turn completed) is excluded from `onDrain` entirely
 * (`ingress-gate.ts`'s own `open()`), so this function would never run for it — losing its channel
 * metadata refresh and idle-status ring-buffer entry.
 *
 * Before this function first waits, the message is with the coordinator, or has its place in the
 * order of the perch submissions, so messages that are dispatched one after another stay in order.
 * The coordinator also gets, in that order, the messages whose perch turn did not complete.
 * The returned promise covers a whole perch turn.
 * @param message The admitted Discord message.
 * @param botUserId The bot's own user id, used for mention detection and coordinator routing.
 * @param coordinator The (conversation) message coordinator — untouched for a perch-channel message.
 * @param options See {@link DispatchAdmittedMessageOptions}.
 */
export async function dispatchAdmittedMessage(
    message: Message,
    botUserId: UserId,
    coordinator: MessageCoordinator,
    options: DispatchAdmittedMessageOptions
): Promise<void> {
    const { channelRegistry, inboxManager, perch } = options;

    if(perch) {
        // Guarded: a failed database read must not drop this message outright. Falling back to "not
        // the perch channel" routes it to the (conversation) coordinator below instead.
        let perchChannelId: ChannelId | undefined;
        try {
            perchChannelId = channelRegistry.wellKnownChannelId('perch-time');
        } catch (err) {
            logger.error({ err, channelId: message.channel.id, msg: 'Failed to resolve the well-known perch-time channel; routing to the coordinator instead' });
        }
        if(perchChannelId === message.channel.id) {
            const order = perchOrders.get(perch.conductor) ?? { submitted: createArrivalOrder(), settled: createArrivalOrder() };
            perchOrders.set(perch.conductor, order);
            const turn = runPerchTurn(message, perch, order.submitted);
            await order.settled(perchChannelId, async () => {
                const result = await turn;
                if(!await settlePerchTurn(message, result, perch, inboxManager)) {
                    dispatchToCoordinator(message, botUserId, coordinator, result && `${PERCH_CUT_SHORT_NOTE}\n${message.cleanContent}`);
                }
            });
            return;
        }
    }

    dispatchToCoordinator(message, botUserId, coordinator);
}

export function createMessageHandler(options: MessageHandlerOptions): (message: Message) => Promise<void> {
    const { botUserId, channelRegistry, addRecentMessage, questionRegistry, answerClassifier, inboxManager, dmTracker, ingressGate } = options;
    const inArrivalOrder = createArrivalOrder();

    /**
     * Takes a message up to its dispatch. The result holds the promise of a dispatched message in an
     * object, so that the next message of the channel does not wait for a whole perch turn.
     */
    async function admitAndDispatch(message: Message): Promise<{ dispatched?: Promise<void> }> {
        // Determine response context
        const { isDM, isMention, isReplyToBot, shouldRespond } = await determineResponseContext(
            message,
            botUserId,
            channelRegistry
        );

        // FIRST: Check for pending questions BEFORE shouldRespond filtering
        // This allows answers in unmonitored channels or without mentions
        let isPossibleAnswer = false;
        if(questionRegistry && answerClassifier) {
            try {
                if(await handlePendingQuestion(message, questionRegistry, answerClassifier, isMention)) {
                    return {};
                }
            } catch (err) {
                isPossibleAnswer = true;
                logger.error({ err, channelId: message.channel.id, messageId: message.id, msg: 'Cannot tell whether a message answers a question; Izzy gets it as an ordinary message' });
            }
        }

        // THEN: Normal shouldRespond check for non-pending-question messages
        logger.debug({
            isDM,
            isMention,
            isReplyToBot,
            shouldRespond,
            msg: `Filtering: isDM=${isDM}, isMention=${isMention}, isReplyToBot=${isReplyToBot} → shouldRespond=${shouldRespond}`,
        });

        if(!shouldRespond && !isPossibleAnswer) {
            return {};
        }

        // Track DM channel if this is a DM message
        if(dmTracker && isDM) {
            try {
                await dmTracker.trackFromMessage(
                    createUserId(message.author.id),
                    createChannelId(message.channel.id),
                    message.author.username
                );
            } catch (error) {
                // Log tracking failure but continue processing message
                logger.warn({
                    error,
                    userId:    message.author.id,
                    channelId: message.channel.id,
                    msg:       'Failed to track DM channel, continuing message processing',
                });
            }
        }

        // The ingress gate is checked FIRST — before the perch-vs-coordinator routing decision,
        // which lives in dispatchAdmittedMessage — so a perch-channel message arriving during boot
        // is buffered exactly like any other. The receipt-time checkpoint (lastSeen),
        // channel-metadata refresh, and idle-status ring-buffer entry all happen unconditionally
        // here, ahead of the gate — NOT gated on admission, so a message the boot sequence's
        // replay later excludes from onDrain entirely (see dispatchAdmittedMessage's own doc)
        // still gets them, exactly as it would have before this handler had a gate at all.
        await updateInboxCheckpoint(message, inboxManager);
        refreshInboxChannelMetadata(message, inboxManager);
        addRecentMessage?.(message.cleanContent, 'user');

        if(ingressGate.admit(message) !== 'pass') {
            return {};
        }

        return {
            dispatched: dispatchAdmittedMessage(message, botUserId, options.coordinator, {
                channelRegistry, inboxManager, perch: options.perch,
            }),
        };
    }

    return async (message: Message) => {
        logger.debug({
            authorId:  message.author.id,
            channelId: message.channel.id,
            isDM:      isDmScope(scopeOf(message)),
            msg:       `Message received from ${message.author.tag}`,
        });

        // Before the first await, and also for a message that is ignored below: a catch-up search
        // that finds this message must not list it as missed.
        if(inboxManager?.noteSeen(createChannelId(message.channel.id), message.id) === false) {
            logger.info({ channelId: message.channel.id, messageId: message.id, msg: 'Izzy already got this message: not processing it again' });
            return;
        }

        // Check if message should be ignored
        if(shouldIgnoreMessage(message, botUserId)) {
            return;
        }

        // The checks of one message can wait longer than those of the next one, for a reply's
        // original message for example. Out of order, a receipt could also be lost: the checkpoint
        // ignores one that is older than the last.
        const { dispatched } = await inArrivalOrder(message.channel.id, () => admitAndDispatch(message));
        await dispatched;
    };
}
