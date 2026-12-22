import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { BLUE } from '../colors';
import { escapeForCard, fitSender, fitText } from './fit-text';
import { EMAIL_ALLOWLIST_SELECT_PREFIX } from '@/config';
import { formatAttachmentSize, type DraftSummary } from '@/integrations/email';
import { encodeCustomId, parseCustomId } from '@/utils';

/** A deleted or vanished draft's card. */
export const DRAFT_GONE_GREY = 0x99_AA_B5;

const PENDING_TITLE = 'Outbound Email Approval Required';
const DELETED_TITLE = 'Draft deleted — nothing will be sent';
const GONE_TITLE = 'Draft no longer exists — nothing was sent';
const SUPERSEDED_TITLE = 'Superseded by a newer card';
const SUPERSEDED_TEXT = 'This draft was amended. Use the newer approval card below; nothing on this one acts any more.';

/** Discord's limits, in UTF-16 units: one field value, the description, and the whole embed. (The 25-field cap never binds first: 20 full recipient fields already exceed 6000 characters.) */
const FIELD_VALUE_MAX = 1024;
const DESCRIPTION_MAX = 4096;
const EMBED_TOTAL_MAX = 6000;

const TOO_MANY = '(too many to display)';

/** The customId prefixes whose id is the draft uid a card's live controls act on. */
const DRAFT_CONTROL_PREFIXES: ReadonlySet<string> = new Set(['email-send-approve', 'email-send-approveallowlist', 'email-send-reject', EMAIL_ALLOWLIST_SELECT_PREFIX]);

export interface EmailApprovalCardInput {
    uid:         number
    summary:     DraftSummary
    /** How many times the draft has been edited under this card; shown when above 0. */
    edits:       number
    state:       'pending' | 'deleted'
    /** The draft's preview page (#158); a pending card links to it. */
    previewUrl?: string
}

export interface EmailApprovalCard {
    embeds:     EmbedBuilder[]
    components: ActionRowBuilder<ButtonBuilder>[]
}

interface Field {
    name:  string
    value: string
}

interface Address {
    address: string
    name?:   string
}

function formatAddress(address: Address): string {
    return escapeForCard(address.name ? `${address.name} <${address.address}>` : address.address);
}

/**
 * The fields listing one recipient list in full, split at address boundaries into `(cont.)`
 * fields; undefined when a single address cannot fit in a field. An empty list shows `(none)`
 * when `always`, and no field otherwise.
 */
function recipientFields(label: string, list: Address[], always: boolean): Field[] | undefined {
    const name = `${label} (${list.length})`;
    if(list.length === 0) {
        return always ? [{ name, value: '(none)' }] : [];
    }
    const chunks: string[] = [];
    let current = '';
    for(const text of list.map(address => formatAddress(address))) {
        if(text.length > FIELD_VALUE_MAX) {
            return undefined;
        }
        const joined = current === '' ? text : `${current}, ${text}`;
        if(joined.length > FIELD_VALUE_MAX) {
            chunks.push(current);
            current = text;
        } else {
            current = joined;
        }
    }
    chunks.push(current);
    return chunks.map((value, index) => ({ name: index === 0 ? name : `${name} (cont.)`, value }));
}

/**
 * The words a card uses for what it left out. They point at the preview only when the card
 * carries a link to one, so a card without a preview never sends the admin to a page that is
 * not there.
 */
interface Omissions {
    /** The attachment field when it is left out whole. */
    omitted:     string
    /** The description when the body snippet is left out. */
    bodyOmitted: string
    /** The last attachment line, counting the lines left out. */
    more:        (count: number) => string
}

function omissionsFor(previewUrl: string | undefined): Omissions {
    // Stryker disable next-line LlmLogical: an empty previewUrl cannot reach a built card: approvalButtons hands it to ButtonBuilder.setURL, which throws "Invalid URL" for '', so the card throws either way and the omission wording never shows.
    return previewUrl === undefined
        ? { omitted: '(omitted to fit)', bodyOmitted: '(body omitted to fit)', more: count => `… and ${count} more` }
        : { omitted: '(omitted to fit — see preview)', bodyOmitted: '(body omitted to fit — see preview)', more: count => `… and ${count} more (see preview)` };
}

