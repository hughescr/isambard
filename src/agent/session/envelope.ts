/**
 * Pure envelope builders for the long-lived session core.
 *
 * `Envelope` is owned solely by `./types` (plan amendment A1) — this module only builds
 * instances of it, it never redeclares the type. Every builder is pure other than the id
 * (`crypto.randomUUID()`), which is the same minor, deliberate impurity every other envelope
 * factory in this codebase already accepts (see `src/integrations/discord/capability.ts`).
 *
 * Builders whose header carries a timestamp (`buildDiscordEnvelope`, `buildPerchEnvelope`,
 * `buildNotificationEnvelope`, `buildPeerEnvelope`, `buildCatchupEnvelope`) take `now`/`timezone` and stamp the
 * header via `formatEnvelopeStamp`. The remaining builders (`buildWrapUpEnvelope`,
 * `buildContinuationEnvelope`, `buildBootEnvelope`, `buildCompactEnvelope`) carry no stamp in their
 * brief-specified signature, but `Envelope.createdAt` is non-optional — so each of those also
 * takes a plain `now: Date` (a small, deliberate signature addition beyond the brief) purely to
 * populate `createdAt` without reaching for `new Date()` inside a "pure builder" module.
 *
 * Imports are deliberately narrow (nothing from src/integrations/**): './catchup-text',
 * '../multimodal-message-builder', '../types' (EnvelopeSourceMessage/PlatformImage — the
 * platform-agnostic leaf types, not this module's own EnvelopeKind/Envelope), '@/utils', and
 * the SDK's own message types.
 *
 * @module agent/session/envelope
 */
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildMultimodalContent } from '../multimodal-message-builder';
import type { ChannelId, EnvelopeSourceMessage, PlatformImage, UserId } from '../types';
import { buildCatchupText } from './catchup-text';
import type { AccumulationEnvelope, AdoptedPeerEnvelope, DiscordQueryEnvelope, Envelope, QueryEnvelope } from './types';
import { formatEnvelopeStamp } from '@/utils';

/** Joins non-empty sections with a blank line, dropping any `undefined`/empty entries. */
function joinSections(sections: (string | undefined)[]): string {
    return sections.filter(Boolean).join('\n\n');
}

/**
 * How many characters of {@link Envelope.synopsisSeed} are kept — and, via this export, the ONE
 * cap on the turn synopsis generator's "Question being answered" section too
 * (`./synopsis-generator.ts` imports this rather than declaring its own). Anything past it would
 * be carried around and then thrown away.
 */
export const SYNOPSIS_SEED_CAP = 200;

/**
 * Caps a would-be {@link Envelope.synopsisSeed} at {@link SYNOPSIS_SEED_CAP}, collapsing an
 * empty (or absent) source to `undefined` so a seedless envelope is distinguishable from one
 * seeded with `''`.
 * @param text Header-free seed content, or `undefined`
 * @returns The capped seed, or `undefined` when there is nothing to seed from
 */
export function toSynopsisSeed(text: string | undefined): string | undefined {
    // Stryker disable next-line llm: slice and substring agree from offset zero with a nonnegative cap
    return text ? text.slice(0, SYNOPSIS_SEED_CAP) : undefined;
}

/** Renders a bracketed body section, or `undefined` when there is nothing to show. */
function renderSection(title: string, body: string | undefined): string | undefined {
    return body ? `[${title}]\n${body}` : undefined;
}

/** Renders the `[State changed]` section body (`+path`/`-path`/`~path` lines), or `undefined` when all three lists are empty. */
function renderStateChangedSection(stateChanged: { added: string[], removed: string[], changed: string[] } | undefined): string | undefined {
    if(!stateChanged) {
        return undefined;
    }
    // No need to special-case "all three lists empty" here: an empty `lines` array joins to
    // `''`, which `renderSection` already collapses to `undefined` on its own falsy check.
    const lines = [
        ...stateChanged.added.map(path => `+${path}`),
        ...stateChanged.removed.map(path => `-${path}`),
        ...stateChanged.changed.map(path => `~${path}`),
    ];
    return renderSection('State changed', lines.join('\n'));
}

