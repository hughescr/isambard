import { size, truncate } from 'lodash-es';

/** What lodash's `truncate` appends when it cuts a string. */
const OMISSION = '...';
const OMISSION_LENGTH = OMISSION.length;

/** The default length of the Discord card excerpt, in lodash symbols. */
const DEFAULT_EXCERPT_LENGTH = 500;

/**
 * The most UTF-16 units the excerpt text may have. lodash counts a ZWJ emoji sequence, or a letter
 * with any number of combining marks, as one symbol, so 500 symbols can be many thousand units: too
 * big for a Discord embed.
 */
const MAX_EXCERPT_UNITS = 1000;

/** The first half of a surrogate pair; tested against one UTF-16 unit. */
const HIGH_SURROGATE = /[\uD800-\uDBFF]/u;

/**
 * The excerpt the Discord card shows (`truncate` from lodash-es, exactly as the card builds it) and
 * where it ends in `bodyText`. Text that is still over 1000 UTF-16 units after that is cut again, on
 * a code-point boundary, to at most 1000 units including the omission.
 *
 * `end` is the number of UTF-16 units of `bodyText` that `text` reproduces before the omission
 * lodash appended. lodash counts Unicode symbols, so `end` cannot be computed from `length` alone;
 * it is read off the returned text instead. `size` counts symbols the way `truncate` does, which
 * tells a cut string apart from one that merely ends in dots.
 */
export function cardExcerpt(bodyText: string, length: number = DEFAULT_EXCERPT_LENGTH): { text: string, end: number } {
    const text = truncate(bodyText, { length });
    const cut = size(bodyText) > length;
    if(text.length <= MAX_EXCERPT_UNITS) {
        return { text, end: cut ? text.length - OMISSION_LENGTH : bodyText.length };
    }
    const room = MAX_EXCERPT_UNITS - OMISSION_LENGTH;
    const end = HIGH_SURROGATE.test(bodyText.charAt(room - 1)) ? room - 1 : room;
    return { text: `${bodyText.slice(0, end)}${OMISSION}`, end };
}
