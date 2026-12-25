import { describe, test, expect } from 'bun:test';
import { withPosition } from '@/integrations/email/inbound-findings/position';
import type { Finding } from '@/integrations/email/inbound-findings/types';

function bodyFinding(start: number, end: number): Finding {
    return { kind: 'injection', field: 'body', why: 'Because.', evidence: 'x', range: { start, end } };
}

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
        const subject: Finding = { kind: 'injection', field: 'subject', why: 'Because.', evidence: 'x' };
        expect(withPosition(subject, 3, 1)).toStrictEqual(subject);
        expect(withPosition(subject, 3, 1)).not.toHaveProperty('cut');
        expect(withPosition(subject, 3, 1)).not.toHaveProperty('pastCardExcerpt');
    });
});
