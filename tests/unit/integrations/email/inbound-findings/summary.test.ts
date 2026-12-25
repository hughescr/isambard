import { describe, test, expect } from 'bun:test';
import { findingsSummary } from '@/integrations/email/inbound-findings/summary';
import type { Finding, FindingKind } from '@/integrations/email/inbound-findings/types';

function summaryOf(kinds: FindingKind[], cutIndex?: number): string {
    return findingsSummary({ findings: kinds.map((kind): Finding => ({ kind, field: 'body', why: 'Because.', evidence: 'x' })), cutIndex });
}

const CONTINUES = " · body continues past Izzy's default view";

describe('findingsSummary', () => {
    test('says so when there are no findings', () => {
        expect(summaryOf([])).toBe('No findings');
    });

    test('one finding is "1 finding" with a singular noun', () => {
        expect(summaryOf(['link-mismatch'])).toBe('1 finding: 1 suspicious link');
    });

    test('counts findings of a kind and uses the plural noun', () => {
        expect(summaryOf(['invisible-character', 'link-mismatch', 'invisible-character'])).toBe('3 findings: 1 suspicious link, 2 runs of invisible characters');
    });

    test('lists kinds in a fixed priority order, not in order of appearance', () => {
        expect(summaryOf(['analysis-incomplete', 'mixed-script', 'control-character', 'invisible-character', 'tag-character', 'bidi-control', 'attachment', 'link-mismatch', 'injection'])).toBe(
            '9 findings: 1 injection phrase, 1 suspicious link, 1 suspicious attachment, 1 run of bidi controls, 1 run of tag characters, '
            + '1 run of invisible characters, 1 run of control characters, 1 mixed-script word, 1 unchecked part'
        );
    });

    test('the order does not depend on the order of the findings', () => {
        const kinds: FindingKind[] = ['link-mismatch', 'injection', 'link-mismatch', 'injection', 'attachment'];
        expect(summaryOf(kinds)).toBe('5 findings: 2 injection phrases, 2 suspicious links, 1 suspicious attachment');
        expect(summaryOf(kinds.toReversed())).toBe('5 findings: 2 injection phrases, 2 suspicious links, 1 suspicious attachment');
    });

    test('plural nouns for the kinds that are runs and for the other kinds', () => {
        expect(summaryOf(['bidi-control', 'bidi-control', 'control-character', 'control-character', 'tag-character', 'tag-character', 'mixed-script', 'mixed-script', 'analysis-incomplete', 'analysis-incomplete'])).toBe(
            '10 findings: 2 runs of bidi controls, 2 runs of tag characters, 2 runs of control characters, 2 mixed-script words, 2 unchecked parts'
        );
    });

    test('a cut body adds a notice after the findings, which is not counted', () => {
        expect(summaryOf(['injection'], 5)).toBe(`1 finding: 1 injection phrase${CONTINUES}`);
    });

    test('a cut body with no findings still says "No findings", and that it continues', () => {
        expect(summaryOf([], 5)).toBe(`No findings${CONTINUES}`);
    });

    test('a body cut at its very start is a cut body', () => {
        expect(summaryOf([], 0)).toBe(`No findings${CONTINUES}`);
    });
});
