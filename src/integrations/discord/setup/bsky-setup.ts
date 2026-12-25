import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import type { ActivityLogger, NotifyFn } from '@/agent';
import type { ChannelId } from '@/config';
import {
    BskyCheckpointManager,
    BskyOutboundApprovals,
    BskyRejectionBackend,
    createBskyDmPoller,
    DEFAULT_DM_POLL_INTERVAL_MS,
    type BlueskyClient,
    type BskyDmPoller,
    type BskyReplyInput
} from '@/integrations/bsky';
import type { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { BskyApprovalInteractionAdapter } from '@/integrations/discord/approvals/bsky-adapter';
import { buildBskyApprovalEmbed } from '@/integrations/discord/approvals/bsky-embeds';
import { sendApprovalCard, type DiscordCapability } from '@/integrations/discord/capability';
import { TokenBucketRateLimiter, type ApprovedOutboundActionWriter, type ServiceHealthRegistry } from '@/services';
import type { OperationalStateStore, PersonAllowlist } from '@/storage';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BskySetupOptions {
    bskyClient:                  BlueskyClient
    /** The open database; the rejection store keeps admin-rejected posts and DMs in it */
    db:                          Database
    /** The admin review channel (top-level `config.adminDiscordChannelId`) for approval embeds */
    adminDiscordChannelId:       ChannelId
    /** Records admin-approved outbound actions for the services executor (and wakes it) */
    approvedActions:             ApprovedOutboundActionWriter
    /** Optional activity logger for recording approval events */
    activityLogger?:             ActivityLogger
    /** Sends the approval embeds, or queues them in the outbox when Discord is offline */
    discordCapability:           Pick<DiscordCapability, 'sendToChannel'>
    /** Pre-loaded PersonAllowlist for gating outbound Bluesky posts and DMs */
    personAllowlist:             PersonAllowlist
    /** Allowlist interaction handler for the saga-based allowlist flow */
    allowlistInteractionHandler: AllowlistInteractionHandler
    /** Operational-state store for the Q8 DM checkpoint manager (the same store the MCP shared deps use) */
    operationalStateStore:       OperationalStateStore
    /** Health registry the Q8 DM poller gates its tick on ('bsky' service) */
    healthRegistry:              ServiceHealthRegistry
    /** Notification bridge's `notify` — threaded into both the outbound approval handler (rejection wake) and the DM poller (accumulate) */
    notify:                      NotifyFn
    /** Overrides the DM poller's tick interval; defaults to {@link DEFAULT_DM_POLL_INTERVAL_MS} */
    dmPollIntervalMs?:           number
}

export interface BskySetupResult {
    /** The BlueskyClient used by this setup (for LiveSignals Step 4 feed/notification signals) */
    client:                  BlueskyClient
    allowlist:               PersonAllowlist
    rateLimiter:             TokenBucketRateLimiter
    rejectionBackend:        BskyRejectionBackend
    outboundApprovalHandler: BskyApprovalInteractionAdapter
    /** Q8: health-gated DM poller, returned unstarted — the caller decides when to start/stop it. */
    dmPoller:                BskyDmPoller
    /** sendApprovalRequest callback for MCP server integration */
    sendApprovalRequest: (
        text:         string,
        targetHandle: string,
        reply:        BskyReplyInput
    ) => Promise<void>
    /** sendDMApprovalRequest callback for DM MCP server integration */
    sendDMApprovalRequest: (
        text:            string,
        targetHandles:   string[],
        convoId:         string
    ) => Promise<void>
}

// ---------------------------------------------------------------------------
// Bsky setup
// ---------------------------------------------------------------------------

/**
 * Initialize all Bluesky integration components for Discord wiring.
 *
 * Creates:
 * - PersonAllowlist (loaded by the caller, passed in via options)
 * - TokenBucketRateLimiter (capacity=24, refill=1/hr)
 * - sendApprovalRequest callback (posts approval embed to admin channel)
 * - sendDMApprovalRequest callback (posts DM approval embed to admin channel)
 * - BskyOutboundApprovals + BskyApprovalInteractionAdapter for Discord button interactions
 *
 * @param options - Bsky setup options
 * @returns Bsky components for lifecycle management and MCP server wiring
 */
export async function setupBsky(options: BskySetupOptions): Promise<BskySetupResult> {
    const { bskyClient, db, adminDiscordChannelId, discordCapability } = options;

    // Use the pre-loaded PersonAllowlist passed in by the caller
    const allowlist = options.personAllowlist;

    // Create rejection backend for persisting admin-rejected posts/DMs
    const rejectionBackend = new BskyRejectionBackend(db);

    // Create rate limiter for outbound Bluesky posts
    const rateLimiter = new TokenBucketRateLimiter();

    // Build sendApprovalRequest callback (posts approval embed to #admin channel).
    // Rejects when the card was neither sent nor queued.
    const sendApprovalRequest = async (
        text:         string,
        targetHandle: string,
        reply:        BskyReplyInput
    ): Promise<void> => {
        // Fetch parent post preview text (best-effort)
        let parentText: string | undefined;
        try {
            const parentPost = await bskyClient.getPost(reply.parent.uri);
            parentText = parentPost.text;
        } catch{
            // Silent: fetching the parent post preview is purely cosmetic enrichment for
            // the approval embed. If the post is deleted, rate-limited, or otherwise
            // unavailable, the embed renders without a preview — still fully functional.
        }

        const { embed, actionRow } = buildBskyApprovalEmbed({
            type: 'reply',
            text,
            targetHandle,
            reply,
            parentText,
        });

        await sendApprovalCard(discordCapability, adminDiscordChannelId, { embeds: [embed], components: [actionRow] }, 'bsky_approval');
    };

    // Build sendDMApprovalRequest callback (posts DM approval embed to #admin channel).
    // Rejects when the card was neither sent nor queued.
    const sendDMApprovalRequest = async (
        text:          string,
        targetHandles: string[],
        convoId:       string
    ): Promise<void> => {
        const { embed, actionRow } = buildBskyApprovalEmbed({
            type:             'dm',
            text,
            recipientHandles: targetHandles,
            convoId,
        });

        await sendApprovalCard(discordCapability, adminDiscordChannelId, { embeds: [embed], components: [actionRow] }, 'bsky_approval');
    };

    // Create the outbound approval operations and their Discord adapter (handles bsky-send-*
    // and bsky-dm-* button/modal interactions)
    const outboundApprovalHandler = new BskyApprovalInteractionAdapter({
        approvals: new BskyOutboundApprovals({
            rejectionBackend,
            actionWriter:   options.approvedActions,
            activityLogger: options.activityLogger,
            notify:         options.notify,
        }),
        allowlist: options.allowlistInteractionHandler,
    });

    // Q8: DM checkpoint manager + health-gated poller. Built here but not started — the caller
    // (src/index.ts) starts/stops it alongside the other Bluesky lifecycle pieces.
    const checkpointManager = new BskyCheckpointManager({ store: options.operationalStateStore });
    const dmPoller = createBskyDmPoller({
        client:         bskyClient,
        checkpointManager,
        notify:         options.notify,
        healthRegistry: options.healthRegistry,
        intervalMs:     options.dmPollIntervalMs ?? DEFAULT_DM_POLL_INTERVAL_MS,
        logger,
    });

    logger.info({ msg: 'Bluesky integration initialized' });

    return {
        client: bskyClient,
        allowlist,
        rateLimiter,
        rejectionBackend,
        outboundApprovalHandler,
        sendApprovalRequest,
        sendDMApprovalRequest,
        dmPoller,
    };
}
