import { describe, test, expect } from 'bun:test';
import { messageBody } from '@/integrations/email/body-text';
import { analyzeInboundEmail } from '@/integrations/email/inbound-review';
import type { WildDuckEmailMetadata } from '@/integrations/email/wildduck-client';

const ZWSP = '\u{200B}';

function email(overrides: Partial<WildDuckEmailMetadata> = {}): WildDuckEmailMetadata {
    return {
        uid:            7,
        messageId:      '<m@example.com>',
        from:           { name: 'Sam Smith', address: 'sam@example.com' },
        to:             [{ address: 'izzy@example.com' }],
        cc:             [],
        subject:        'Invoice',
        date:           new Date('2026-03-04T05:06:07.000Z'),
        bodyText:       'Hello',
        hasAttachments: false,
        headers:        {},
        attachments:    [],
        attachmentMeta: [],
        ...overrides,
    };
}

describe('analyzeInboundEmail', () => {
    test('an ordinary uncut email reads its own body, with no cut and no findings', () => {
        expect(analyzeInboundEmail(email())).toEqual({ body: 'Hello', cutIndex: undefined, excerptEnd: 5, findings: [] });
    });

    test('a cut email reads the whole text, with the cut index of the kept text', () => {
        const cut = messageBody('abcdefghij', undefined, 4);
        const result = analyzeInboundEmail(email({ ...cut }));

        expect(result.body).toBe('abcdefghij');
        expect(result.cutIndex).toBe(4);
        expect(result.findings.map(finding => [finding.kind, finding.range])).toEqual([
            ['past-card-excerpt', { start: 4, end: 10 }],
            ['past-default-cut', { start: 4, end: 10 }],
        ]);
    });

    test('the excerpt ends where the Discord card cuts the cut body text', () => {
        const long = 'x'.repeat(600);
        const result = analyzeInboundEmail(email({ bodyText: long }));

        expect(result.excerptEnd).toBe(497);
        expect(result.findings.map(finding => [finding.kind, finding.range])).toEqual([['past-card-excerpt', { start: 497, end: 600 }]]);
    });

    test('the excerpt of a cut body stops at the cut, never inside the generated truncation notice', () => {
        const full = `${'y'.repeat(300)}${'z'.repeat(5000)}`;
        const cut = messageBody(full, undefined, 300);
        const result = analyzeInboundEmail(email({ ...cut }));

        expect(cut.bodyText.length).toBeLessThan(500);
        expect(result.cutIndex).toBe(300);
        expect(result.excerptEnd).toBe(300);
        expect(result.body).toBe(full);
    });

    test('the excerpt of a cut body ends where the card cuts it when that is before the cut', () => {
        const full = `${'y'.repeat(900)}${'z'.repeat(5000)}`;
        const cut = messageBody(full, undefined, 800);
        const result = analyzeInboundEmail(email({ ...cut }));

        expect(result.cutIndex).toBe(800);
        expect(result.excerptEnd).toBe(497);
    });

    test('the excerpt of a body cut exactly where the card cuts it ends at that one place', () => {
        const full = `${'y'.repeat(497)}${'z'.repeat(5000)}`;
        const result = analyzeInboundEmail(email({ ...messageBody(full, undefined, 497) }));

        expect(result.cutIndex).toBe(497);
        expect(result.excerptEnd).toBe(497);
    });

    describe('what follows the body in the text Izzy gets', () => {
        const BOM = '\u{FEFF}';
        const attachmentMeta = [{ id: 'ATT00001', filename: 'report.pdf', contentType: 'application/pdf', sizeKb: 1 }];

        test('trailing whitespace and U+FEFF are gone when nothing follows the body, as the tool trims its whole answer', () => {
            const result = analyzeInboundEmail(email({ bodyText: `Hello \n\t${BOM}\u{00A0}\u{2028}` }));

            expect(result.body).toBe('Hello');
            expect(result.findings).toEqual([]);
        });

        test('leading whitespace is kept, since the header lines come before it', () => {
            expect(analyzeInboundEmail(email({ bodyText: `${BOM} Hello` })).body).toBe(`${BOM} Hello`);
        });

        test('trailing whitespace and U+FEFF are kept when an attachment line follows the body', () => {
            const bodyText = `Hello \n${BOM}`;
            const result = analyzeInboundEmail(email({ bodyText, attachmentMeta }));

            expect(result.body).toBe(bodyText);
            expect(result.findings.map(finding => finding.kind)).toEqual(['invisible-character']);
        });

        test('the body of a cut email is the whole text as it is, since the full-body line follows the body', () => {
            const full = `abcdefghij${BOM} \n`;
            const result = analyzeInboundEmail(email({ ...messageBody(full, undefined, 4) }));

            expect(result.body).toBe(full);
        });
    });

    test('finds characters in the subject, the sender name and the attachment names and types', () => {
        const result = analyzeInboundEmail(email({
            subject:        `Hi${ZWSP}`,
            from:           { name: `Sam${ZWSP}`, address: 'sam@example.com' },
            attachmentMeta: [{ id: 'ATT00001', filename: 'invoice.pdf.exe', contentType: 'application/pdf', sizeKb: 1 }],
        }));

        expect(result.findings.map(finding => [finding.field, finding.kind])).toEqual([
            ['subject', 'invisible-character'],
            ['from', 'invisible-character'],
            ['attachment', 'attachment'],
        ]);
    });

    test('a sender with no display name has no from findings', () => {
        const result = analyzeInboundEmail(email({ from: { address: 'sam@example.com' } }));

        expect(result.findings).toEqual([]);
    });
});
