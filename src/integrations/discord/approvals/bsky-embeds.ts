import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { escapeForCard, fitText } from './fit-text';
import type { BskyApprovalRequest } from '@/integrations/bsky';
import { encodeCustomId } from '@/utils';

interface BskyApprovalEmbedResult {
    embed:     EmbedBuilder
    actionRow: ActionRowBuilder<ButtonBuilder>
}

const BSKY_BLUE               = 0x00_85_FF;
const PARENT_TEXT_TRUNCATE_LENGTH = 280;
/** Discord's limit on the description of an embed, in UTF-16 units. */
const DESCRIPTION_MAX = 4096;

/**
 * The proposed text as the description of the card, escaped, since Bluesky sends and shows raw text.
 * When only the escaping makes it too long, a code block shows it instead, unless the text would end
 * that block. What still does not fit makes the builder throw: the card never shows less than what
 * is sent.
 */
function description(text: string): string {
    const escaped = escapeForCard(text);
    return escaped.length <= DESCRIPTION_MAX || text.includes('```') ? escaped : `\`\`\`\n${text}\n\`\`\``;
}

/** The buttons that decide on the request `id`: Approve, Approve + Allowlist, Reject. */
function buildActionRow(prefix: 'bsky-request-dm' | 'bsky-request-send', id: string): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: `${prefix}-approve`, id }))
            .setLabel('Approve')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: `${prefix}-approveallowlist`, id }))
            .setLabel('Approve + Allowlist')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: `${prefix}-reject`, id }))
            .setLabel('Reject')
            .setStyle(ButtonStyle.Danger)
    );
}

/**
 * Build the Bluesky approval card of the stored request `id` for admin review: a blue embed with
 * the exact text, its metadata and 3 action buttons. The card only shows the request; a decision
 * reads the stored one.
 * - 'reply': Bluesky post reply approval (uses bsky-request-send-* button prefixes), with a preview of the
 *   parent post when `parentText` is given
 * - 'dm':    Bluesky DM approval (uses bsky-request-dm-* button prefixes)
 */
export function buildBskyApprovalEmbed(id: string, request: BskyApprovalRequest, parentText?: string): BskyApprovalEmbedResult {
    const embed = new EmbedBuilder().setColor(BSKY_BLUE).setDescription(description(request.text));

    if(request.type === 'dm') {
        embed
            .setTitle('Bluesky DM Approval Required')
            .addFields(
                { name: 'Recipients',      value: JSON.stringify(request.recipientHandles), inline: false },
                { name: 'Conversation ID', value: request.convoId,                          inline: true }
            );
        return { embed, actionRow: buildActionRow('bsky-request-dm', id) };
    }

    const { parent, root } = request.reply;
    embed
        .setTitle('Bluesky Post Approval Required')
        .addFields(
            { name: 'Replying to', value: request.targetHandle, inline: true },
            { name: 'Parent URI',  value: parent.uri,           inline: true },
            { name: 'Parent CID',  value: parent.cid,           inline: true }
        );

    if(root) {
        embed.addFields(
            { name: 'Root URI', value: root.uri, inline: true },
            { name: 'Root CID', value: root.cid, inline: true }
        );
    }

    if(parentText) {
        embed.addFields(
            { name: 'Parent Post', value: fitText(escapeForCard(parentText), PARENT_TEXT_TRUNCATE_LENGTH), inline: false }
        );
    }

    return { embed, actionRow: buildActionRow('bsky-request-send', id) };
}
