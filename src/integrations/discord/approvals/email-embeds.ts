import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { escapeForCard, fitSender, fitText } from './fit-text';
import type { EmailFolder } from '@/config';
import { cardExcerpt, type EmailMetadata, type ClassifierVerdict } from '@/integrations/email';
import { encodeCustomId } from '@/utils';

interface ReviewEmbedResult {
    embed:     EmbedBuilder
    actionRow: ActionRowBuilder<ButtonBuilder>
}

/** What the inbound cards show beyond the message itself (#158). */
export interface InboundCardExtras {
    /** The findings summary, e.g. "No findings", or "could not be computed". */
    findingsLine: string
    /** The inbound preview page; when set the card gets an "Open full preview" link button. */
    previewUrl?:  string
}

const ORANGE = 0xFF_8C_00;
const RED    = 0xFF_00_00;
const YELLOW = 0xFF_CC_00;

/** Discord's limit for an embed field value. */
const FIELD_VALUE_MAX = 1024;
/** The classifier's reason is capped so the description (limit 4096) always fits with the excerpt block. */
const REASON_MAX = 2000;
/** The findings line is capped for the same reason. */
const FINDINGS_MAX = 500;
const CODE_FENCE = '```';
/** Three or more backticks in a row. */
const BACKTICK_RUN = /`{3,}/gu;

/** The subject as a field value: "(no subject)" when empty, escaped, then cut to Discord's field limit. */
function formatSubjectValue(email: EmailMetadata): string {
    return fitText(escapeForCard(email.subject || '(no subject)'), FIELD_VALUE_MAX);
}

/** `value` with every backtick of a run of three or more replaced by `'`, so it can neither close nor open a code fence. */
function withoutFences(value: string): string {
    return value.replaceAll(BACKTICK_RUN, run => "'".repeat(run.length));
}

/**
 * The card excerpt in a fenced code block, so Discord shows it raw and renders no Markdown. Every
 * backtick of a run of three or more becomes `'`, so the text cannot close the fence.
 */
function excerptBlock(bodyText: string): string {
    const { text } = cardExcerpt(bodyText);
    const shown = text === '' ? '(empty body)' : withoutFences(text);
    return `${CODE_FENCE}\n${shown}\n${CODE_FENCE}`;
}

/**
 * Build the inbox action row: Trash, Junk, Allow, Allow + Allowlist (only when the card shows the
 * whole address it would allowlist), and a link button to the full preview when there is one.
 */
function buildInboxActionRow(uid: number, folder: string, addressShown: boolean, previewUrl?: string): ActionRowBuilder<ButtonBuilder> {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'email-trash', id: String(uid), value: folder }))
            .setLabel('Trash')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'email-junk', id: String(uid), value: folder }))
            .setLabel('Junk')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'email-allow', id: String(uid), value: folder }))
            .setLabel('Allow')
            .setStyle(ButtonStyle.Success)
    );
    if(addressShown) {
        row.addComponents(new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'email-allowlist', id: String(uid), value: folder }))
            .setLabel('Allow + Allowlist')
            .setStyle(ButtonStyle.Primary));
    }
    return previewUrl === undefined
        ? row
        : row.addComponents(new ButtonBuilder().setLabel('Open full preview').setStyle(ButtonStyle.Link).setURL(previewUrl));
}

/** The findings line of a card description, as its own line. */
function findingsLine(extras: InboundCardExtras): string {
    return `**Findings:** ${fitText(extras.findingsLine, FINDINGS_MAX)}`;
}

/**
 * Build a review embed for emails classified as 'uncertain'.
 * Returns an orange embed with email metadata, the findings line and the body excerpt in a code
 * block, and the action buttons of {@link buildInboxActionRow}.
 */
export function buildReviewEmbed(email: EmailMetadata, folder: EmailFolder, extras: InboundCardExtras): ReviewEmbedResult {
    const from = fitSender(email.from, FIELD_VALUE_MAX);
    const embed = new EmbedBuilder()
        .setTitle('Email Review Required')
        .setColor(ORANGE)
        .addFields(
            { name: 'From',    value: from.value,                inline: true },
            { name: 'Subject', value: formatSubjectValue(email), inline: true },
            { name: 'Date',    value: email.date.toISOString(),  inline: true }
        )
        .setDescription(`${findingsLine(extras)}\n\n${excerptBlock(email.bodyText)}`);

    const actionRow = buildInboxActionRow(email.uid, folder, from.addressShown, extras.previewUrl);

    return { embed, actionRow };
}

/**
 * Build an alert embed for emails classified as 'unsafe'.
 * Returns a red embed with email metadata, verdict reason, the findings line and the body excerpt
 * in a code block, and the action buttons of {@link buildInboxActionRow}.
 */
export function buildUnsafeAlert(email: EmailMetadata, verdict: ClassifierVerdict, folder: EmailFolder, extras: InboundCardExtras): ReviewEmbedResult {
    const description = `**Reason:** ${fitText(withoutFences(verdict.reason), REASON_MAX)}\n${findingsLine(extras)}\n\n${excerptBlock(email.bodyText)}`;

    const from = fitSender(email.from, FIELD_VALUE_MAX);
    const embed = new EmbedBuilder()
        .setTitle('Unsafe Email Detected')
        .setColor(RED)
        .addFields(
            { name: 'From',    value: from.value,                inline: true },
            { name: 'Subject', value: formatSubjectValue(email), inline: true },
            { name: 'Date',    value: email.date.toISOString(),  inline: true }
        )
        .setDescription(description);

    const actionRow = buildInboxActionRow(email.uid, folder, from.addressShown, extras.previewUrl);

    return { embed, actionRow };
}

/**
 * Build a notification embed for restricted mailbox access requests.
 * Returns a yellow embed with mailbox/uid/reference fields and a 'Move to CleanInbox' button.
 */
export function buildRestrictedAccessEmbed(mailboxName: string, uid: number, reference: string): ReviewEmbedResult {
    const embed = new EmbedBuilder()
        .setTitle('Restricted Mailbox Access Requested')
        .setColor(YELLOW)
        .addFields(
            { name: 'Mailbox',   value: mailboxName, inline: true },
            { name: 'UID',       value: String(uid), inline: true },
            { name: 'Reference', value: reference,   inline: true }
        );

    const actionRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'email-allow', id: String(uid), value: mailboxName }))
            .setLabel('Move to CleanInbox')
            .setStyle(ButtonStyle.Success)
    );

    return { embed, actionRow };
}
