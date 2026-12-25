import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import { createEmailMCPServer, generateTextWithSystemPrompt, type ActivityLogger, type NotifyFn } from '@/agent';
import type { EmailConfig } from '@/config';
import { ChannelNotAccessibleError, WildDuckError } from '@/errors';
import type { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { approvalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { EmailApprovalInteractionAdapter } from '@/integrations/discord/approvals/email-adapter';
import type { EmailApprovalCard } from '@/integrations/discord/approvals/email-approval-card';
import { EmailApprovalCardPresenter, type ApprovalCardMessage, type EmailApprovalCardPresenterDeps } from '@/integrations/discord/approvals/email-approval-cards';
import { buildReviewEmbed, buildUnsafeAlert, buildRestrictedAccessEmbed, type InboundCardExtras } from '@/integrations/discord/approvals/email-embeds';
import { EmailReviewHandler } from '@/integrations/discord/approvals/email-review-handler';
import type { ChannelContent, DiscordCapability, SendResult } from '@/integrations/discord/capability';
import { fetchOwnMessages } from '@/integrations/discord/outbox-replay';
import type { ChannelId } from '@/integrations/discord/types';
import {
    EmailClassifier,
    EmailProcessor,
    createWildDuckListener,
    EmailFolder,
    formatMailboxMessageRef,
    WildDuckClient,
    EmailOutboundApprovals,
    analyzeInboundEmail,
    findingsSummary,
    newInboundPreviewMeta,
    withInboundPreviewMeta,
    type EmailStep,
    type ProcessEmailCallbacks,
    type WildDuckListener,
    type WildDuckListenerDeps
} from '@/integrations/email';
import { TokenBucketRateLimiter, type ApprovedOutboundActionBackend, type ApprovedOutboundActionWriter, type ReconnectionLoop, type ServiceHealthRegistry } from '@/services';
import type { PersonAllowlist } from '@/storage';
import { retryAsync } from '@/utils';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmailSetupOptions {
    emailConfig:                 EmailConfig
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
    /** Sends the admin channel notifications and approval cards, or queues them in the outbox when Discord is offline */
    discordCapability:           EmailApprovalCardTransportDeps['discordCapability']
    /** Records admin-approved outbound actions for the services executor (and wakes it) */
    approvedActions:             ApprovedOutboundActionWriter
    /** Reads an approved action, to tell a complete approval from one whose row was never written */
    approvedActionReader:        Pick<ApprovedOutboundActionBackend, 'get'>
    /** PersonAllowlist for gating outbound email recipients */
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
    outboundApprovalHandler:      EmailApprovalInteractionAdapter
    wildDuckClient:               WildDuckClient
    /** The person allowlist — exposed so the caller can wire it into AllowlistCommandHandler */
    allowlist:                    PersonAllowlist
    /** The approval card presenter the email tools drive (#158) */
    approvalCards:                EmailApprovalCardPresenter
    /**
     * Builds a fresh email MCP server instance, closing over this setup's shared
     * dependencies (wildDuckClient, rateLimiter, allowlist, approvalCards).
     * Each session calls this for its own server, because an underlying SDK MCP server
     * instance can only be connected to one session at a time.
     */
    createEmailMcpServerInstance: () => McpServerConfig
}

// ---------------------------------------------------------------------------
// Email processor callbacks
// ---------------------------------------------------------------------------

/** Dependencies for {@link buildEmailProcessorCallbacks}. */
export interface BuildEmailProcessorCallbacksDeps {
    /** Admin Discord channel ID to post notifications to */
    adminDiscordChannelId: ChannelId
    /** Sends the admin channel notifications, or queues them in the outbox when Discord is offline */
    discordCapability:     Pick<DiscordCapability, 'sendToChannel'>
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
        logger.warn({ folder, uid, error, msg });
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
            return findingsSummary(analyzeInboundEmail(email));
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
 * @param deps - admin channel id, Discord capability facade, and the shared notify function
 * @returns The `ProcessEmailCallbacks` passed to `EmailProcessor`
 */
export function buildEmailProcessorCallbacks(deps: BuildEmailProcessorCallbacksDeps): ProcessEmailCallbacks {
    const { adminDiscordChannelId, discordCapability, notify } = deps;

    return {
        onSafe: async (email, _verdict) => {
            await sendToAdminChannel(
                discordCapability,
                adminDiscordChannelId,
                { content: `Safe email from **${email.from.address}** — not on allowlist.\nSubject: ${email.subject}\n\nTo allowlist: first \`/contact add\` (if needed), then \`/allowlist add <personId>\`.` },
                'Failed to send safe-but-not-allowlisted notification to admin channel'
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
                discordCapability,
                adminDiscordChannelId,
                { embeds: [embed], components: [actionRow] },
                'Failed to send email review embed to admin channel'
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
                discordCapability,
                adminDiscordChannelId,
                { embeds: [embed], components: [actionRow] },
                'Failed to send unsafe alert to admin channel'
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
                discordCapability,
                adminDiscordChannelId,
                { content: `Allowlisted sender **${email.from.address}** failed SPF/DKIM auth check.\nSubject: ${email.subject}\nEmail was sent to classifier instead of auto-approved.` },
                'Failed to send auth-failure notification to admin channel'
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

const FAILING_STEP: Record<EmailStep, string> = {
    read:  'the download from the mail server',
    check: 'the safety check by the model',
    move:  'the move out of the Inbox',
    other: 'processing',
};

/**
 * Tells the admin channel, and Izzy without waking them, about mail that stays in the Inbox because
 * it fails again and again. The notices name each mail by its reference only. While the admin channel
 * cannot take the notice, it resolves false and Izzy is not told either: the listener asks again, and
 * so each of them hears of it once.
 */
export function buildStuckMailReport(deps: Pick<BuildEmailProcessorCallbacksDeps, 'adminDiscordChannelId' | 'discordCapability' | 'notify'>): WildDuckListenerDeps['onStuck'] {
    return async (step, uids) => {
        const references = uids.map(uid => formatMailboxMessageRef({ folder: EmailFolder.Inbox, uid })).join(', ');
        const text = `Email keeps failing at ${FAILING_STEP[step]}: ${references}. It stays unread in the Inbox and is tried again, with pauses of up to an hour; newer email does not wait for it. If other email fails at this step too, there is no further notice until the step works again.`;
        const delivered = await sendToAdminChannel(
            deps.discordCapability,
            deps.adminDiscordChannelId,
            { content: `${text}\nYou need to do nothing now. To end the attempts, mark the email as read in your mail program.` },
            'Failed to send the notice about failing email to admin channel'
        );
        if(delivered) {
            deps.notify({
                source: 'email',
                wake:   false,
                key:    `stuck:${references}`,
                text:   `${text} You cannot read it while it is in the Inbox. The admin channel gets this notice too, so you need to do nothing.`,
            });
        }
        return delivered;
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
    const { emailConfig, adminDiscordChannelId, discordCapability } = options;
    const retryDeps = options._deps?.sleep ? { deps: { sleep: options._deps.sleep } } : {};

    // Create classifier; use the PersonAllowlist passed in by the caller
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
            adminDiscordChannelId,
            discordCapability,
            notify:               options.notify,
            wildDuckClient,
            inboundPreviewUrlFor: options.inboundPreviewUrlFor,
            retryDeps,
        })
    );

    // Create review handler (handles email-* button interactions)
    const reviewHandler = new EmailReviewHandler({ wildDuckClient, allowlistInteractionHandler: options.allowlistInteractionHandler });

    // Create rate limiter for outbound email
    const rateLimiter = new TokenBucketRateLimiter({ capacity: emailConfig.sendReservoirCapacity, refillRatePerHour: emailConfig.sendReservoirRefillRatePerHour });

    // Create listener (not started yet — started in clientReady handler)
    const listener = createWildDuckListener({
        wildDuckClient,
        processor,
        onStuck:        buildStuckMailReport({ adminDiscordChannelId, discordCapability, notify: options.notify }),
        healthRegistry: options.healthRegistry,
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

    // The approval cards the email tools present and mark superseded or deleted (#158).
    const approvalCards = new EmailApprovalCardPresenter({
        wildDuckClient,
        draftMeta:     outboundApprovals,
        previewUrlFor: options.previewUrlFor,
        ...buildEmailApprovalCardTransport({ adminDiscordChannelId, discordCapability }),
    });

    // Create email MCP server for Claude agent. Wrapped in a factory (rather than a bare
    // object literal) so that each session's server set can build its own fresh instance —
    // see EmailSetupResult.createEmailMcpServerInstance — from the exact same closed-over
    // dependencies.
    const createEmailMcpServerInstance = (): McpServerConfig => createEmailMCPServer({
        sendAdminNotification: async (reference) => {
            const { embed, actionRow } = buildRestrictedAccessEmbed(reference.folder, reference.uid, formatMailboxMessageRef(reference));
            await sendToAdminChannel(
                discordCapability,
                adminDiscordChannelId,
                { embeds: [embed], components: [actionRow] },
                'Failed to send restricted mailbox notification to admin channel'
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

    logger.info({ msg: 'Email integration initialized' });

    return {
        listener,
        reviewHandler,
        outboundApprovalHandler,
        wildDuckClient,
        allowlist,
        approvalCards,
        createEmailMcpServerInstance,
    };
}

/** Dependencies for {@link buildEmailApprovalCardTransport}. */
export interface EmailApprovalCardTransportDeps {
    adminDiscordChannelId: ChannelId
    discordCapability:     Pick<DiscordCapability, 'sendToChannel' | 'fetchChannel'>
}

/**
 * How the approval card presenter reaches Discord: post a card to the admin channel (the outbox
 * queues it while Discord is offline), and read the bot's own messages among the newest 100 there
 * (rejects when the channel or its history cannot be read). Exported so the transport is
 * unit-tested directly.
 */
export function buildEmailApprovalCardTransport(deps: EmailApprovalCardTransportDeps): Pick<EmailApprovalCardPresenterDeps, 'postCard' | 'recentMessages'> {
    const { adminDiscordChannelId, discordCapability } = deps;
    return {
        postCard:       (card: EmailApprovalCard, completion): Promise<SendResult> => discordCapability.sendToChannel(adminDiscordChannelId, card, { type: 'email_approval', completion }),
        recentMessages: async (): Promise<readonly ApprovalCardMessage[]> => {
            const channel = await discordCapability.fetchChannel(adminDiscordChannelId);
            if(channel === null) {
                throw new ChannelNotAccessibleError(adminDiscordChannelId);
            }
            return fetchOwnMessages(channel);
        },
    };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Send a message payload to the admin Discord channel, or queue it in the outbox.
 * Errors are non-fatal — logs the provided error message and resolves false, also when the payload
 * was neither sent nor queued.
 */
async function sendToAdminChannel(
    discordCapability: Pick<DiscordCapability, 'sendToChannel'>,
    channelId:         ChannelId,
    payload:           ChannelContent,
    errorMsg:          string
): Promise<boolean> {
    try {
        const { status } = await discordCapability.sendToChannel(channelId, payload, { type: 'email_notification' });
        if(status === 'unavailable') {
            throw new ChannelNotAccessibleError(channelId);
        }
        return true;
    } catch (err) {
        logger.error({
            error: err,
            msg:   errorMsg,
        });
        return false;
    }
}
