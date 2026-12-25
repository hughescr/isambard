import { FINDING_KINDS } from './kinds';
import type { Finding } from './types';

const CONTINUES_NOTE = " · body continues past Izzy's default view";

/**
 * One line for the Discord card: `No findings`, or the total and a count per kind in a fixed
 * priority order, e.g. `3 findings: 1 suspicious link, 2 runs of invisible characters`. A body
 * that was cut (`cutIndex` is set) adds ` · body continues past Izzy's default view`, which is a
 * notice and not a finding: it is never counted.
 */
export function findingsSummary({ findings, cutIndex }: { findings: readonly Finding[], cutIndex?: number }): string {
    const note = cutIndex === undefined ? '' : CONTINUES_NOTE;
    if(findings.length === 0) {
        return `No findings${note}`;
    }
    const byKind = Map.groupBy(findings, ({ kind }): string => kind);
    const parts = Object.entries(FINDING_KINDS).flatMap(([kind, { one, many }]) => {
        const count = byKind.get(kind)?.length;
        return count === undefined ? [] : [`${count} ${count === 1 ? one : many}`];
    });
    return `${findings.length} finding${findings.length === 1 ? '' : 's'}: ${parts.join(', ')}${note}`;
}