/**
 * Renders the `[Calendar]` section body: on `isFirst`, just the full `agenda` text (no change
 * list, since there is no prior injection to diff against). Otherwise a `+/-/~` change list
 * (one already-formatted `HH:mm–HH:mm summary` line per entry, mirroring
 * `renderStateChangedSection`'s prefixing) followed by the full `agenda` text — the change list
 * is omitted (not a blank leading line) when all three lists are empty. `undefined` when
 * `calendarChanged` is `undefined` (or its rendered body would be empty).
 */
function renderCalendarChangedSection(calendarChanged: BuildDiscordEnvelopeParams['calendarChanged']): string | undefined {
    if(!calendarChanged) {
        return undefined;
    }
    if(calendarChanged.isFirst) {
        return renderSection('Calendar', calendarChanged.agenda);
    }
    const lines = [
        ...calendarChanged.added.map(line => `+${line}`),
        ...calendarChanged.removed.map(line => `-${line}`),
        ...calendarChanged.changed.map(line => `~${line}`),
    ];
    // Each part is included only when non-empty, so a non-empty change list with an empty
    // agenda (e.g. the day's only event was just cancelled) doesn't leave a dangling trailing
    // newline, and an empty change list with a non-empty agenda doesn't gain a leading blank line.
    const body = [lines.join('\n'), calendarChanged.agenda].filter(part => part.length > 0).join('\n');
    return renderSection('Calendar', body);
}

/** `#channel-name (Guild)` for a guild channel, or `DM` for a direct message. */
function formatDiscordChannelSegment(isDM: boolean, channelName: string, guildName: string | undefined): string {
    if(isDM) {
        return 'DM';
    }
    const guildSuffix = guildName ? ` (${guildName})` : '';
    return `#${channelName}${guildSuffix}`;
}

/** Inputs to {@link buildDiscordEnvelope}. */
export interface BuildDiscordEnvelopeParams {
    messages:          EnvelopeSourceMessage[]
    authorId?:         UserId
    authorName:        string
    channelId:         ChannelId
    channelName:       string
    guildName?:        string
    isDM:              boolean
    now:               Date
    timezone:          string
    timeHeader:        string
    newEvents?:        string[]
    userMemoryBlock?:  string
    /**
     * State top-set delta since the last mark (Q9): paths that newly entered the top set
     * (`added`), fell out of it (`removed`), or stayed in it with different content
     * (`changed`). Rendered as a `[State changed]` section — `+path`/`-path`/`~path` lines,
     * added then removed then changed — only when at least one list is non-empty; omitted
     * entirely when `undefined` or when all three lists are empty.
     */
    stateChanged?:     { added: string[], removed: string[], changed: string[] }
    /**
     * Calendar delta since the last mark (Q12): `agenda` is the full agenda text (already
     * formatted, e.g. via `formatCalendarContext`, plus any note about events that could not be
     * parsed or calendars that could not be read); `added`/`removed`/`changed` are already
     * `HH:mm–HH:mm summary` lines this builder prefixes with `+`/`-`/`~`. Rendered as a
     * `[Calendar]` section — on `isFirst` just the full agenda text, otherwise the `+/-/~`
     * change list followed by the full agenda text; omitted entirely when `undefined`.
     */
    calendarChanged?:  { agenda: string, added: string[], removed: string[], changed: string[], isFirst: boolean }
    channelList?:      string
    healthNote?:       string
    images?:           PlatformImage[]
    /**
     * A pre-composed `[RESUME NOTE]` block (see `buildContinuationNote` in continuation-prompt-builder.ts),
     * rendered verbatim after `[Channels]` and before the message texts — the coordinator's own
     * partial-work summary for a turn this envelope's messages interrupted, so an interrupted
     * turn's progress still reaches Claude even though the interrupting messages arrive as a
     * fresh envelope rather than a continuation of the old one.
     */
    continuationNote?: string
}

