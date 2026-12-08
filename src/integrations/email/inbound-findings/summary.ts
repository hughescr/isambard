import { KIND_NOUNS } from './kinds';
import type { Finding, FindingKind } from './types';

/** The order kinds are listed in, most serious first. The two position kinds are not listed: they are informational. */
const KIND_PRIORITY: readonly FindingKind[] = [
    'injection', 'link-mismatch', 'attachment', 'bidi-control', 'tag-character', 'invisible-character', 'control-character', 'mixed-script', 'analysis-incomplete'
];

const CONTINUES_NOTE = " · body continues past Izzy's default view";

/**
 * One line for the Discord card: `No findings`, or the total and a count per kind in a fixed
 * priority order, e.g. `3 findings: 2 runs of invisible characters, 1 suspicious link`. The two
 * position kinds are not findings about the text: they are left out of the count and the list, and
 * a default-cut one adds ` · body continues past Izzy's default view`.
 */
export function findingsSummary(findings: Finding[]): string {
    const note = findings.some(({ kind }) => kind === 'past-default-cut') ? CONTINUES_NOTE : '';
    const counts = new Map<FindingKind, number>();
    for(const { kind } of findings) {
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const listed = KIND_PRIORITY.filter(kind => counts.has(kind));
    if(listed.length === 0) {
        return `No findings${note}`;
    }
    const total = listed.reduce((sum, kind) => sum + counts.get(kind)!, 0);
    const parts = listed.map((kind) => {
        const count = counts.get(kind)!;
        return `${count} ${count === 1 ? KIND_NOUNS[kind].one : KIND_NOUNS[kind].many}`;
    });
    return `${total} finding${total === 1 ? '' : 's'}: ${parts.join(', ')}${note}`;
}
