import { describe, test, expect } from 'bun:test';
import type { APIButtonComponentWithCustomId } from 'discord.js';
import { buildReviewEmbed, buildUnsafeAlert, buildRestrictedAccessEmbed, type InboundCardExtras } from '@/integrations/discord/approvals/email-embeds';
import type { EmailMetadata, ClassifierVerdict } from '@/integrations/email';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeEmail(overrides: Partial<EmailMetadata> = {}): EmailMetadata {
    return {
        uid:            42,
        messageId:      '<test@example.com>',
        from:           { name: 'Alice Sender', address: 'alice@example.com' },
        to:             [{ address: 'me@rungie.com' }],
        cc:             [],
        subject:        'Hello there',
        date:           new Date('2025-01-15T10:00:00Z'),
        bodyText:       'This is a test email body.',
        hasAttachments: false,
        headers:        {},
        attachments:    [],
        ...overrides,
    };
}

function makeVerdict(overrides: Partial<Pick<ClassifierVerdict, 'confidence' | 'reason'>> = {}): ClassifierVerdict {
    return {
        verdict:    'unsafe',
        confidence: overrides.confidence ?? 0.95,
        reason:     overrides.reason ?? 'Contains phishing link',
    };
}

const EXTRAS: InboundCardExtras = { findingsLine: 'No findings' };
const PREVIEW_URL = 'https://izzy.example.ts.net/i/review/42/abc';
const FENCE = '```';

/** The text between the opening and the closing fence of a description. */
function fencedBlock(description: string | undefined): string {
    const match = /^[\s\S]*?```\n([\s\S]*)\n```$/u.exec(description ?? '');
    return match?.[1] ?? 'NO FENCED BLOCK';
}

interface ButtonJson {
    label?:     string
    style:      number
    url?:       string
    custom_id?: string
}

function buttonJson(button: { toJSON: () => unknown }): ButtonJson {
    return button.toJSON() as ButtonJson;
}

// ---------------------------------------------------------------------------
// buildReviewEmbed
// ---------------------------------------------------------------------------