/**
 * Builds a Discord turn envelope: `[DISCORD #channel · stamp · @author · channelId=... ·
 * authorId=... · messageIds=[...]]` (or the corresponding `DISCORD DM` form), followed by the caller-supplied time
 * header, the optional `[Service health]`/`[About this user]`/`[Recent events]`/`[State
 * changed]`/`[Calendar]`/`[Channels]` sections (each rendered only when its input is
 * provided/non-empty), then the message texts in order.
 * @param params Discord envelope inputs
 * @returns A `discord`-kind {@link QueryEnvelope}
 */
export function buildDiscordEnvelope(params: BuildDiscordEnvelopeParams): DiscordQueryEnvelope {
    const {
        messages, authorId, authorName, channelId, channelName, guildName, isDM,
        now, timezone, timeHeader, newEvents, userMemoryBlock, stateChanged, calendarChanged, channelList, healthNote, images, continuationNote,
    } = params;

    const stamp = formatEnvelopeStamp(now, timezone);
    const channelSegment = formatDiscordChannelSegment(isDM, channelName, guildName);
    const sourceMessageIds = messages.map(message => message.messageId);
    const authorSegment = authorId === undefined ? '' : ` · authorId=${authorId}`;
    const header = `[DISCORD ${channelSegment} · ${stamp} · @${authorName} · channelId=${channelId}${authorSegment} · messageIds=[${sourceMessageIds.join(', ')}]]`;

    const messageText = messages.map(message => message.content).join('\n');
    const text = joinSections([
        header,
        timeHeader,
        renderSection('Service health', healthNote),
        renderSection('About this user', userMemoryBlock),
        // No need to special-case "empty array" here (mirrors renderStateChangedSection's own
        // comment above): an empty `newEvents` joins to `''`, which `renderSection` already
        // collapses to `undefined` on its own falsy check — a redundant `newEvents.length > 0`
        // guard here would only produce a mutation-equivalent branch with no observable effect.
        newEvents ? renderSection('Recent events', newEvents.join('\n')) : undefined,
        renderStateChangedSection(stateChanged),
        renderCalendarChangedSection(calendarChanged),
        renderSection('Channels', channelList),
        continuationNote,
        ...messages.map(message => message.content),
    ]);

    return {
        id:           crypto.randomUUID(),
        mode:         'query',
        kind:         'discord',
        text,
        images,
        channelId,
        authorId,
        origin:       { role: 'human', platform: 'discord' },
        createdAt:    now,
        synopsisSeed: toSynopsisSeed(messageText),
    };
}

/** Inputs to {@link buildPerchEnvelope}. */
export interface BuildPerchEnvelopeParams {
    slotName:           string
    now:                Date
    timezone:           string
    endsAt:             Date
    suggestionLevel:    number
    backgroundSummary?: string
    slotHint:           string
    perchContext:       string
    timeHeader:         string
}

/**
 * Builds a perch-slot envelope: `[PERCH · {slot} slot · stamp · ends HH:mm]`, followed by the
 * time header, a suggestion-level line (with a background clause only when
 * `backgroundSummary` is given), the slot hint, and the perch context.
 * @param params Perch envelope inputs
 * @returns A `perch`-kind {@link QueryEnvelope}
 */
export function buildPerchEnvelope(params: BuildPerchEnvelopeParams): QueryEnvelope {
    const { slotName, now, timezone, endsAt, suggestionLevel, backgroundSummary, slotHint, perchContext, timeHeader } = params;

    const stamp = formatEnvelopeStamp(now, timezone);
    // formatEnvelopeStamp's output is 'yyyy-MM-dd HH:mm ZONE'; the middle field is exactly the
    // local HH:mm this header needs, without importing luxon into this narrowly-scoped module.
    const endsAtLabel = formatEnvelopeStamp(endsAt, timezone).split(' ')[1];
    const header = `[PERCH · ${slotName} slot · ${stamp} · ends ${endsAtLabel}]`;
    const suggestionLine = backgroundSummary
        ? `Suggestion level: ${suggestionLevel} of 3. Background: ${backgroundSummary}`
        : `Suggestion level: ${suggestionLevel} of 3.`;

    const text = joinSections([header, timeHeader, suggestionLine, slotHint, perchContext]);

    return {
        id:           crypto.randomUUID(),
        mode:         'query',
        kind:         'perch',
        text,
        createdAt:    now,
        synopsisSeed: toSynopsisSeed(slotHint),
    };
}

