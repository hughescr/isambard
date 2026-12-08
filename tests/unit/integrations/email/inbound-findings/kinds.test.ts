import { describe, test, expect } from 'bun:test';
import { KIND_NOUNS, makeFinding } from '@/integrations/email/inbound-findings/kinds';
import type { FindingKind } from '@/integrations/email/inbound-findings/types';

describe('KIND_NOUNS', () => {
    test('names every kind with a singular and a plural noun phrase', () => {
        expect(KIND_NOUNS).toEqual({
            'invisible-character': { one: 'run of invisible characters',   many: 'runs of invisible characters' },
            'bidi-control':        { one: 'run of bidi controls',          many: 'runs of bidi controls' },
            'control-character':   { one: 'run of control characters',     many: 'runs of control characters' },
            'tag-character':       { one: 'run of tag characters',         many: 'runs of tag characters' },
            'mixed-script':        { one: 'mixed-script word',             many: 'mixed-script words' },
            'link-mismatch':       { one: 'suspicious link',               many: 'suspicious links' },
            injection:             { one: 'injection phrase',              many: 'injection phrases' },
            attachment:            { one: 'suspicious attachment',         many: 'suspicious attachments' },
            'analysis-incomplete': { one: 'unchecked part',                many: 'unchecked parts' },
            'past-card-excerpt':   { one: 'part past the card excerpt',    many: 'parts past the card excerpt' },
            'past-default-cut':    { one: 'part past the default cut',     many: 'parts past the default cut' }
        } satisfies Record<FindingKind, { one: string, many: string }>);
    });
});

describe('makeFinding', () => {
    test('takes its label from the kind and leaves the range out when there is none', () => {
        const finding = makeFinding({ kind: 'attachment', field: 'attachment', why: 'Because.', heuristic: false, evidence: 'a.exe' });
        expect(finding).toStrictEqual({ kind: 'attachment', label: 'suspicious attachment', why: 'Because.', heuristic: false, field: 'attachment', evidence: 'a.exe' });
    });

    test('carries a range when given one', () => {
        const finding = makeFinding({ kind: 'injection', field: 'body', why: 'Because.', heuristic: true, evidence: 'x', range: { start: 3, end: 4 } });
        expect(finding).toStrictEqual({ kind: 'injection', label: 'injection phrase', why: 'Because.', heuristic: true, field: 'body', range: { start: 3, end: 4 }, evidence: 'x' });
    });
});
