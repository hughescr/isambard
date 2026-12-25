import { describe, test, expect } from 'bun:test';
import { FINDING_KINDS, rangeIn } from '@/integrations/email/inbound-findings/kinds';

describe('FINDING_KINDS', () => {
    test('gives every kind its singular and plural noun phrase and whether it is a guess', () => {
        expect(FINDING_KINDS).toStrictEqual({
            'invisible-character': { one: 'run of invisible characters', many: 'runs of invisible characters', heuristic: false },
            'bidi-control':        { one: 'run of bidi controls',        many: 'runs of bidi controls',        heuristic: false },
            'control-character':   { one: 'run of control characters',   many: 'runs of control characters',   heuristic: false },
            'tag-character':       { one: 'run of tag characters',       many: 'runs of tag characters',       heuristic: false },
            'mixed-script':        { one: 'mixed-script word',           many: 'mixed-script words',           heuristic: true },
            'link-mismatch':       { one: 'suspicious link',             many: 'suspicious links',             heuristic: true },
            injection:             { one: 'injection phrase',            many: 'injection phrases',            heuristic: true },
            attachment:            { one: 'suspicious attachment',       many: 'suspicious attachments',       heuristic: false },
            'analysis-incomplete': { one: 'unchecked part',              many: 'unchecked parts',              heuristic: false }
        });
    });
});

describe('rangeIn', () => {
    test('is the range for the body', () => {
        expect(rangeIn('body', 3, 4)).toStrictEqual({ range: { start: 3, end: 4 } });
    });

    test.each(['subject', 'from', 'attachment'] as const)('is nothing for the %s field', (field) => {
        expect(rangeIn(field, 3, 4)).toStrictEqual({});
    });
});