/** Inputs to {@link buildNotificationEnvelope}. */
export interface BuildNotificationEnvelopeParams {
    source:     string
    text:       string
    now:        Date
    timezone:   string
    timeHeader: string
    wake:       boolean
}

/**
 * Builds a notification envelope: `[NOTIFICATION · {source} · stamp]`, followed by the time
 * header and the notification text. `wake` drives the contract: a {@link QueryEnvelope}
 * (`mode: 'query'`, `shouldQuery: true`) when true, an {@link AccumulationEnvelope}
 * (`mode: 'append'`, `shouldQuery: false`) when false — callers narrow on `mode` to pick the
 * conductor seam.
 * @param params Notification envelope inputs
 * @returns A `notification`-kind {@link QueryEnvelope} or {@link AccumulationEnvelope}
 */
export function buildNotificationEnvelope(params: BuildNotificationEnvelopeParams): QueryEnvelope | AccumulationEnvelope {
    const { source, text, now, timezone, timeHeader, wake } = params;

    const stamp = formatEnvelopeStamp(now, timezone);
    const header = `[NOTIFICATION · ${source} · ${stamp}]`;

    return {
        id:           crypto.randomUUID(),
        mode:         wake ? 'query' : 'append',
        kind:         'notification',
        text:         joinSections([header, timeHeader, text]),
        createdAt:    now,
        synopsisSeed: toSynopsisSeed(text),
    };
}

/** Inputs to {@link buildPeerEnvelope}. */
export interface BuildPeerEnvelopeParams {
    /** The `from` attribute of the SDK's `<cross-session-message>` tag: the raw `uds:/tmp/cc-socks/<pid>.sock` reply address, verified by the block-0 probe (2026-09-09) as a working `SendMessage` `to:` target. */
    from:       string
    /** The tag's `from-name` attribute — the peer-registry name. Absent (or empty) when the tag named none, in which case {@link from} stands in everywhere a name would be rendered. */
    fromName?:  string
    /** The peer's message body, exactly as it appeared between the tag's open and close lines. */
    text:       string
    now:        Date
    timezone:   string
    timeHeader: string
}

/**
 * Builds a peer-message envelope (session-peers block 2): `[PEER · {fromName} · stamp]`,
 * followed by the time header, the peer's own text, and one sentence telling Claude how to
 * answer — `SendMessage` addressed to the same name the header shows.
 *
 * Unlike every other builder here, this envelope is never pushed to the SDK: the SDK has
 * already delivered the peer's raw `<cross-session-message>` prompt and started its own turn
 * from it by the time the `UserPromptSubmit` hook sees it (probe P3, 2026-09-09). Its text is
 * the host-side record of that turn — what the ledger, the journal and any turn-settled
 * consumer see — which is also why the reply instruction names the peer rather than assuming
 * the raw tag stays legible to a later reader. See
 * {@link import('./conductor').Conductor.adoptPeerTurn}.
 * @param params Peer envelope inputs
 * @returns A `peer`-kind {@link AdoptedPeerEnvelope}
 */
export function buildPeerEnvelope(params: BuildPeerEnvelopeParams): AdoptedPeerEnvelope {
    const { from, fromName, text, now, timezone, timeHeader } = params;

    const name = fromName === undefined || fromName === '' ? from : fromName;
    const header = `[PEER · ${name} · ${formatEnvelopeStamp(now, timezone)}]`;

    return {
        id:           crypto.randomUUID(),
        mode:         'adopted',
        kind:         'peer',
        text:         joinSections([header, timeHeader, text, `Reply with SendMessage to ${name}.`]),
        peer:         { from, ...(fromName === undefined || fromName === '' ? {} : { fromName }) },
        createdAt:    now,
        synopsisSeed: toSynopsisSeed(`${name}: ${text}`),
    };
}