/** One line per attachment, cut to fit a field with an exact count of those left out. */
function attachmentLines(summary: DraftSummary, omissions: Omissions): string {
    const lines = summary.attachments.map(a => `${escapeForCard(a.filename)} — ${escapeForCard(a.contentType)}, ${formatAttachmentSize(a.sizeBytes)}`);
    let value = '';
    for(const [index, line] of lines.entries()) {
        const next = value === '' ? line : `${value}\n${line}`;
        const rest = lines.length - index - 1;
        if((rest > 0 ? `${next}\n${omissions.more(rest)}` : next).length > FIELD_VALUE_MAX) {
            return value === '' ? omissions.more(lines.length) : `${value}\n${omissions.more(lines.length - index)}`;
        }
        value = next;
    }
    return value;
}

/**
 * The card's one fixed line about the draft's HTML version (#158 batch D), as a `Body` field: none
 * without one; that it could not be verified when its digest does not match; else that it has one,
 * pointing at the preview when there is a link. The card never shows the HTML itself.
 */
function htmlFields(summary: DraftSummary, previewUrl: string | undefined): Field[] {
    if(summary.html === 'none') {
        return [];
    }
    if(summary.html === 'unverified') {
        return [{ name: 'Body', value: 'HTML version could not be verified' }];
    }
    return [{ name: 'Body', value: previewUrl === undefined ? 'Has an HTML version (not shown here)' : 'Has an HTML version — open the preview to see it' }];
}

function pendingTitle(edits: number): string {
    return edits > 0 ? `${PENDING_TITLE} · Edited (${edits})` : PENDING_TITLE;
}

function embedLength(title: string, description: string, fields: Field[]): number {
    return fields.reduce((sum, field) => sum + field.name.length + field.value.length, title.length + description.length);
}

function approvalButtons(uid: number, rejectOnly: boolean, previewUrl: string | undefined): ActionRowBuilder<ButtonBuilder> {
    const id = String(uid);
    const reject = new ButtonBuilder()
        .setCustomId(encodeCustomId({ prefix: 'email-send-reject', id }))
        .setLabel('Reject')
        .setStyle(ButtonStyle.Danger);
    const decisions = rejectOnly
        ? [reject]
        : [
            new ButtonBuilder()
                .setCustomId(encodeCustomId({ prefix: 'email-send-approve', id }))
                .setLabel('Approve')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(encodeCustomId({ prefix: 'email-send-approveallowlist', id }))
                .setLabel('Approve + Allowlist...')
                .setStyle(ButtonStyle.Primary),
            reject,
        ];
    // A link button carries no customId, so it never counts as one of the card's live controls.
    const preview = previewUrl === undefined ? [] : [new ButtonBuilder().setLabel('Open full preview').setStyle(ButtonStyle.Link).setURL(previewUrl)];
    return new ActionRowBuilder<ButtonBuilder>().addComponents(...decisions, ...preview);
}

/**
 * The #admin approval card for an outbound draft (#158), built from the draft as WildDuck
 * stores it: From; To, Cc and Bcc in full with their counts; Subject; a body snippet (from the
 * text part); one fixed line when the draft has an HTML version ({@link htmlFields}); one line
 * per attachment; and the draft reference. Every draft-derived string is markdown-escaped, masked links included.
 * Recipients are never truncated: when the card would exceed Discord's limits the snippet and
 * attachment lines go first, and if the recipients still do not fit the card shows only their
 * counts and a warning — and, while pending, only the Reject button. A pending card's buttons
 * act on `uid`, followed by an "Open full preview" link when `previewUrl` is given; a deleted
 * card has none. A `retired` or `superseded` card is a bare grey notice with no controls (the
 * latter says a newer card replaced an amended draft's).
 */
