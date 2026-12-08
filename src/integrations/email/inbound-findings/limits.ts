import { KIND_NOUNS, makeFinding } from './kinds';
import type { Finding, FindingField, FindingKind } from './types';

/** The most findings of one kind that one field's analysis lists; the rest are counted in a notice. */
export const MAX_FINDINGS_PER_KIND = 500;

interface KindTally {
    kept:    number
    omitted: number
    /** Span covered by the refused findings. Meaningful once `omitted` is above zero. */
    start:   number
    end:     number
}

export interface FindingCap {
    /** True while fewer than `MAX_FINDINGS_PER_KIND` of this kind were admitted; otherwise counts the refusal. Feed candidates of one kind in position order. */
    admit(kind: FindingKind, start: number, end: number): boolean
    /** One `analysis-incomplete` finding per kind that had candidates refused, saying how many. Fixed wording: nothing from the email. */
    notices(field: FindingField): Finding[]
}

/**
 * A per-kind cap, so that a flood of one kind (400,000 zero-width characters) lists 500 and counts
 * the rest, and cannot displace the findings of another kind. Producers ask `admit` before they
 * build a finding, so the work and memory stay bounded however large the email is.
 */
export function createFindingCap(): FindingCap {
    const tallies = new Map<FindingKind, KindTally>();
    return {
        admit(kind, start, end) {
            const tally = tallies.get(kind) ?? { kept: 0, omitted: 0, start: Number.POSITIVE_INFINITY, end: Number.NEGATIVE_INFINITY };
            tallies.set(kind, tally);
            if(tally.kept < MAX_FINDINGS_PER_KIND) {
                tally.kept++;
                return true;
            }
            tally.start = Math.min(tally.start, start);
            tally.end = Math.max(tally.end, end);
            tally.omitted++;
            return false;
        },
        notices(field) {
            return [...tallies]
                .filter(([, tally]) => tally.omitted > 0)
                .map(([kind, { omitted, start, end }]) => makeFinding({
                    kind:      'analysis-incomplete',
                    field,
                    why:       `Only the first ${MAX_FINDINGS_PER_KIND} ${KIND_NOUNS[kind].many} are listed. ${omitted} more ${omitted === 1 ? KIND_NOUNS[kind].one : KIND_NOUNS[kind].many} ${omitted === 1 ? 'was' : 'were'} not listed.`,
                    heuristic: false,
                    evidence:  '',
                    range:     field === 'body' ? { start, end } : undefined
                }));
        }
    };
}