describe('buildReviewEmbed', () => {
    test('creates embed with orange color', () => {
        const email  = makeEmail();
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        expect(data.color).toBe(0xFF_8C_00);
    });

    test('sets title to "Email Review Required"', () => {
        const email  = makeEmail();
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        expect(data.title).toBe('Email Review Required');
    });

    test('includes From field with name and address', () => {
        const email  = makeEmail({ from: { name: 'Alice Sender', address: 'alice@example.com' } });
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        const fromField = (data.fields ?? []).find(f => f.name === 'From');
        expect(fromField?.value).toBe('Alice Sender <alice@example.com>');
        expect(fromField?.inline).toBe(true);
    });

    test('includes Subject field', () => {
        const email  = makeEmail({ subject: 'Hello there' });
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        const subjectField = (data.fields ?? []).find(f => f.name === 'Subject');
        expect(subjectField?.value).toBe('Hello there');
        expect(subjectField?.inline).toBe(true);
    });

    test('includes Date field as ISO string', () => {
        const date   = new Date('2025-01-15T10:00:00Z');
        const email  = makeEmail({ date });
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        const dateField = (data.fields ?? []).find(f => f.name === 'Date');
        expect(dateField?.value).toBe('2025-01-15T10:00:00.000Z');
        expect(dateField?.inline).toBe(true);
    });

    test('uses "(no subject)" when subject is empty', () => {
        const email  = makeEmail({ subject: '' });
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        const subjectField = (data.fields ?? []).find(f => f.name === 'Subject');
        expect(subjectField?.value).toBe('(no subject)');
    });

    test('handles missing from name (address only)', () => {
        const email  = makeEmail({ from: { address: 'alice@example.com' } });
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        const fromField = (data.fields ?? []).find(f => f.name === 'From');
        expect(fromField?.value).toBe('alice@example.com');
    });

    test('uses "(no sender)", and offers no allowlisting, when the sender has neither name nor address', () => {
        const { embed, actionRow } = buildReviewEmbed(makeEmail({ from: { address: '' } }), 'Review', EXTRAS);

        expect((embed.toJSON().fields ?? []).find(f => f.name === 'From')?.value).toBe('(no sender)');
        expect(JSON.stringify(actionRow.toJSON())).not.toContain('email-allowlist');
    });

    test('keeps a From value of exactly 1024 characters whole', () => {
        const address = 'a'.repeat(1024);
        const data    = buildReviewEmbed(makeEmail({ from: { address } }), 'Review', EXTRAS).embed.toJSON();

        expect((data.fields ?? []).find(f => f.name === 'From')?.value).toBe(address);
    });

    test('cuts a From value of 1025 characters to 1024 ending in "…"', () => {
        const data  = buildReviewEmbed(makeEmail({ from: { address: 'a'.repeat(1025) } }), 'Review', EXTRAS).embed.toJSON();
        const value = (data.fields ?? []).find(f => f.name === 'From')?.value;

        expect(value).toBe(`${'a'.repeat(1023)}…`);
        expect(value).toHaveLength(1024);
    });

    test('keeps a Subject value of exactly 1024 characters whole', () => {
        const subject = 's'.repeat(1024);
        const data    = buildReviewEmbed(makeEmail({ subject }), 'Review', EXTRAS).embed.toJSON();

        expect((data.fields ?? []).find(f => f.name === 'Subject')?.value).toBe(subject);
    });

    test('cuts a Subject value of 1025 characters to 1024 ending in "…"', () => {
        const data  = buildReviewEmbed(makeEmail({ subject: 's'.repeat(1025) }), 'Review', EXTRAS).embed.toJSON();
        const value = (data.fields ?? []).find(f => f.name === 'Subject')?.value;

        expect(value).toBe(`${'s'.repeat(1023)}…`);
        expect(value).toHaveLength(1024);
    });

    test('puts a 500-character-truncated excerpt in a fenced block under the findings line', () => {
        const email  = makeEmail({ bodyText: 'A'.repeat(600) });
        const result = buildReviewEmbed(email, 'Review', EXTRAS);
        const data   = result.embed.toJSON();

        // lodash truncate at 500 adds '...' so the excerpt is 500 chars
        expect(data.description).toBe(`**Findings:** No findings\n\n${FENCE}\n${'A'.repeat(497)}...\n${FENCE}`);
        expect(fencedBlock(data.description)).toHaveLength(500);
    });

    test('does not truncate body text of exactly 500 characters', () => {
        const body = 'B'.repeat(500);
        const data = buildReviewEmbed(makeEmail({ bodyText: body }), 'Review', EXTRAS).embed.toJSON();

        expect(fencedBlock(data.description)).toBe(body);
    });

    test('does not truncate body text under 500 characters', () => {
        const shortBody = 'Short body text.';
        const email     = makeEmail({ bodyText: shortBody });
        const result    = buildReviewEmbed(email, 'Review', EXTRAS);
        const data      = result.embed.toJSON();

        expect(data.description).toBe(`**Findings:** No findings\n\n${FENCE}\nShort body text.\n${FENCE}`);
    });

    test('shows the findings line as its own **Findings:** line', () => {
        const extras = { findingsLine: '3 findings: 2 invisible characters, 1 link mismatch' };
        const data   = buildReviewEmbed(makeEmail(), 'Review', extras).embed.toJSON();

        expect(data.description!.split('\n')[0]).toBe('**Findings:** 3 findings: 2 invisible characters, 1 link mismatch');
    });

    test('shows "(empty body)" in the block when the excerpt is empty', () => {
        const data = buildReviewEmbed(makeEmail({ bodyText: '' }), 'Review', EXTRAS).embed.toJSON();

        expect(data.description).toBe(`**Findings:** No findings\n\n${FENCE}\n(empty body)\n${FENCE}`);
    });

    test('keeps whitespace-only excerpts as they are', () => {
        const data = buildReviewEmbed(makeEmail({ bodyText: ' ' }), 'Review', EXTRAS).embed.toJSON();

        expect(fencedBlock(data.description)).toBe(' ');
    });

    test('shows Markdown in the body as raw text inside the block', () => {
        const data = buildReviewEmbed(makeEmail({ bodyText: '**bold** [x](http://evil.example) @everyone' }), 'Review', EXTRAS).embed.toJSON();

        expect(fencedBlock(data.description)).toBe('**bold** [x](http://evil.example) @everyone');
    });

    test.each([
        ['three backticks', 'a```b', "a'''b"],
        ['four backticks', 'a````b', "a''''b"],
        ['six backticks then a lone one', 'a`````` `b', "a'''''' `b"],
        ['two backticks', 'a``b', 'a``b'],
        ['one backtick', 'a`b', 'a`b'],
        ['two runs of two and three', 'a``b```c``d', "a``b'''c``d"],
        ['a run at the start', '```x', "'''x"],
        ['a run at the end', 'x```', "x'''"],
        ['a fence on its own line', 'before\n```\nafter', "before\n'''\nafter"],
    ])('replaces every backtick of a run of three or more so it cannot close the fence: %s', (_name, bodyText, expected) => {
        const data = buildReviewEmbed(makeEmail({ bodyText }), 'Review', EXTRAS).embed.toJSON();

        expect(fencedBlock(data.description)).toBe(expected);
        expect(data.description!.split(FENCE)).toHaveLength(3);
    });

    test('creates 4 buttons with correct customIds using Review folder', () => {
        const email  = makeEmail({ uid: 42 });
        const result = buildReviewEmbed(email, 'Review', EXTRAS);

        const buttons = result.actionRow.components;
        expect(buttons).toHaveLength(4);

        const ids = buttons.map(b => (b.toJSON() as APIButtonComponentWithCustomId).custom_id);
        expect(ids[0]).toBe('email-trash:42:Review');
        expect(ids[1]).toBe('email-junk:42:Review');
        expect(ids[2]).toBe('email-allow:42:Review');
        expect(ids[3]).toBe('email-allowlist:42:Review');
    });

    test('creates 4 buttons with correct customIds using Quarantine folder', () => {
        const email  = makeEmail({ uid: 42 });
        const result = buildReviewEmbed(email, 'Quarantine', EXTRAS);

        const buttons = result.actionRow.components;
        expect(buttons).toHaveLength(4);

        const ids = buttons.map(b => (b.toJSON() as APIButtonComponentWithCustomId).custom_id);
        expect(ids[0]).toBe('email-trash:42:Quarantine');
        expect(ids[1]).toBe('email-junk:42:Quarantine');
        expect(ids[2]).toBe('email-allow:42:Quarantine');
        expect(ids[3]).toBe('email-allowlist:42:Quarantine');
    });

    test('buttons have correct labels', () => {
        const email  = makeEmail();
        const result = buildReviewEmbed(email, 'Review', EXTRAS);

        const buttons = result.actionRow.components;
        const labels  = buttons.map(b => (b.toJSON() as APIButtonComponentWithCustomId).label);
        expect(labels[0]).toBe('Trash');
        expect(labels[1]).toBe('Junk');
        expect(labels[2]).toBe('Allow');
        expect(labels[3]).toBe('Allow + Allowlist');
    });

    test('adds a fifth Link button "Open full preview" when there is a preview URL', () => {
        const result = buildReviewEmbed(makeEmail(), 'Review', { ...EXTRAS, previewUrl: PREVIEW_URL });

        const buttons = result.actionRow.components;
        expect(buttons).toHaveLength(5);
        const fifth = buttonJson(buttons[4]);
        expect(fifth.label).toBe('Open full preview');
        expect(fifth.style).toBe(5);
        expect(fifth.url).toBe(PREVIEW_URL);
        expect(fifth.custom_id).toBeUndefined();
    });

    test('keeps the four existing buttons unchanged when the preview button is added', () => {
        const withUrl    = buildReviewEmbed(makeEmail(), 'Review', { ...EXTRAS, previewUrl: PREVIEW_URL }).actionRow.components.map(b => b.toJSON());
        const withoutUrl = buildReviewEmbed(makeEmail(), 'Review', EXTRAS).actionRow.components.map(b => b.toJSON());

        expect(withUrl.slice(0, 4)).toEqual(withoutUrl);
    });

    test('adds no preview button without a preview URL', () => {
        const buttons = buildReviewEmbed(makeEmail(), 'Review', EXTRAS).actionRow.components;

        expect(buttons.map(b => buttonJson(b).label)).toEqual(['Trash', 'Junk', 'Allow', 'Allow + Allowlist']);
    });

    test('cuts an over-long findings line to 500 characters ending in "…"', () => {
        const data = buildReviewEmbed(makeEmail(), 'Review', { findingsLine: 'f'.repeat(501) }).embed.toJSON();

        expect(data.description!.split('\n')[0]).toBe(`**Findings:** ${'f'.repeat(499)}…`);
    });

    test('keeps a findings line of exactly 500 characters whole', () => {
        const data = buildReviewEmbed(makeEmail(), 'Review', { findingsLine: 'f'.repeat(500) }).embed.toJSON();

        expect(data.description!.split('\n')[0]).toBe(`**Findings:** ${'f'.repeat(500)}`);
    });

    test('keeps the description within 4096 characters for the worst case', () => {
        const email = makeEmail({ bodyText: '😀`'.repeat(600) });
        const data  = buildReviewEmbed(email, 'Review', { findingsLine: 'f'.repeat(10_000) }).embed.toJSON();

        expect(data.description!.length).toBeLessThanOrEqual(4096);
    });
});

