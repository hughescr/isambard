import { escapeMarkdown } from 'discord.js';
import { trimEnd } from 'lodash-es';

/**
 * `value` escaped so Discord shows it literally, masked links included. discord.js's own
 * `maskedLink` option misses a link behind another `[` and one whose label holds a line break, so
 * every `[` is escaped here instead; `escapeMarkdown` has already doubled each backslash of
 * `value`, so none of them can undo that. Escape first and {@link fitText} second.
 */
export function escapeForCard(value: string): string {
    return escapeMarkdown(value).replaceAll('[', String.raw`\[`);
}

/** A high surrogate left at the end by a cut through a pair; with the `u` flag a whole pair never matches. */
const SPLIT_PAIR = /[\uD800-\uDBFF]$/u;

/**
 * `value` cut to at most `max` UTF-16 units (what Discord counts), ending in "…" when it was cut.
 * The cut never splits a surrogate pair and never leaves half of a Markdown escape, so escape a
 * value first and fit it second.
 */
export function fitText(value: string, max: number): string {
    if(value.length <= max) {
        return value;
    }
    const kept = value.slice(0, max - 1).replace(SPLIT_PAIR, '');
    // Different length parities mean the trailing run has an odd number of backslashes.
    const withoutTrailingBackslashes = trimEnd(kept, '\\');
    const danglingEscape = kept.length % 2 !== withoutTrailingBackslashes.length % 2;
    const safe = danglingEscape ? kept.slice(0, -1) : kept;
    return `${safe}…`;
}

/** Discord's limit on the value of one embed field, in UTF-16 units. */
export const FIELD_VALUE_MAX = 1024;

function shortened(missing: number): string {
    return ` (shortened: ${missing} more characters)`;
}

/** `value` escaped as a field value; when it is too long it is cut, and its end says how much is missing. */
export function fieldText(value: string): string {
    const escaped = escapeForCard(value);
    if(escaped.length <= FIELD_VALUE_MAX) {
        return escaped;
    }
    const kept = fitText(escaped, FIELD_VALUE_MAX - shortened(value.length).length);
    // Without the backslashes that escaping added, and without the "…", this is the part of `value` that is shown.
    const shownLength = kept.replaceAll(/\\(.)/gsu, '$1').length - 1;
    return `${kept}${shortened(value.length - shownLength)}`;
}

/** Whole `lines` (escaped) as a field value; when they are too long the last line is `more`, with an exact count of those left out. */
export function fieldLines(lines: readonly string[], more: (count: number) => string): string {
    let value = '';
    for(const [index, line] of lines.entries()) {
        const next = value === '' ? line : `${value}\n${line}`;
        const rest = lines.length - index - 1;
        if((rest > 0 ? `${next}\n${more(rest)}` : next).length > FIELD_VALUE_MAX) {
            return value === '' ? more(lines.length) : `${value}\n${more(lines.length - index)}`;
        }
        value = next;
    }
    return value;
}

/** A sender as a card shows it. */
interface FittedSender {
    value:        string
    /** False when there is no address or it had to be cut, so no action on it may be offered. */
    addressShown: boolean
}

/**
 * A sender as "Name <address>", escaped and at most `max` UTF-16 units long; just the address
 * without a name, and "(no sender)" for a missing address. The sender chooses the name, so the address takes
 * its room first: only the name is cut, or left out when there is no room for any of it. An address
 * that does not fit even alone is cut, and reported as not shown.
 */
export function fitSender({ name, address }: { name?: string, address: string }, max: number): FittedSender {
    const shownAddress = escapeForCard(address || '(no sender)');
    const suffix = ` <${shownAddress}>`;
    const nameRoom = max - suffix.length;
    const hasAddress = address !== '';
    if(!name || nameRoom < 1) {
        return { value: fitText(shownAddress, max), addressShown: hasAddress && shownAddress.length <= max };
    }
    return { value: `${fitText(escapeForCard(name), nameRoom)}${suffix}`, addressShown: hasAddress };
}
