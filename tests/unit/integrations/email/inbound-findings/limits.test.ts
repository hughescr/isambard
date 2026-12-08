import { describe, test, expect } from 'bun:test';
import { createFindingCap, MAX_FINDINGS_PER_KIND } from '@/integrations/email/inbound-findings/limits';

describe('MAX_FINDINGS_PER_KIND', () => {
    test('is 500', () => {
        expect(MAX_FINDINGS_PER_KIND).toBe(500);
    });
});

describe('createFindingCap', () => {
    test('admits the first 500 of a kind and refuses the 501st', () => {
        const cap = createFindingCap();
        const results = Array.from({ length: 501 }, (_unused, index) => cap.admit('injection', index, index + 1));
        expect(results.slice(0, 500).every(Boolean)).toBe(true);
        expect(results[500]).toBe(false);
    });

    test('keeps counting separately for each kind, so a flood of one kind cannot displace another', () => {
        const cap = createFindingCap();
        for(let index = 0; index < 600; index++) {
            cap.admit('invisible-character', index, index + 1);
        }
        expect(cap.admit('injection', 0, 1)).toBe(true);
        expect(cap.admit('invisible-character', 700, 701)).toBe(false);
    });

    test('has no notices when nothing was refused, even at exactly 500', () => {
        const cap = createFindingCap();
        for(let index = 0; index < 500; index++) {
            cap.admit('injection', index, index + 1);
        }
        expect(cap.notices('body')).toEqual([]);
    });

    test('a refused body finding gives one notice with the count and the span of the refused ones', () => {
        const cap = createFindingCap();
        for(let index = 0; index < 500; index++) {
            cap.admit('invisible-character', index * 2, index * 2 + 1);
        }
        cap.admit('invisible-character', 1000, 1001);
        cap.admit('invisible-character', 1100, 1120);
        cap.admit('invisible-character', 1050, 1060);
        const notices = cap.notices('body');
        expect(notices).toStrictEqual([{
            kind:      'analysis-incomplete',
            label:     'unchecked part',
            why:       'Only the first 500 runs of invisible characters are listed. 3 more runs of invisible characters were not listed.',
            heuristic: false,
            field:     'body',
            range:     { start: 1000, end: 1120 },
            evidence:  ''
        }]);
    });

    test('says "was" and the singular noun for exactly one refused finding', () => {
        const cap = createFindingCap();
        for(let index = 0; index < 501; index++) {
            cap.admit('injection', index, index + 1);
        }
        expect(cap.notices('body')[0].why).toBe('Only the first 500 injection phrases are listed. 1 more injection phrase was not listed.');
        expect(cap.notices('body')[0].range).toEqual({ start: 500, end: 501 });
    });

    test('a notice for a field other than the body has no range', () => {
        const cap = createFindingCap();
        for(let index = 0; index < 501; index++) {
            cap.admit('mixed-script', index, index + 1);
        }
        const [notice] = cap.notices('subject');
        expect(notice).toStrictEqual({
            kind:      'analysis-incomplete',
            label:     'unchecked part',
            why:       'Only the first 500 mixed-script words are listed. 1 more mixed-script word was not listed.',
            heuristic: false,
            field:     'subject',
            evidence:  ''
        });
    });

    test('one notice per capped kind, in the order the kinds were first refused', () => {
        const cap = createFindingCap();
        for(let index = 0; index < 501; index++) {
            cap.admit('tag-character', index, index + 1);
        }
        for(let index = 0; index < 502; index++) {
            cap.admit('bidi-control', index, index + 1);
        }
        expect(cap.notices('body').map(notice => notice.why)).toEqual([
            'Only the first 500 runs of tag characters are listed. 1 more run of tag characters was not listed.',
            'Only the first 500 runs of bidi controls are listed. 2 more runs of bidi controls were not listed.'
        ]);
    });
});
