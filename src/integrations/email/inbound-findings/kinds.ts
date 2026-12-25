import type { Finding, FindingField } from './types';

interface KindEntry {
    /** Short lower-case noun phrase for one finding of the kind: its label in the preview, and in the one-line summary. */
    one:       string
    many:      string
    /** True for pattern guesses (injection wording, link labels): prompts for judgement, not verdicts. */
    heuristic: boolean
}

/** Every kind of finding and what follows from the kind alone, most serious first: the order the one-line summary lists them in. */
export const FINDING_KINDS = {
    injection:             { one: 'injection phrase',            many: 'injection phrases',            heuristic: true },
    'link-mismatch':       { one: 'suspicious link',             many: 'suspicious links',             heuristic: true },
    attachment:            { one: 'suspicious attachment',       many: 'suspicious attachments',       heuristic: false },
    'bidi-control':        { one: 'run of bidi controls',        many: 'runs of bidi controls',        heuristic: false },
    'tag-character':       { one: 'run of tag characters',       many: 'runs of tag characters',       heuristic: false },
    'invisible-character': { one: 'run of invisible characters', many: 'runs of invisible characters', heuristic: false },
    'control-character':   { one: 'run of control characters',   many: 'runs of control characters',   heuristic: false },
    'mixed-script':        { one: 'mixed-script word',           many: 'mixed-script words',           heuristic: true },
    'analysis-incomplete': { one: 'unchecked part',              many: 'unchecked parts',              heuristic: false }
} satisfies Record<string, KindEntry>;

/** `range` for a finding in the body; nothing for one in another field, whose offsets mean nothing to a reader. */
export function rangeIn(field: FindingField, start: number, end: number): Pick<Finding, 'range'> {
    return field === 'body' ? { range: { start, end } } : {};
}
