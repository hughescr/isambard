import { makeFinding } from './kinds';
import type { Finding } from './types';

/**
 * Where a body range sits relative to Izzy's default cut. A range that ends at the cut is above
 * it, one that starts at the cut is below it.
 */
function cutPosition(range: { start: number, end: number }, cutIndex: number): 'above' | 'below' | 'straddles' {
    if(range.end <= cutIndex) {
        return 'above';
    }
    return range.start >= cutIndex ? 'below' : 'straddles';
}

/**
 * A body finding with its position flags: `cut` (only when the body was cut) and `pastCardExcerpt`.
 * A finding with no range (subject, from, attachment) is returned as it is.
 */
export function withPosition(finding: Finding, cutIndex: number | undefined, excerptEnd: number): Finding {
    const { range } = finding;
    if(!range) {
        return finding;
    }
    const pastCardExcerpt = range.start >= excerptEnd;
    return cutIndex === undefined
        ? { ...finding, pastCardExcerpt }
        : { ...finding, cut: cutPosition(range, cutIndex), pastCardExcerpt };
}

/**
 * The two informational findings about position: the text after Izzy's default cut (which the
 * classifier never saw) and the text after the Discord card excerpt. Neither is a heuristic.
 */
export function positionFindings(input: { body: string, cutIndex?: number, excerptEnd: number }): Finding[] {
    const { body, cutIndex, excerptEnd } = input;
    const findings: Finding[] = body.length > excerptEnd
        ? [makeFinding({
            kind:      'past-card-excerpt',
            field:     'body',
            why:       'This part of the body is not included in the Discord card excerpt.',
            heuristic: false,
            evidence:  '',
            range:     { start: excerptEnd, end: body.length }
        })]
        : [];
    if(cutIndex !== undefined && cutIndex < body.length) {
        findings.push(makeFinding({
            kind:      'past-default-cut',
            field:     'body',
            why:       "Izzy's default view ends at this point. The text after it is outside that view and was never given to the classifier; it is read only if the full-body file is opened.",
            heuristic: false,
            evidence:  '',
            range:     { start: cutIndex, end: body.length }
        }));
    }
    return findings;
}
