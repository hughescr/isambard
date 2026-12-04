/**
 * Turns free text into an FTS5 MATCH expression. The text is never handed to MATCH: FTS5's query
 * syntax (operators, `NEAR`, column filters, `-`, parentheses) would let a stray character change
 * the meaning or raise a syntax error. Every term is rebuilt here from letters and digits only and
 * emitted as a double-quoted FTS5 string, so nothing in the input can reach the query grammar.
 */

/** Most words one query may carry, counting the words inside phrases; the rest are dropped, bounding the work a pasted wall of text can cause. */
export const MAX_QUERY_TERMS = 64;

/** A term is a run of letters and digits; combining marks stay inside it, so a decomposed accent does not split a word. */
const TERM = String.raw`[\p{L}\p{N}][\p{L}\p{N}\p{M}]*`;

/** One of: a closed double-quoted span, or a term, each optionally followed directly by a star. Anything else is skipped. */
const ITEM = new RegExp(String.raw`"([^"]*)"(\*)?|(${TERM})(\*)?`, 'gu');
const TERMS = new RegExp(TERM, 'gu');

/**
 * The MATCH expression for `text`, or `undefined` when it holds no usable term.
 *
 * A double-quoted span is a phrase of the terms inside it; outside quotes each term stands alone
 * and punctuation separates words. A star directly after a term or phrase makes it a prefix query,
 * written outside the closing quote. The items are joined with OR, so more matching terms rank
 * higher. An unterminated quote is ordinary text.
 */
export function compileMatchQuery(text: string): string | undefined {
    const items: string[] = [];
    let budget = MAX_QUERY_TERMS;
    for(const [, phrase, phraseStar, term, termStar] of text.matchAll(ITEM)) {
        // A phrase that is more than the budget left is cut to the words that fit; once the budget is spent every later item is cut to nothing and skipped.
        const words = (phrase === undefined ? [term] : phrase.match(TERMS) ?? []).slice(0, budget);
        if(words.length === 0) {
            continue;
        }
        items.push(`"${words.join(' ')}"${(phraseStar ?? termStar) === undefined ? '' : '*'}`);
        budget -= words.length;
    }
    return items.length === 0 ? undefined : items.join(' OR ');
}