export function buildEmailApprovalCard(input: EmailApprovalCardInput | { state: 'retired' } | { state: 'superseded' }): EmailApprovalCard {
    if(input.state === 'retired') {
        return { embeds: [new EmbedBuilder().setTitle('Approval no longer active').setColor(DRAFT_GONE_GREY)], components: [] };
    }
    if(input.state === 'superseded') {
        return { embeds: [new EmbedBuilder().setTitle(SUPERSEDED_TITLE).setDescription(SUPERSEDED_TEXT).setColor(DRAFT_GONE_GREY)], components: [] };
    }
    const { uid, summary, edits, state } = input;
    const pending = state === 'pending';
    const previewUrl = pending ? input.previewUrl : undefined;
    const omissions = omissionsFor(previewUrl);
    const title = pending ? pendingTitle(edits) : DELETED_TITLE;
    const attachmentCount = summary.attachments.length;
    const recipientLists: [string, Address[], boolean][] = [['To', summary.to, true], ['Cc', summary.cc, false], ['Bcc', summary.bcc, false]];

    const fieldsWith = (recipients: Field[], attachments: string): Field[] => [
        { name: 'From', value: summary.from === undefined ? '(unknown)' : fitSender(summary.from, FIELD_VALUE_MAX).value },
        ...recipients,
        { name: 'Subject', value: summary.subject === '' ? '(no subject)' : fitText(escapeForCard(summary.subject), FIELD_VALUE_MAX) },
        ...htmlFields(summary, previewUrl),
        ...(attachmentCount > 0 ? [{ name: `Attachments (${attachmentCount})`, value: attachments }] : []),
        { name: 'Draft', value: `Drafts:${uid}` },
    ];

    const listed = recipientLists.map(([label, list, always]) => recipientFields(label, list, always));
    const recipients = listed.every(fields => fields !== undefined) ? listed.flat() : undefined;
    const candidates: { description: string, fields: Field[] }[] = recipients === undefined
        ? []
        : [
            { description: summary.snippet === '' ? '(empty body)' : fitText(escapeForCard(summary.snippet), DESCRIPTION_MAX), fields: fieldsWith(recipients, attachmentLines(summary, omissions)) },
            { description: omissions.bodyOmitted, fields: fieldsWith(recipients, omissions.omitted) },
        ];
    // Stryker disable next-line LlmArgument: embedLength sums title.length + description.length (plus the fields), so swapping the title and description arguments gives the same total.
    const fitting = candidates.find(candidate => embedLength(title, candidate.description, candidate.fields) <= EMBED_TOTAL_MAX);
    const overflow = fitting === undefined;
    const chosen = fitting ?? {
        description: pending ? 'Too many recipients to display — approve disabled' : 'Too many recipients to display',
        fields:      fieldsWith(
            recipientLists.filter(([, list, always]) => always || list.length > 0).map(([label, list]) => ({ name: `${label} (${list.length})`, value: TOO_MANY })),
            omissions.omitted
        ),
    };

    const embed = new EmbedBuilder()
        .setTitle(title)
        .setColor(pending ? BLUE : DRAFT_GONE_GREY)
        .setDescription(chosen.description)
        .addFields(chosen.fields);
    return { embeds: [embed], components: pending ? [approvalButtons(uid, overflow, previewUrl)] : [] };
}

/** The card an admin click leaves when the draft it acted on no longer exists. */
export function buildDraftGoneEmbed(): EmbedBuilder {
    return new EmbedBuilder().setTitle(GONE_TITLE).setColor(DRAFT_GONE_GREY);
}

/**
 * Every customId on a message's components, however deeply nested. A non-object entry
 * destructures to nothing (a primitive has neither key; null and undefined read as `{}`).
 */
export function* customIdsOf(components: readonly unknown[]): Generator<string> {
    for(const component of components) {
        const { components: children, customId } = (component ?? {}) as { components?: unknown, customId?: unknown };
        if(Array.isArray(children)) {
            yield* customIdsOf(children);
            continue;
        }
        // Stryker disable next-line llm: an empty customId parses to undefined in currentCardDraftUid (parseCustomId needs a ':') and never equals the control id that the admin-ping search looks for, so yielding or dropping '' gives the same results.
        if(typeof customId === 'string') {
            yield customId;
        }
    }
}

/**
 * The draft uid an approval card's live controls act on: the id every approve, allowlist and
 * reject control on it agrees on. Undefined when the card has no such controls (decided,
 * deleted, gone) or they disagree. A click is honoured only when its uid equals this, read fresh.
 */
export function currentCardDraftUid(message: { components: readonly unknown[] }): number | undefined {
    const uids = [...customIdsOf(message.components)].flatMap((raw) => {
        const parsed = parseCustomId(raw);
        if(parsed === undefined || !DRAFT_CONTROL_PREFIXES.has(parsed.prefix)) {
            return [];
        }
        const uid = Number.parseInt(parsed.id, 10);
        return Number.isNaN(uid) ? [] : [uid];
    });
    const [first] = uids;
    return uids.every(uid => uid === first) ? first : undefined;
}
