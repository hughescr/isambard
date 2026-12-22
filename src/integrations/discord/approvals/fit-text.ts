import { trimEnd } from 'lodash-es';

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