/** Inputs to {@link buildCatchupEnvelope}. */
export interface BuildCatchupEnvelopeParams {
    /** `0`/`undefined` renders no unread summary line at all (R1) — the whole {@link buildCatchupText} block is omitted, not just its count. */
    unreadCount?: number
    channelCount: number
    now:          Date
    timezone:     string
    timeHeader:   string
    /** Memory-preview-formatted events recorded while offline (e.g. `ContextPolicy.eventsDelta()`). Rendered as `## Events while you were away`; omitted when empty/undefined (R1). */
    eventsDelta?: string[]
    /** Background task descriptions lost at restart. Rendered as `## Background tasks lost at restart`; also the sole non-unread trigger for a waking (query) catch-up (R1). */
    lostTasks?:   string[]
    /** Previews of replies posted by boot recovery. Rendered as `## Replies redelivered for you`. */
    redelivered?: string[]
    /** Previews of replies put back in the outbox by boot recovery. Rendered as `## Replies queued again for you`. */
    queued?:      string[]
}

/** Renders a `## Heading` section from a non-empty list, with an optional preface ending in a newline. */
function renderCatchupListSection(heading: string, items: string[] | undefined, preface = ''): string | undefined {
    // Stryker disable next-line llm: an array length is a nonnegative integer, so > 0, !== 0 and >= 1 coincide
    return items && items.length > 0 ? `## ${heading}\n${preface}${items.join('\n')}` : undefined;
}

/**
 * Builds a catch-up envelope: `[CATCH-UP · stamp]`, the time header, the unread/channel summary
 * ({@link buildCatchupText}) only when `unreadCount` is positive, then `## Events while you were
 * away` / `## Background tasks lost at restart` / `## Replies redelivered for you` /
 * `## Replies queued again for you`, each only when non-empty (R1: the boot sequence's catch-up
 * and the recovery re-seed merge into this one envelope). It is a {@link QueryEnvelope} queued as
 * 'wake' only when there is unread mail or a lost task to surface; a catch-up with only events or
 * reply previews is an {@link AccumulationEnvelope}
 * queued as 'accumulate', so the host appends it without interrupting via
 * `Conductor.appendWithoutTurn` — callers narrow on `mode` to pick the seam.
 * @param params Catch-up envelope inputs
 * @returns A `catchup`-kind {@link QueryEnvelope} or {@link AccumulationEnvelope}
 */
export function buildCatchupEnvelope(params: BuildCatchupEnvelopeParams): QueryEnvelope | AccumulationEnvelope {
    const { unreadCount, channelCount, now, timezone, timeHeader, eventsDelta, lostTasks, redelivered, queued } = params;

    const stamp = formatEnvelopeStamp(now, timezone);
    const header = `[CATCH-UP · ${stamp}]`;
    // Stryker disable next-line NumberLiteralValue: the fallback is taken only when unreadCount is undefined, and 0 > 0 and -1 > 0 are both false, so no input can distinguish them.
    const hasUnread = (unreadCount ?? 0) > 0;
    // Stryker disable next-line NumberLiteralValue: the fallback is taken only when lostTasks is undefined, and 0 > 0 and -1 > 0 are both false, so no input can distinguish them.
    const wakes = hasUnread || (lostTasks?.length ?? 0) > 0;

    // The seed is exactly the body — header and time header stripped — so `text` and
    // `synopsisSeed` read from one expression rather than drifting apart.
    const body = joinSections([
        // Stryker disable next-line NumberLiteralValue: hasUnread proves unreadCount is present and positive before this branch evaluates its fallback.
        hasUnread ? buildCatchupText({ unreadCount: unreadCount ?? 0, channelCount }) : undefined,
        renderCatchupListSection('Events while you were away', eventsDelta),
        renderCatchupListSection('Background tasks lost at restart', lostTasks),
        renderCatchupListSection('Replies redelivered for you', redelivered),
        renderCatchupListSection('Replies queued again for you', queued, 'The host is still delivering these replies, so do not send them again. Part or all of one may already be in its channel. Any loss will be reported separately.\n'),
    ]);
    const text = joinSections([header, timeHeader, body]);

    return {
        id:           crypto.randomUUID(),
        mode:         wakes ? 'query' : 'append',
        kind:         'catchup',
        text,
        createdAt:    now,
        synopsisSeed: toSynopsisSeed(body),
    };
}

