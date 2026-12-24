import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import type { Client, Message } from 'discord.js';
import { createEmailMCPServer, generateTextWithSystemPrompt, type ActivityLogger, type NotifyFn } from '@/agent';
import type { EmailConfig } from '@/config';
import { ChannelNotAccessibleError, WildDuckError } from '@/errors';
import type { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { approvalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { EmailApprovalInteractionAdapter } from '@/integrations/discord/approvals/email-adapter';
import type { EmailApprovalCard } from '@/integrations/discord/approvals/email-approval-card';
import { EmailApprovalCardPresenter, type ApprovalCardChannel, type EmailApprovalCardPresenterDeps } from '@/integrations/discord/approvals/email-approval-cards';
import { buildReviewEmbed, buildUnsafeAlert, buildRestrictedAccessEmbed, type InboundCardExtras } from '@/integrations/discord/approvals/email-embeds';
import { EmailReviewHandler } from '@/integrations/discord/approvals/email-review-handler';
import type { ChannelContent, DiscordCapability, SendResult } from '@/integrations/discord/capability';
import { createChannelId, type ChannelId } from '@/integrations/discord/types';
import {
    EmailClassifier,
    EmailProcessor,
    WildDuckListener,
    EmailFolder,
    formatMailboxMessageRef,
    WildDuckClient,
    EmailOutboundApprovals,
    analyzeInboundEmail,
    findingsSummary,
    newInboundPreviewMeta,
    withInboundPreviewMeta,
    type ProcessEmailCallbacks
} from '@/integrations/email';
import { TokenBucketRateLimiter, type ApprovedOutboundActionBackend, type ApprovedOutboundActionWriter, type ReconnectionLoop, type ServiceHealthRegistry } from '@/services';
import type { PersonAllowlist } from '@/storage';
import { retryAsync } from '@/utils';

/** Type guard: check if a Discord channel supports sending messages (has send method). */
function isSendableChannel(channel: unknown): channel is { send: (options: unknown) => Promise<unknown> } {
    return typeof channel === 'object' && channel !== null && 'send' in channel;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmailSetupOptions {
    emailConfig:                 EmailConfig
    /** Discord client instance */
    client:                      Client
    /** Admin Discord user ID for authorization checks */
    adminDiscordUserId:          string
    /**
     * The admin review channel (top-level `config.adminDiscordChannelId`), used for inbound review
     * notices, outbound approval embeds and restricted-mailbox notices.
     */
    adminDiscordChannelId:       ChannelId
    /** @internal Dependency injection for testing (e.g. fast sleep) */
    _deps?:                      { sleep?: (ms: number) => Promise<void> }
    /** Optional activity logger for recording approval events */
    activityLogger?:             ActivityLogger
    /**
     * Pre-created WildDuckClient to reuse.
     * When provided, client creation and init() are skipped — the caller is
     * responsible for calling init() separately (e.g. as part of a reconnection loop).
     */
    wildDuckClient?:             WildDuckClient
    /**
     * Optional service health registry for fast-fail guards in MCP tool handlers.
     */
    healthRegistry?:             ServiceHealthRegistry
    /**
     * Optional reconnection loop for email. When provided, the email MCP server can
     * trigger an immediate reconnection attempt on health-guard failures.
     */
    reconnectionLoop?:           ReconnectionLoop
    /**
     * Optional Discord capability facade.
     * When provided, admin channel notifications use the facade (with outbox fallback
     * when Discord is offline) instead of calling channel.send() directly.
     * Production (src/index.ts) always passes it, so the direct channel.send() fallback only
     * runs for callers that omit it (tests and embedders). Those fallbacks are admin approval
     * cards and email notifications, not sends Izzy starts through a tool, so they are not
     * routed through the outbox (#138).
     */
    discordCapability?:          DiscordCapability
    /** Records admin-approved outbound actions for the services executor (and wakes it) */
    approvedActions:             ApprovedOutboundActionWriter
    /** Reads an approved action, to tell a complete approval from one whose row was never written */
    approvedActionReader:        Pick<ApprovedOutboundActionBackend, 'get'>
    /** Pre-loaded PersonAllowlist for gating outbound email recipients */
    personAllowlist:             PersonAllowlist
    /** Allowlist interaction handler for the saga-based allowlist flow */
    allowlistInteractionHandler: AllowlistInteractionHandler
    /**
     * Shared notification bridge submission function (Q5/Q7, plan amendment B1-B2).
     * Required — a mis-ordered composition-root construction is a typecheck error here,
     * not a runtime log branch.
     */
    notify:                      NotifyFn
    /**
     * Builds a draft's preview page URL (#158); absent when the preview is off, and answering
     * undefined while it is not published, so cards carry an "Open full preview" link only then.
     */
    previewUrlFor?:              (uid: number, token: string) => string | undefined
    /**
     * Builds the inbound preview page URL (#158) for a message in Review or Quarantine; absent when
     * the preview is off, and answering undefined while it is not published or for any other
     * mailbox. The review and unsafe cards link to it ({@link prepareInboundCard}).
     */
    inboundPreviewUrlFor?:       (folder: EmailFolder, uid: number, token: string) => string | undefined
}

export interface EmailSetupResult {
    listener:                     WildDuckListener
    reviewHandler:                EmailReviewHandler
    emailMcpServer:               McpServerConfig
    outboundApprovalHandler:      EmailApprovalInteractionAdapter
    wildDuckClient:               WildDuckClient
    /** The person allowlist — exposed so the caller can wire it into AllowlistCommandHandler */
    allowlist:                    PersonAllowlist
    /** The approval card presenter the email tools drive (#158) */
    approvalCards:                EmailApprovalCardPresenter
    /**
     * Builds a fresh email MCP server instance, closing over this setup's shared
     * dependencies (wildDuckClient, rateLimiter, allowlist, approvalCards).
     * Each call returns a brand-new `McpServerConfig` — an underlying SDK MCP server
     * instance can only be connected to one session at a time, so a second session
     * (e.g. the perch session) needing an email MCP server calls this again rather
     * than reusing `emailMcpServer`, which is simply the result of the first call.
     */
    createEmailMcpServerInstance: () => McpServerConfig
}

// ---------------------------------------------------------------------------
// Email processor callbacks
// ---------------------------------------------------------------------------

/** Dependencies for {@link buildEmailProcessorCallbacks}. */
export interface BuildEmailProcessorCallbacksDeps {
    /** Discord client instance, used when `discordCapability` is not provided */
    client:                Client
    /** Admin Discord channel ID to post notifications to */
    adminDiscordChannelId: ChannelId
    /**
     * Optional Discord capability facade. When provided, admin channel notifications use the
     * facade (with outbox fallback when Discord is offline) instead of calling channel.send()
     * directly.
     */
    discordCapability?:    DiscordCapability
    /** Shared notification bridge submission function (Q5/Q7, plan amendment B1-B2) */
    notify:                NotifyFn
    /** The WildDuck client the review and unsafe cards read the message and store its preview token through */
    wildDuckClient:        PrepareInboundCardDeps['wildDuckClient']
    /** Builds the inbound preview page URL; absent when the preview is off, undefined while it is not published */
    inboundPreviewUrlFor?: PrepareInboundCardDeps['inboundPreviewUrlFor']
    /** How the card preparation's retries sleep (injected in tests) */
    retryDeps:             PrepareInboundCardDeps['retryDeps']
}

/** The findings line when the findings could not be computed, so the card never reads "No findings" by mistake. */
const FINDINGS_UNAVAILABLE = 'could not be computed';

/** Dependencies for {@link prepareInboundCard}. */
export interface PrepareInboundCardDeps {
    wildDuckClient:        Pick<WildDuckClient, 'getMessage' | 'getFullMessage' | 'updateMessageMetadata'>
    /** Absent when the preview is off; answers undefined while the preview service is not published. */
    inboundPreviewUrlFor?: (folder: EmailFolder, uid: number, token: string) => string | undefined
    /** The `deps` handed to `retryAsync`; only the sleep is overridden, and only in tests. */
    retryDeps:             { deps?: { sleep: (ms: number) => Promise<void> } }
}

/**
 * Runs `operation` with `retryAsync`'s default policy (three attempts). After the last failure it writes one
 * warn line (folder, uid, the error's text, never a token) and answers undefined; it never throws.
 * `retryAsync` itself logs nothing here (its default logger discards everything), so this is the
 * only line a failed step leaves.
 */
async function triedOrLogged<T>(deps: PrepareInboundCardDeps, folder: EmailFolder, uid: number, msg: string, operation: () => Promise<T>): Promise<T | undefined> {
    try {
        return await retryAsync(operation, deps.retryDeps);
    } catch (error) {
        logger.warn({ folder, uid, error: error instanceof Error ? error.message : String(error), msg });
        return undefined;
    }
}

/**
 * What the review and unsafe cards show about the message now in `folder` at `uid`, two independent
 * steps each tried 3 times:
 * - the findings line: the message as Izzy's tool reads it, analysed and summarised; "could not be
 *   computed" when that fails (never "No findings");
 * - the preview link, only when `inboundPreviewUrlFor` is set: a fresh token written into the
 *   message's metaData, and the URL carrying the token that write stored; no link when the write
 *   fails or no URL is published.
 * One step failing never stops the other, and this never throws: the card is always posted.
 */
export async function prepareInboundCard(deps: PrepareInboundCardDeps, folder: EmailFolder, uid: number): Promise<InboundCardExtras> {
    const { wildDuckClient, inboundPreviewUrlFor } = deps;
    const missing = (): WildDuckError => new WildDuckError(`Message ${folder}:${uid} was not found`);

    const [summary, previewUrl] = await Promise.all([
        triedOrLogged(deps, folder, uid, 'Inbound card findings could not be computed', async () => {
            const email = await wildDuckClient.getFullMessage(folder, uid);
            if(email === null) {
                throw missing();
            }
            return findingsSummary(analyzeInboundEmail(email).findings);
        }),
        inboundPreviewUrlFor === undefined
            ? undefined
            : triedOrLogged(deps, folder, uid, 'Inbound card preview link could not be prepared', async () => {
                const message = await wildDuckClient.getMessage(folder, uid);
                if(message === null) {
                    throw missing();
                }
                // A new token for every attempt that writes: the URL carries the one the write that worked stored.
                const meta = newInboundPreviewMeta(folder, uid);
                await wildDuckClient.updateMessageMetadata(folder, uid, withInboundPreviewMeta(message.metaData, meta));
                return inboundPreviewUrlFor(folder, uid, meta.token);
            }),
    ]);

    const findingsLine = summary ?? FINDINGS_UNAVAILABLE;
    return previewUrl === undefined ? { findingsLine } : { findingsLine, previewUrl };
}

/**
 * Builds the four `EmailProcessor` Discord admin-channel callbacks (`onSafe`/`onReview`/
 * `onUnsafe`/`onAuthFailed`), each paired with a `notify()` call to the shared notification
 * bridge (Q7, plan amendment B2) alongside the existing admin-channel embed/content payload.
 * `onSafe`/`onReview`/`onAuthFailed` accumulate (`wake:false`); `onUnsafe` wakes (`wake:true`) —
 * matching the design's "admin approval outcomes" wake row. Mail that was not judged safe is
 * described to Izzy by a fixed sentence and its reference, with none of the sender's own text;
 * the admin sees the subject on the card. Every notify `key` is keyed on the
 * email's `uid`, which is stable while that message stays in its folder; the `onAuthFailed` key
 * also names the folder, so an email that stayed in the Inbox because it could not be classified
 * or moved is noted once there and once more, with its new reference, when a retry moves it. Extracted from `setupEmail` (and
 * exported directly) so mutation coverage on `wake`/`key` is real rather than absorbed by
 * `setupEmail`'s integration-wiring Stryker-disable block below.
 * @param deps - client, admin channel id, optional Discord capability facade, and the shared notify function
 * @returns The `ProcessEmailCallbacks` passed to `EmailProcessor`
 */
export function buildEmailProcessorCallbacks(deps: BuildEmailProcessorCallbacksDeps): ProcessEmailCallbacks {
    const { client, adminDiscordChannelId, discordCapability, notify } = deps;

    return {
        onSafe: async (email, _verdict) => {
            await sendToAdminChannel(
                client,
                adminDiscordChannelId,
                { content: `Safe email from **${email.from.address}** — not on allowlist.\nSubject: ${email.subject}\n\nTo allowlist: first \`/contact add\` (if needed), then \`/allowlist add <personId>\`.` },
                'Failed to send safe-but-not-allowlisted notification to admin channel',
                discordCapability
            );
            // Fire-and-forget: a `false` return (e.g. conductor not yet open at boot) is not
            // retried or logged here — deliberate per Q7 plan amendment B2.
            notify({
                source: 'email',
                wake:   false,
                key:    `safe:${email.uid}`,
                text:   `Safe email from ${email.from.address} — not on allowlist. Subject: ${email.subject}`,
            });
        },
        onReview: async (email, _verdict) => {
            const extras = await prepareInboundCard(deps, EmailFolder.Review, email.uid);
            const { embed, actionRow } = buildReviewEmbed(email, EmailFolder.Review, extras);
            await sendToAdminChannel(
                client,
                adminDiscordChannelId,
                { embeds: [embed], components: [actionRow] },
                'Failed to send email review embed to admin channel',
                discordCapability
            );
            // Fire-and-forget: a `false` return (e.g. conductor not yet open at boot) is not
            // retried or logged here — deliberate per Q7 plan amendment B2.
            notify({
                source: 'email',
                wake:   false,
                key:    `review:${email.uid}`,
                text:   `An email needs the admin's review before you can read it. Reference: ${EmailFolder.Review}:${email.uid}.`,
            });
        },
        onUnsafe: async (email, verdict) => {
            const extras = await prepareInboundCard(deps, EmailFolder.Quarantine, email.uid);
            const { embed, actionRow } = buildUnsafeAlert(email, verdict, EmailFolder.Quarantine, extras);
            await sendToAdminChannel(
                client,
                adminDiscordChannelId,
                { embeds: [embed], components: [actionRow] },
                'Failed to send unsafe alert to admin channel',
                discordCapability
            );
            // Fire-and-forget: a `false` return (e.g. conductor not yet open at boot) is not
            // retried or logged here — deliberate per Q7 plan amendment B2.
            notify({
                source: 'email',
                wake:   true,
                key:    `unsafe:${email.uid}`,
                text:   `An email was judged unsafe and quarantined; you cannot read it. Reference: ${EmailFolder.Quarantine}:${email.uid}.`,
            });
        },
        onAuthFailed: async (email, folder) => {
            await sendToAdminChannel(
                client,
                adminDiscordChannelId,
                { content: `Allowlisted sender **${email.from.address}** failed SPF/DKIM auth check.\nSubject: ${email.subject}\nEmail was sent to classifier instead of auto-approved.` },
                'Failed to send auth-failure notification to admin channel',
                discordCapability
            );
            // Fire-and-forget: a `false` return (e.g. conductor not yet open at boot) is not
            // retried or logged here — deliberate per Q7 plan amendment B2.
            notify({
                source: 'email',
                wake:   false,
                key:    `auth-failed:${folder}:${email.uid}`,
                text:   `An email that claims to be from an allowlisted sender failed the SPF/DKIM check, so it goes through the safety classifier instead of straight to CleanInbox. Reference: ${folder}:${email.uid}.`,
            });
        },
    };
}

// ---------------------------------------------------------------------------
// Email setup
// ---------------------------------------------------------------------------

/**
 * Initialize all email integration components.
 *
 * Creates:
 * - WildDuck client, classifier, allowlist
 * - EmailProcessor with Discord DM callbacks for uncertain/unsafe verdicts
 * - WildDuckListener (NOT started — caller starts it after Discord client ready)
 * - EmailReviewHandler for inbound review button interactions
 * - EmailOutboundApprovals + EmailApprovalInteractionAdapter for outbound approval interactions
 * - Email MCP server for Claude agent
 *
 * @param options - Email setup options
 * @returns Email components for lifecycle management
 */
export async function setupEmail(options: EmailSetupOptions): Promise<EmailSetupResult> {
    const { emailConfig, client, adminDiscordUserId, adminDiscordChannelId } = options;
    const retryDeps = options._deps?.sleep ? { deps: { sleep: options._deps.sleep } } : {};

    // Create classifier; use the pre-loaded PersonAllowlist passed in by the caller
    const classifier = new EmailClassifier({ generateText: generateTextWithSystemPrompt });
    const allowlist  = options.personAllowlist;

    // Use pre-created client if provided; otherwise create and init a new one.
    // When a pre-created client is passed in, the caller is responsible for having
    // already called (or will call) init() on it — this avoids recreating downstream
    // objects on reconnection and keeps all consumer references stable.
    let wildDuckClient: WildDuckClient;
    if(options.wildDuckClient) {
        wildDuckClient = options.wildDuckClient;
    } else {
        wildDuckClient = new WildDuckClient({
            url:              emailConfig.wildDuckApiUrl,
            user:             emailConfig.user,
            password:         emailConfig.password,
            maxBodySizeBytes: emailConfig.maxBodySizeBytes,
        });
        logger.info('Starting WildDuck client...');
        await wildDuckClient.init();
        logger.info('WildDuck client initialized');
    }

    // Create processor with Discord admin channel callbacks. Callback bodies themselves live in
    // buildEmailProcessorCallbacks (exported, directly unit-tested) — these disables cover only
    // the remaining EmailProcessor construction wiring. (Both mutants are also neutralised by
    // the TypeScript checker today, but the comments are kept anchored to the lines that
    // actually carry the mutants rather than the `new EmailProcessor(` call line above them.)
    const processor = new EmailProcessor(
        { allowlist, classifier, wildDuckClient },
        buildEmailProcessorCallbacks({
            client,
            adminDiscordChannelId,
            discordCapability:    options.discordCapability,
            notify:               options.notify,
            wildDuckClient,
            inboundPreviewUrlFor: options.inboundPreviewUrlFor,
            retryDeps,
        })
    );

    // Create review handler (handles email-* button interactions)
    const reviewHandler = new EmailReviewHandler({ wildDuckClient, adminDiscordUserId, allowlistInteractionHandler: options.allowlistInteractionHandler });

    // Create rate limiter for outbound email
    const rateLimiter = new TokenBucketRateLimiter({ capacity: emailConfig.sendReservoirCapacity, refillRatePerHour: emailConfig.sendReservoirRefillRatePerHour });

    // Create listener (not started yet — started in clientReady handler)
    const listener = new WildDuckListener(wildDuckClient, processor, {
        pollFallbackMs:      emailConfig.pollFallbackMs,
        sseReconnectDelayMs: emailConfig.sseReconnectDelayMs,
        healthRegistry:      options.healthRegistry,
    });

    // The outbound approval operations — the only writer of an existing draft's metaData, under
    // `email-draft:<uid>` keys on the process-wide card gate — and their Discord adapter (handles
    // email-send-* button/modal and email-allowlist-select interactions, on the same gate).
    const outboundApprovals = new EmailOutboundApprovals({
        wildDuckClient,
        actionWriter:   options.approvedActions,
        actionReader:   options.approvedActionReader,
        draftLocks:     approvalCardEditGate,
        activityLogger: options.activityLogger,
        notify:         options.notify,
    });
    const outboundApprovalHandler = new EmailApprovalInteractionAdapter({
        approvals: outboundApprovals,
        allowlist: options.allowlistInteractionHandler,
    });

    // The approval cards the email tools present, edit in place and mark deleted (#158).
    const approvalCards = new EmailApprovalCardPresenter({
        wildDuckClient,
        draftMeta:     outboundApprovals,
        previewUrlFor: options.previewUrlFor,
        ...buildEmailApprovalCardTransport({ client, adminDiscordChannelId, discordCapability: options.discordCapability, retryDeps }),
    });

    // Create email MCP server for Claude agent. Wrapped in a factory (rather than a bare
    // object literal) so a second session's server set can build its own fresh instance —
    // see EmailSetupResult.createEmailMcpServerInstance — from the exact same closed-over
    // dependencies; emailMcpServer below is simply the first invocation.
    const createEmailMcpServerInstance = (): McpServerConfig => createEmailMCPServer({
        sendAdminNotification: async (reference) => {
            const { embed, actionRow } = buildRestrictedAccessEmbed(reference.folder, reference.uid, formatMailboxMessageRef(reference));
            await sendToAdminChannel(
                client,
                adminDiscordChannelId,
                { embeds: [embed], components: [actionRow] },
                'Failed to send restricted mailbox notification to admin channel',
                options.discordCapability
            );
        },
        wildDuckClient,
        rateLimiter,
        allowlist,
        approvalCards,
        draftLocks:       approvalCardEditGate,
        healthRegistry:   options.healthRegistry,
        reconnectionLoop: options.reconnectionLoop,
    });

    const emailMcpServer = createEmailMcpServerInstance();

    logger.info({ msg: 'Email integration initialized' });

    return {
        listener,
        reviewHandler,
        emailMcpServer,
        outboundApprovalHandler,
        wildDuckClient,
        allowlist,
        approvalCards,
        createEmailMcpServerInstance,
    };
}

/** Dependencies for {@link buildEmailApprovalCardTransport}. */
export interface EmailApprovalCardTransportDeps {
    client:                Client
    adminDiscordChannelId: ChannelId
    /** Production always passes it; without it cards go straight to the channel, retried. */
    discordCapability?:    DiscordCapability
    retryDeps:             { deps?: { sleep: (ms: number) => Promise<void> } }
}

/**
 * How the approval card presenter reaches Discord: post a card to the admin channel (through
 * the capability, whose outbox queues it while Discord is offline; otherwise straight to the
 * channel, retried up to 3 times, rejecting with ChannelNotAccessibleError when it cannot take
 * messages), read a card's channel (null when unreachable or not a text channel, rejecting when deleted), and reply
 * under a card. Exported so the transport is unit-tested directly.
 */
export function buildEmailApprovalCardTransport(deps: EmailApprovalCardTransportDeps): Pick<EmailApprovalCardPresenterDeps, 'postCard' | 'fetchChannel' | 'reply'> {
    const { client, adminDiscordChannelId, discordCapability, retryDeps } = deps;
    return {
        postCard: async (card: EmailApprovalCard, completion): Promise<SendResult> => (discordCapability
            ? discordCapability.sendToChannel(adminDiscordChannelId, card, { priority: 'high', type: 'email_approval', completion })
            : retryAsync(async (): Promise<SendResult> => {
                const channel = await client.channels.fetch(adminDiscordChannelId);
                if(!isSendableChannel(channel)) {
                    throw new ChannelNotAccessibleError(adminDiscordChannelId);
                }
                return { status: 'sent', message: await channel.send(card) as Message };
            }, retryDeps)),
        fetchChannel: async (channelId: string): Promise<ApprovalCardChannel | null> => {
            const channel = discordCapability
                ? await discordCapability.fetchChannel(createChannelId(channelId))
                : await client.channels.fetch(channelId);
            return channel?.isTextBased() === true ? channel : null;
        },
        reply: async (card, text): Promise<void> => {
            if(discordCapability) {
                await discordCapability.sendText(createChannelId(card.channelId), text, { replyToMessageId: card.messageId, priority: 'high', type: 'email_notification' });
                return;
            }
            const channel = await client.channels.fetch(card.channelId);
            if(isSendableChannel(channel)) {
                await channel.send({ content: text, reply: { messageReference: card.messageId } });
            }
        },
    };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Fetch the admin Discord channel and send a message payload to it.
 * When a capability facade is provided, uses it for outbox fallback support. Production always
 * provides it; the direct channel.send() branch serves callers that omit it (tests and embedders).
 * Errors are non-fatal — logs the provided error message and returns.
 */
async function sendToAdminChannel(
    client:             Client,
    channelId:          ChannelId,
    payload:            ChannelContent,
    errorMsg:           string,
    discordCapability?: DiscordCapability
): Promise<void> {
    try {
        if(discordCapability) {
            await discordCapability.sendToChannel(channelId, payload, { priority: 'high', type: 'email_notification' });
        } else {
            const channel = await client.channels.fetch(channelId);
            if(isSendableChannel(channel)) {
                await channel.send(payload);
            }
        }
    } catch (err) {
        logger.error({
            error: err instanceof Error ? err.message : String(err),
            msg:   errorMsg,
        });
    }
}
