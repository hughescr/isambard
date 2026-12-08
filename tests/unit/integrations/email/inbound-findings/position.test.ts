import { describe, test, expect } from 'bun:test';
import { makeFinding } from '@/integrations/email/inbound-findings/kinds';
import { positionFindings, withPosition } from '@/integrations/email/inbound-findings/position';
import type { Finding } from '@/integrations/email/inbound-findings/types';

const WELL_FORMED_WHY = /^[A-Z].{39,}\.$/s;

function bodyFinding(start: number, end: number): Finding {
    return makeFinding({ kind: 'injection', field: 'body', why: 'Because.', heuristic: true, evidence: 'x', range: { start, end } });
}

describe('positionFindings', () => {
    test('no findings when the body was not cut and fits in the excerpt', () => {
        expect(positionFindings({ body: 'abcde', excerptEnd: 5 })).toEqual([]);
        expect(positionFindings({ body: '', excerptEnd: 0 })).toEqual([]);
    });

    test('a body longer than the excerpt has a past-card-excerpt finding for the rest', () => {
        const findings = positionFindings({ body: 'abcdef', excerptEnd: 5 });
        expect(findings).toStrictEqual([{
            kind:      'past-card-excerpt',
            label:     'part past the card excerpt',
            why:       findings[0].why,
            heuristic: false,
            field:     'body',
            range:     { start: 5, end: 6 },
            evidence:  ''
        }]);
        expect(findings[0].why).toBe('This part of the body is not included in the Discord card excerpt.');
    });

    test('a body exactly as long as the excerpt has none', () => {
        expect(positionFindings({ body: 'abcde', excerptEnd: 5 })).toEqual([]);
    });

    test('a cut body has a past-default-cut finding for the text outside Izzy\'s default view', () => {
        const findings = positionFindings({ body: 'a'.repeat(1000), cutIndex: 400, excerptEnd: 1000 });
        expect(findings).toStrictEqual([{
            kind:      'past-default-cut',
            label:     'part past the default cut',
            why:       findings[0].why,
            heuristic: false,
            field:     'body',
            range:     { start: 400, end: 1000 },
            evidence:  ''
        }]);
        expect(findings[0].why).toBe(
            "Izzy's default view ends at this point. The text after it is outside that view and was never given to the classifier; it is read only if the full-body file is opened."
        );
    });

    test('the default-cut wording states no character count', () => {
        const [finding] = positionFindings({ body: 'abc', cutIndex: 2, excerptEnd: 3 });
        expect(finding.why).not.toMatch(/\d/);
        expect(finding.why).toMatch(WELL_FORMED_WHY);
    });

    test('a cut at the very end leaves nothing for the classifier to have missed', () => {
        expect(positionFindings({ body: 'abc', cutIndex: 3, excerptEnd: 3 })).toEqual([]);
    });

    test('both findings, excerpt first, when the body is long and cut', () => {
        const findings = positionFindings({ body: 'a'.repeat(900), cutIndex: 700, excerptEnd: 500 });
        expect(findings.map(f => ({ kind: f.kind, range: f.range }))).toEqual([
            { kind: 'past-card-excerpt', range: { start: 500, end: 900 } },
            { kind: 'past-default-cut',  range: { start: 700, end: 900 } }
        ]);
    });

    test('a cut before the card excerpt ends still gets both findings', () => {
        const findings = positionFindings({ body: 'a'.repeat(900), cutIndex: 100, excerptEnd: 500 });
        expect(findings.map(f => f.kind)).toEqual(['past-card-excerpt', 'past-default-cut']);
    });
});

describe('withPosition', () => {
    test.each([
        ['wholly above the cut', 0, 5, 'above'],
        ['ending at the cut', 3, 10, 'above'],
        ['starting at the cut', 10, 12, 'below'],
        ['wholly below the cut', 11, 20, 'below'],
        ['straddling the cut', 9, 11, 'straddles'],
        ['starting one before the cut and ending one after', 9, 11, 'straddles'],
        ['covering the cut exactly from before to after', 0, 100, 'straddles']
    ] as const)('a range %s is %s', (_name, start, end, cut) => {
        expect(withPosition(bodyFinding(start, end), 10, 1000).cut).toBe(cut);
    });

    test('no cut property when the body was not cut', () => {
        expect(withPosition(bodyFinding(0, 5), undefined, 1000)).not.toHaveProperty('cut');
    });

    test('a cut at zero puts everything below it', () => {
        expect(withPosition(bodyFinding(0, 5), 0, 1000).cut).toBe('below');
    });

    test.each([
        ['before the excerpt end', 9, false],
        ['at the excerpt end', 10, true],
        ['past the excerpt end', 11, true],
        ['at the start', 0, false]
    ] as const)('a range starting %s: pastCardExcerpt is %s', (_name, start, expected) => {
        expect(withPosition(bodyFinding(start, start + 1), undefined, 10).pastCardExcerpt).toBe(expected);
    });

    test('keeps everything else about the finding', () => {
        const original = bodyFinding(2, 4);
        expect(withPosition(original, 3, 1)).toStrictEqual({ ...original, cut: 'straddles', pastCardExcerpt: true });
        expect(original).toStrictEqual(bodyFinding(2, 4));
    });

    test('a finding without a range is returned unchanged', () => {
        const subject = makeFinding({ kind: 'injection', field: 'subject', why: 'Because.', heuristic: true, evidence: 'x' });
        expect(withPosition(subject, 3, 1)).toStrictEqual(subject);
        expect(withPosition(subject, 3, 1)).not.toHaveProperty('cut');
        expect(withPosition(subject, 3, 1)).not.toHaveProperty('pastCardExcerpt');
    });
});
