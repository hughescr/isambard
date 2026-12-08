import type { Finding, FindingField, FindingKind } from './types';

interface KindNoun {
    one:  string
    many: string
}

/**
 * The noun phrase of each finding kind. `Finding.label` is the singular; the one-line summary
 * picks singular or plural from the count. Kept in one table so a label is the same for every
 * finding of one kind.
 */
export const KIND_NOUNS: Record<FindingKind, KindNoun> = {
    'invisible-character': { one: 'run of invisible characters', many: 'runs of invisible characters' },
    'bidi-control':        { one: 'run of bidi controls',        many: 'runs of bidi controls' },
    'control-character':   { one: 'run of control characters',   many: 'runs of control characters' },
    'tag-character':       { one: 'run of tag characters',       many: 'runs of tag characters' },
    'mixed-script':        { one: 'mixed-script word',           many: 'mixed-script words' },
    'link-mismatch':       { one: 'suspicious link',             many: 'suspicious links' },
    injection:             { one: 'injection phrase',            many: 'injection phrases' },
    attachment:            { one: 'suspicious attachment',       many: 'suspicious attachments' },
    'analysis-incomplete': { one: 'unchecked part',              many: 'unchecked parts' },
    'past-card-excerpt':   { one: 'part past the card excerpt',  many: 'parts past the card excerpt' },
    'past-default-cut':    { one: 'part past the default cut',   many: 'parts past the default cut' }
};

interface FindingSpec {
    kind:      FindingKind
    field:     FindingField
    why:       string
    heuristic: boolean
    evidence:  string
    range?:    { start: number, end: number }
}

/** Build a finding with the label of its kind; `range` is only present on the result when given. */
export function makeFinding(spec: FindingSpec): Finding {
    const { kind, field, why, heuristic, evidence, range } = spec;
    const base = { kind, label: KIND_NOUNS[kind].one, why, heuristic, field };
    return range ? { ...base, range, evidence } : { ...base, evidence };
}
