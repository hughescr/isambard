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