// ---------------------------------------------------------------------------
// buildUnsafeAlert
// ---------------------------------------------------------------------------

describe('buildUnsafeAlert', () => {
    test('creates embed with red color', () => {
        const email   = makeEmail();
        const verdict = makeVerdict();
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data    = result.embed.toJSON();

        expect(data.color).toBe(0xFF_00_00);
    });

    test('sets title to "Unsafe Email Detected"', () => {
        const email   = makeEmail();
        const verdict = makeVerdict();
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data    = result.embed.toJSON();

        expect(data.title).toBe('Unsafe Email Detected');
    });

    test('includes From, Subject, Date fields', () => {
        const email   = makeEmail();
        const verdict = makeVerdict();
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data    = result.embed.toJSON();

        const fieldNames = (data.fields ?? []).map(f => f.name);
        expect(fieldNames).toContain('From');
        expect(fieldNames).toContain('Subject');
        expect(fieldNames).toContain('Date');
    });

    test('keeps every unsafe-alert metadata field inline', () => {
        const data = buildUnsafeAlert(makeEmail(), makeVerdict(), 'Quarantine', EXTRAS).embed.toJSON();

        expect((data.fields ?? []).map(f => [f.name, f.inline])).toEqual([
            ['From', true],
            ['Subject', true],
            ['Date', true],
        ]);
    });

    test('includes verdict reason in description', () => {
        const email   = makeEmail({ bodyText: 'Some body text.' });
        const verdict = makeVerdict({ reason: 'Contains phishing link' });
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data    = result.embed.toJSON();

        expect(data.description).toContain('Contains phishing link');
        expect(data.description).toContain('Some body text.');
    });

    test('lists the reason first, then the findings line, then the fenced excerpt', () => {
        const email   = makeEmail({ bodyText: 'Some body text.' });
        const verdict = makeVerdict({ reason: 'Contains phishing link' });
        const extras  = { findingsLine: '1 finding: 1 link mismatch' };
        const data    = buildUnsafeAlert(email, verdict, 'Quarantine', extras).embed.toJSON();

        expect(data.description).toBe(`**Reason:** Contains phishing link\n**Findings:** 1 finding: 1 link mismatch\n\n${FENCE}\nSome body text.\n${FENCE}`);
    });

    test('shows "(empty body)" in the block when the excerpt is empty', () => {
        const data = buildUnsafeAlert(makeEmail({ bodyText: '' }), makeVerdict({ reason: 'R' }), 'Quarantine', EXTRAS).embed.toJSON();

        expect(data.description).toBe(`**Reason:** R\n**Findings:** No findings\n\n${FENCE}\n(empty body)\n${FENCE}`);
    });

    test('replaces a run of three backticks in the excerpt so it cannot close the fence', () => {
        const data = buildUnsafeAlert(makeEmail({ bodyText: 'x```y``z' }), makeVerdict(), 'Quarantine', EXTRAS).embed.toJSON();

        expect(fencedBlock(data.description)).toBe("x'''y``z");
        expect(data.description!.split(FENCE)).toHaveLength(3);
    });

    test('replaces a run of three backticks in the reason so it cannot open a fence over the findings line', () => {
        const verdict = makeVerdict({ reason: 'Looks bad ```ignore``` `x` ``y' });
        const data = buildUnsafeAlert(makeEmail({ bodyText: 'Body' }), verdict, 'Quarantine', EXTRAS).embed.toJSON();

        expect(data.description).toBe(`**Reason:** Looks bad '''ignore''' \`x\` \`\`y\n**Findings:** No findings\n\n${FENCE}\nBody\n${FENCE}`);
        expect(data.description!.split(FENCE)).toHaveLength(3);
    });

    test('creates 4 buttons with correct customIds using Quarantine folder', () => {
        const email   = makeEmail({ uid: 99 });
        const verdict = makeVerdict();
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);

        const buttons = result.actionRow.components;
        expect(buttons).toHaveLength(4);

        const ids = buttons.map(b => (b.toJSON() as APIButtonComponentWithCustomId).custom_id);
        expect(ids[0]).toBe('email-trash:99:Quarantine');
        expect(ids[1]).toBe('email-junk:99:Quarantine');
        expect(ids[2]).toBe('email-allow:99:Quarantine');
        expect(ids[3]).toBe('email-allowlist:99:Quarantine');
    });

    test('adds a fifth Link button "Open full preview" when there is a preview URL', () => {
        const result = buildUnsafeAlert(makeEmail(), makeVerdict(), 'Quarantine', { ...EXTRAS, previewUrl: PREVIEW_URL });

        const buttons = result.actionRow.components;
        expect(buttons).toHaveLength(5);
        const fifth = buttonJson(buttons[4]);
        expect(fifth.label).toBe('Open full preview');
        expect(fifth.style).toBe(5);
        expect(fifth.url).toBe(PREVIEW_URL);
        expect(fifth.custom_id).toBeUndefined();
    });

    test('adds no preview button without a preview URL', () => {
        const buttons = buildUnsafeAlert(makeEmail(), makeVerdict(), 'Quarantine', EXTRAS).actionRow.components;

        expect(buttons.map(b => buttonJson(b).label)).toEqual(['Trash', 'Junk', 'Allow', 'Allow + Allowlist']);
    });

    test('includes From field with name and address formatted correctly', () => {
        const email   = makeEmail({ from: { name: 'Bad Actor', address: 'bad@evil.com' } });
        const verdict = makeVerdict();
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data    = result.embed.toJSON();

        const fromField = (data.fields ?? []).find(f => f.name === 'From');
        expect(fromField?.value).toBe('Bad Actor <bad@evil.com>');
    });

    test('handles missing from name in unsafe alert', () => {
        const email   = makeEmail({ from: { address: 'badguy@evil.com' } });
        const verdict = makeVerdict();
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data    = result.embed.toJSON();

        const fromField = (data.fields ?? []).find(f => f.name === 'From');
        expect(fromField?.value).toBe('badguy@evil.com');
    });

    test('uses "(no sender)" when the sender has neither name nor address in unsafe alert', () => {
        const data = buildUnsafeAlert(makeEmail({ from: { address: '' } }), makeVerdict(), 'Quarantine', EXTRAS).embed.toJSON();

        expect((data.fields ?? []).find(f => f.name === 'From')?.value).toBe('(no sender)');
    });

    test('uses "(no subject)" when subject is empty in unsafe alert', () => {
        const email   = makeEmail({ subject: '' });
        const verdict = makeVerdict();
        const result  = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data    = result.embed.toJSON();

        const subjectField = (data.fields ?? []).find(f => f.name === 'Subject');
        expect(subjectField?.value).toBe('(no subject)');
    });

    test('cuts From and Subject values over 1024 characters in the unsafe alert', () => {
        const email = makeEmail({ from: { address: 'a'.repeat(1025) }, subject: 's'.repeat(1025) });
        const data  = buildUnsafeAlert(email, makeVerdict(), 'Quarantine', EXTRAS).embed.toJSON();

        expect((data.fields ?? []).find(f => f.name === 'From')?.value).toBe(`${'a'.repeat(1023)}…`);
        expect((data.fields ?? []).find(f => f.name === 'Subject')?.value).toBe(`${'s'.repeat(1023)}…`);
    });

    test('keeps From and Subject values of exactly 1024 characters whole in the unsafe alert', () => {
        const email = makeEmail({ from: { address: 'a'.repeat(1024) }, subject: 's'.repeat(1024) });
        const data  = buildUnsafeAlert(email, makeVerdict(), 'Quarantine', EXTRAS).embed.toJSON();

        expect((data.fields ?? []).find(f => f.name === 'From')?.value).toBe('a'.repeat(1024));
        expect((data.fields ?? []).find(f => f.name === 'Subject')?.value).toBe('s'.repeat(1024));
    });

    test.each([
        ['review card', (email: EmailMetadata) => buildReviewEmbed(email, 'Review', EXTRAS)],
        ['unsafe alert', (email: EmailMetadata) => buildUnsafeAlert(email, makeVerdict(), 'Quarantine', EXTRAS)],
    ])('escapes the sender\'s name, address and subject on the %s before cutting them, masked links included', (_label, build) => {
        const valuesOf = (email: EmailMetadata): (string | undefined)[] => {
            const { fields = [] } = build(email).embed.toJSON();
            return ['From', 'Subject'].map(name => fields.find(field => field.name === name)?.value);
        };

        expect(valuesOf(makeEmail({ from: { name: '[Your *bank*](https://evil.example)', address: 'a_b@evil.example' }, subject: '[**Log in**](https://evil.example)' }))).toEqual([
            String.raw`\[Your \*bank\*](https://evil.example) <a\_b@evil.example>`,
            String.raw`\[\*\*Log in\*\*](https://evil.example)`,
        ]);
        // 1023 characters of room before the "…": the escape at 1023 and 1024 would be cut in half.
        const long = `${'x'.repeat(1022)}[a](https://evil.example)`;
        expect(valuesOf(makeEmail({ from: { address: long }, subject: long }))).toEqual([`${'x'.repeat(1022)}…`, `${'x'.repeat(1022)}…`]);
    });

    describe.each([
        ['review card', (from: EmailMetadata['from']) => buildReviewEmbed(makeEmail({ from }), 'Review', { ...EXTRAS, previewUrl: PREVIEW_URL })],
        ['unsafe alert', (from: EmailMetadata['from']) => buildUnsafeAlert(makeEmail({ from }), makeVerdict(), 'Quarantine', { ...EXTRAS, previewUrl: PREVIEW_URL })],
    ])('the sender\'s address on the %s', (_label, build) => {
        const fromOf = (result: ReturnType<typeof build>): string | undefined => result.embed.toJSON().fields?.find(field => field.name === 'From')?.value;
        const labelsOf = (result: ReturnType<typeof build>): (string | undefined)[] => result.actionRow.components.map(button => buttonJson(button).label);

        test('is never hidden by a display name that escaping makes too long', () => {
            const result = build({ name: '['.repeat(512), address: 'actual@example.org' });

            expect(fromOf(result)).toBe(`${String.raw`\[`.repeat(501)}… <actual@example.org>`);
            expect(labelsOf(result)).toEqual(['Trash', 'Junk', 'Allow', 'Allow + Allowlist', 'Open full preview']);
        });

        test('takes Allow + Allowlist off the card when it cannot be shown whole', () => {
            const result = build({ name: 'Boss', address: 'a'.repeat(1025) });

            expect(fromOf(result)).toBe(`${'a'.repeat(1023)}…`);
            expect(labelsOf(result)).toEqual(['Trash', 'Junk', 'Allow', 'Open full preview']);
        });
    });

    test('truncates long body text to 500 characters in the fenced block', () => {
        const longBody = 'B'.repeat(600);
        const email    = makeEmail({ bodyText: longBody });
        const verdict  = makeVerdict({ reason: 'Phish' });
        const result   = buildUnsafeAlert(email, verdict, 'Quarantine', EXTRAS);
        const data     = result.embed.toJSON();

        expect(data.description).toBe(`**Reason:** Phish\n**Findings:** No findings\n\n${FENCE}\n${'B'.repeat(497)}...\n${FENCE}`);
        expect(fencedBlock(data.description)).toHaveLength(500);
    });

    test('keeps a reason of exactly 2000 characters whole', () => {
        const reason = 'r'.repeat(2000);
        const data   = buildUnsafeAlert(makeEmail(), makeVerdict({ reason }), 'Quarantine', EXTRAS).embed.toJSON();

        expect(data.description!.split('\n')[0]).toBe(`**Reason:** ${reason}`);
    });

    test('cuts a reason of 2001 characters to 2000 ending in "…"', () => {
        const data = buildUnsafeAlert(makeEmail(), makeVerdict({ reason: 'r'.repeat(2001) }), 'Quarantine', EXTRAS).embed.toJSON();

        expect(data.description!.split('\n')[0]).toBe(`**Reason:** ${'r'.repeat(1999)}…`);
    });

    test('cuts an over-long findings line to 500 characters ending in "…"', () => {
        const data = buildUnsafeAlert(makeEmail(), makeVerdict(), 'Quarantine', { findingsLine: 'f'.repeat(501) }).embed.toJSON();

        expect(data.description!.split('\n')[1]).toBe(`**Findings:** ${'f'.repeat(499)}…`);
    });

    test('keeps the description within 4096 characters for the worst case', () => {
        const email = makeEmail({ bodyText: '😀`'.repeat(600) });
        const data  = buildUnsafeAlert(email, makeVerdict({ reason: 'r'.repeat(10_000) }), 'Quarantine', { findingsLine: 'f'.repeat(10_000) }).embed.toJSON();

        expect(data.description!.length).toBeLessThanOrEqual(4096);
        expect(data.description!.endsWith(FENCE)).toBe(true);
    });

    test('never splits a surrogate pair when it cuts a value', () => {
        const data  = buildUnsafeAlert(makeEmail({ subject: `${'a'.repeat(1022)}😀😀` }), makeVerdict(), 'Quarantine', EXTRAS).embed.toJSON();
        const value = (data.fields ?? []).find(f => f.name === 'Subject')?.value ?? '';

        expect(value).toBe(`${'a'.repeat(1022)}…`);
    });
});

