import { describe, test, expect } from 'bun:test';
import { formatEmailContentLines, type EmailContentParts } from '@/integrations/email/email-content-lines';

const EMAIL: EmailContentParts = {
    from:     { name: 'Ann Example', address: 'ann@example.com' },
    to:       [{ address: 'craig@example.com' }, { name: 'Bob', address: 'bob@example.com' }],
    cc:       [],
    subject:  'Lunch plans',
    date:     new Date('2026-03-04T05:06:07.000Z'),
    bodyText: 'Hello,\nsee you at noon.',
};

describe('formatEmailContentLines', () => {
    test('is the header lines, a blank line and the body, one line per entry', () => {
        expect(formatEmailContentLines(EMAIL)).toEqual([
            'From: Ann Example <ann@example.com>',
            'To: craig@example.com, Bob <bob@example.com>',
            'Subject: Lunch plans',
            'Date: 2026-03-04T05:06:07.000Z',
            '',
            'Hello,\nsee you at noon.',
        ]);
    });

    test('adds a Cc line, between To and Subject, listing every Cc address', () => {
        const lines = formatEmailContentLines({ ...EMAIL, cc: [{ address: 'x@example.com' }, { name: 'Yvonne', address: 'y@example.com' }] });
        expect(lines).toEqual([
            'From: Ann Example <ann@example.com>',
            'To: craig@example.com, Bob <bob@example.com>',
            'Cc: x@example.com, Yvonne <y@example.com>',
            'Subject: Lunch plans',
            'Date: 2026-03-04T05:06:07.000Z',
            '',
            'Hello,\nsee you at noon.',
        ]);
    });

    test('adds a Cc line for a single Cc address', () => {
        expect(formatEmailContentLines({ ...EMAIL, cc: [{ address: 'x@example.com' }] })).toContain('Cc: x@example.com');
    });

    test('leaves out the Cc line when there is no Cc address', () => {
        expect(formatEmailContentLines(EMAIL).some(line => line.startsWith('Cc:'))).toBe(false);
    });

    test('puts the full-body line right after the body', () => {
        const lines = formatEmailContentLines(EMAIL, { fullBodyLine: 'Full text: /tmp/x.txt (99 bytes)' });
        expect(lines.slice(-2)).toEqual(['Hello,\nsee you at noon.', 'Full text: /tmp/x.txt (99 bytes)']);
        expect(lines).toHaveLength(7);
    });

    test('keeps an empty full-body line, which is not the same as none', () => {
        expect(formatEmailContentLines(EMAIL, { fullBodyLine: '' })).toHaveLength(7);
    });

    test('adds an Attachments heading, led by a line break, before the attachment lines', () => {
        const lines = formatEmailContentLines(EMAIL, { attachmentLines: ['- a.pdf (1 KB): /tmp/a.pdf', '- b.png (2 KB): /tmp/b.png'] });
        expect(lines.slice(5)).toEqual(['Hello,\nsee you at noon.', '\nAttachments:', '- a.pdf (1 KB): /tmp/a.pdf', '- b.png (2 KB): /tmp/b.png']);
    });

    test('adds the attachment lines for a single attachment', () => {
        expect(formatEmailContentLines(EMAIL, { attachmentLines: ['- a.pdf'] }).slice(-2)).toEqual(['\nAttachments:', '- a.pdf']);
    });

    test('leaves out the Attachments heading when there are no attachment lines', () => {
        expect(formatEmailContentLines(EMAIL, { attachmentLines: [] })).toHaveLength(6);
    });

    test('puts the full-body line before the attachments', () => {
        const lines = formatEmailContentLines(EMAIL, { fullBodyLine: 'FULL', attachmentLines: ['- a.pdf'] });
        expect(lines.slice(5)).toEqual(['Hello,\nsee you at noon.', 'FULL', '\nAttachments:', '- a.pdf']);
    });

    test('shows an address without an email, and no sender, as the shared display text does', () => {
        const lines = formatEmailContentLines({ ...EMAIL, from: { address: 'solo@example.com' }, to: [] });
        expect(lines.slice(0, 2)).toEqual(['From: solo@example.com', 'To: ']);
    });
});
