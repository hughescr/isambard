import { describe, test, expect } from 'bun:test';
import { makeFinding } from '@/integrations/email/inbound-findings/kinds';
import { findingsSummary } from '@/integrations/email/inbound-findings/summary';
import type { Finding, FindingKind } from '@/integrations/email/inbound-findings/types';

function finding(kind: FindingKind): Finding {
    return makeFinding({ kind, field: 'body', why: 'Because.', heuristic: false, evidence: 'x' });
}

const CONTINUES = " · body continues past Izzy's default view";

describe('findingsSummary', () => {
    test('says so when there are no findings', () => {
        expect(findingsSummary([])).toBe('No findings');
    });

    test('one finding is "1 finding" with a singular noun', () => {
        expect(findingsSummary([finding('link-mismatch')])).toBe('1 finding: 1 suspicious link');
    });

    test('counts findings of a kind and uses the plural noun', () => {
        const findings = [finding('invisible-character'), finding('link-mismatch'), finding('invisible-character')];
        expect(findingsSummary(findings)).toBe('3 findings: 1 suspicious link, 2 runs of invisible characters');
    });

    test('lists kinds in a fixed priority order, not in order of appearance', () => {
        const findings = [
            finding('analysis-incomplete'), finding('mixed-script'), finding('control-character'), finding('invisible-character'), finding('tag-character'),
            finding('bidi-control'), finding('attachment'), finding('link-mismatch'), finding('injection')
        ];
        expect(findingsSummary(findings)).toBe(
            '9 findings: 1 injection phrase, 1 suspicious link, 1 suspicious attachment, 1 run of bidi controls, 1 run of tag characters, '
            + '1 run of invisible characters, 1 run of control characters, 1 mixed-script word, 1 unchecked part'
        );
    });

    test('the order does not depend on the order of the findings', () => {
        const findings = [finding('link-mismatch'), finding('injection'), finding('link-mismatch'), finding('injection'), finding('attachment')];
        expect(findingsSummary(findings)).toBe('5 findings: 2 injection phrases, 2 suspicious links, 1 suspicious attachment');
        expect(findingsSummary(findings.toReversed())).toBe('5 findings: 2 injection phrases, 2 suspicious links, 1 suspicious attachment');
    });

    test('plural nouns for the four kinds that are runs and for the other kinds', () => {
        const kinds: FindingKind[] = ['bidi-control', 'bidi-control', 'control-character', 'control-character', 'tag-character', 'tag-character', 'mixed-script', 'mixed-script', 'analysis-incomplete', 'analysis-incomplete'];
        expect(findingsSummary(kinds.map(kind => finding(kind)))).toBe(
            '10 findings: 2 runs of bidi controls, 2 runs of tag characters, 2 runs of control characters, 2 mixed-script words, 2 unchecked parts'
        );
    });

    test('a single kind with one finding of each other kind reads each noun', () => {
        const kinds: FindingKind[] = ['bidi-control', 'control-character', 'tag-character', 'mixed-script'];
        expect(findingsSummary(kinds.map(kind => finding(kind)))).toBe('4 findings: 1 run of bidi controls, 1 run of tag characters, 1 run of control characters, 1 mixed-script word');
    });

    test('the two position kinds are informational: not counted and not listed', () => {
        const findings = [finding('past-card-excerpt'), finding('injection'), finding('past-default-cut')];
        expect(findingsSummary(findings)).toBe(`1 finding: 1 injection phrase${CONTINUES}`);
    });

    test('with only the card-excerpt position finding the summary is "No findings"', () => {
        expect(findingsSummary([finding('past-card-excerpt'), finding('past-card-excerpt')])).toBe('No findings');
    });

    test('with only the default-cut position finding the summary says the body continues', () => {
        expect(findingsSummary([finding('past-default-cut')])).toBe(`No findings${CONTINUES}`);
        expect(findingsSummary([finding('past-card-excerpt'), finding('past-default-cut')])).toBe(`No findings${CONTINUES}`);
    });

    test('the continues note comes once, however many default-cut findings there are', () => {
        expect(findingsSummary([finding('past-default-cut'), finding('past-default-cut'), finding('attachment')])).toBe(`1 finding: 1 suspicious attachment${CONTINUES}`);
    });
});