/** Inputs to {@link buildWrapUpEnvelope}. */
export interface BuildWrapUpEnvelopeParams {
    minutesLeft: number
    now:         Date
}

/**
 * Builds a wrap-up envelope: `[WRAP-UP · perch slot ends in N min]` plus a one-line
 * instruction.
 * @param params Wrap-up envelope inputs
 * @returns A `wrapup`-kind {@link QueryEnvelope}
 */
export function buildWrapUpEnvelope(params: BuildWrapUpEnvelopeParams): QueryEnvelope {
    const { minutesLeft, now } = params;
    const header = `[WRAP-UP · perch slot ends in ${minutesLeft} min]`;
    const instruction = 'Wrap up your current work now; the perch slot is ending.';

    return {
        id:           crypto.randomUUID(),
        mode:         'query',
        kind:         'wrapup',
        text:         joinSections([header, instruction]),
        createdAt:    now,
        synopsisSeed: toSynopsisSeed(instruction),
    };
}

/**
 * Builds a continuation envelope carrying a pre-composed continuation note verbatim.
 * @param note Continuation note text (see `buildContinuationNote` in continuation-prompt-builder.ts)
 * @param now Envelope creation time, for `createdAt`
 * @returns A `continuation`-kind {@link QueryEnvelope}
 */
export function buildContinuationEnvelope(note: string, now: Date): QueryEnvelope {
    return {
        id:           crypto.randomUUID(),
        mode:         'query',
        kind:         'continuation',
        text:         note,
        createdAt:    now,
        synopsisSeed: toSynopsisSeed(note),
    };
}

/**
 * Builds a boot envelope carrying a pre-composed boot bundle verbatim (see boot-bundle.ts).
 * Never interrupts and never escalates: it is an {@link AccumulationEnvelope} sent with
 * `shouldQuery: false`.
 * @param text Pre-composed boot bundle text
 * @param now Envelope creation time, for `createdAt`
 * @returns A `boot`-kind {@link AccumulationEnvelope}
 */
export function buildBootEnvelope(text: string, now: Date): AccumulationEnvelope {
    return {
        id:        crypto.randomUUID(),
        mode:      'append',
        kind:      'boot',
        text,
        createdAt: now,
    };
}

/**
 * Builds the host-driven '/compact' envelope submitted by the compaction guard at a turn
 * boundary. A {@link QueryEnvelope} — its `shouldQuery: true` contract is unrelated to how the
 * conductor submits it, since the two are set independently at different points.
 * @param now Envelope creation time, for `createdAt`
 * @returns A `compact`-kind {@link QueryEnvelope} whose text is exactly '/compact'
 */
export function buildCompactEnvelope(now: Date): QueryEnvelope {
    return {
        id:        crypto.randomUUID(),
        mode:      'query',
        kind:      'compact',
        text:      '/compact',
        createdAt: now,
    };
}

/**
 * Converts a domain {@link Envelope} into the SDK's wire shape — the one place the SDK's
 * `shouldQuery` boolean exists. It is derived from the envelope's contract: `false` for an
 * {@link AccumulationEnvelope} (the SDK appends it and answers with a bare acknowledgement the
 * session's input queue absorbs), `true` otherwise. An {@link AdoptedPeerEnvelope} still maps
 * to `true`, as it did before the contracts were split, but is never actually pushed: since #99
 * a crash reopen re-queues only a turn the host pushed itself, and settles an adopted one as
 * failed instead of re-sending it. Deliberately does not set the SDK's own
 * `priority?: 'now'|'next'|'later'` field — this session core does not use it; the conductor's
 * own submit-time `SubmitPriority` is a separate, unrelated concept.
 * @param envelope Envelope to convert
 * @returns An `SDKUserMessage` ready to feed the session's input stream
 */
export function toSdkUserMessage(envelope: Envelope): SDKUserMessage {
    return {
        type:               'user',
        message:            { role: 'user', content: buildMultimodalContent(envelope.text, envelope.images) },
        parent_tool_use_id: null,
        shouldQuery:        envelope.mode !== 'append',
        ...(envelope.origin?.role === 'human' ? { origin: { kind: 'human' } } : {}),
    };
}