// ---------------------------------------------------------------------------
// buildRestrictedAccessEmbed
// ---------------------------------------------------------------------------
describe('buildRestrictedAccessEmbed', () => {
    test('should set title to Restricted Mailbox Access Requested', () => {
        const { embed } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const data = embed.toJSON();
        expect(data.title).toBe('Restricted Mailbox Access Requested');
    });

    test('should set color to yellow (0xFFCC00)', () => {
        const { embed } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const data = embed.toJSON();
        expect(data.color).toBe(0xFF_CC_00);
    });

    test('should include mailbox name as field', () => {
        const { embed } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const data = embed.toJSON();
        const mailboxField = (data.fields ?? []).find(f => f.name === 'Mailbox');
        expect(mailboxField?.value).toBe('Quarantine');
    });

    test('should include UID as field', () => {
        const { embed } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const data = embed.toJSON();
        const uidField = (data.fields ?? []).find(f => f.name === 'UID');
        expect(uidField?.value).toBe('42');
    });

    test('should include reference as field', () => {
        const { embed } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const data = embed.toJSON();
        const refField = (data.fields ?? []).find(f => f.name === 'Reference');
        expect(refField?.value).toBe('Quarantine:42');
    });

    test('keeps every restricted-access metadata field inline', () => {
        const data = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42').embed.toJSON();

        expect((data.fields ?? []).map(f => [f.name, f.inline])).toEqual([
            ['Mailbox', true],
            ['UID', true],
            ['Reference', true],
        ]);
    });

    test('should create action row with Move to CleanInbox button', () => {
        const { actionRow } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const buttons = actionRow.components;
        expect(buttons).toHaveLength(1);
        expect((buttons[0].toJSON() as APIButtonComponentWithCustomId).label).toBe('Move to CleanInbox');
    });

    test('should set button customId to email-allow:{uid}:{mailboxName}', () => {
        const { actionRow } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const buttons = actionRow.components;
        expect((buttons[0].toJSON() as APIButtonComponentWithCustomId).custom_id).toBe('email-allow:42:Quarantine');
    });

    test('should set button style to Success', () => {
        const { actionRow } = buildRestrictedAccessEmbed('Quarantine', 42, 'Quarantine:42');
        const buttons = actionRow.components;
        // ButtonStyle.Success = 3
        expect((buttons[0].toJSON() as APIButtonComponentWithCustomId).style).toBe(3);
    });
});
