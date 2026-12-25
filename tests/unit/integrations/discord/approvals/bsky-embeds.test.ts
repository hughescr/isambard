import { describe, test, expect } from 'bun:test';
import { ButtonStyle, ComponentType, type APIEmbed } from 'discord.js';
import { createAtUri, createCid, type BskyApprovalRequest } from '@/integrations/bsky';
import { buildBskyApprovalEmbed } from '@/integrations/discord/approvals/bsky-embeds';

const ID = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';
const parent = { uri: createAtUri('at://did:plc:abc123/app.bsky.feed.post/xyz456'), cid: createCid('bafyreiabc123') };
const root = { uri: createAtUri('at://did:plc:root/app.bsky.feed.post/root123'), cid: createCid('bafyreroot123') };
const REPLY: BskyApprovalRequest = { type: 'reply', text: 'Great post!', targetHandle: 'user.bsky.social', reply: { parent } };
const DM: BskyApprovalRequest = { type: 'dm', text: 'Hello, want to collaborate?', recipientHandles: ['alice.bsky.social', 'bob.bsky.social'], convoId: 'convo-abc123' };

function card(request: BskyApprovalRequest, parentText?: string): APIEmbed {
    return buildBskyApprovalEmbed(ID, request, parentText).embed.toJSON();
}

function parentPostOf(parentText: string): string | undefined {
    return card(REPLY, parentText).fields?.find(field => field.name === 'Parent Post')?.value;
}

describe('buildBskyApprovalEmbed', () => {
    const replyFields = [
        { name: 'Replying to', value: 'user.bsky.social', inline: true },
        { name: 'Parent URI', value: parent.uri, inline: true },
        { name: 'Parent CID', value: parent.cid, inline: true },
    ];

    test('shows a reply, whom it answers and which post', () => {
        expect(card(REPLY)).toEqual({ title: 'Bluesky Post Approval Required', color: 0x00_85_FF, description: 'Great post!', fields: replyFields });
    });

    test('shows the thread root and the text of the parent post when there are any', () => {
        expect(card({ ...REPLY, reply: { parent, root } }, 'Original post content here').fields).toEqual([
            ...replyFields,
            { name: 'Root URI', value: root.uri, inline: true },
            { name: 'Root CID', value: root.cid, inline: true },
            { name: 'Parent Post', value: 'Original post content here', inline: false },
        ]);
    });

    test('shows a message, its recipients and its conversation', () => {
        expect(card(DM)).toEqual({
            title:       'Bluesky DM Approval Required',
            color:       0x00_85_FF,
            description: 'Hello, want to collaborate?',
            fields:      [
                { name: 'Recipients', value: '["alice.bsky.social","bob.bsky.social"]', inline: false },
                { name: 'Conversation ID', value: 'convo-abc123', inline: true },
            ],
        });
    });

    // Not `bsky-send` and `bsky-dm`: a build from before schema version 4 routes those, and it would
    // send the escaped text of the card after a rollback.
    test.each([
        ['bsky-request-send', REPLY],
        ['bsky-request-dm', DM],
    ])('offers three %s buttons with the id of the request', (prefix, request) => {
        expect(buildBskyApprovalEmbed(ID, request).actionRow.toJSON()).toEqual({
            type:       ComponentType.ActionRow,
            components: [
                { type: ComponentType.Button, custom_id: `${prefix}-approve:${ID}`, label: 'Approve', style: ButtonStyle.Success },
                { type: ComponentType.Button, custom_id: `${prefix}-approveallowlist:${ID}`, label: 'Approve + Allowlist', style: ButtonStyle.Primary },
                { type: ComponentType.Button, custom_id: `${prefix}-reject:${ID}`, label: 'Reject', style: ButtonStyle.Danger },
            ] as never,
        });
    });

    // The post is sent as raw text, so the card must show its characters and not their Discord formatting (#267).
    describe.each([
        ['the text of a reply', (text: string) => card({ ...REPLY, text }).description],
        ['the text of a message', (text: string) => card({ ...DM, text }).description],
        ['the parent post', parentPostOf],
    ])('%s is shown without formatting', (_name, show) => {
        test.each([
            ['emphasis and a masked link', '**Win** [here](https://x.example)', String.raw`\*\*Win\*\* \[here](https://x.example)`],
            ['a heading, a quote and a list', '# Big\n> said\n - one', '\\# Big\n\\> said\n \\- one'],
            ['a numbered list', '1. first\n 22. second', '1\\. first\n 22\\. second'],
            ['a mention, a time and a link in angle brackets', '<@1> <t:1:R> <https://x.example>', String.raw`\<@1> \<t:1:R> \<https://x.example>`],
            ['a backslash', String.raw`a\*b`, String.raw`a\\\*b`],
            ['an emoji before emphasis', '<:wave:123456789012345678> _hello_', String.raw`\<:wave:123456789012345678> \_hello\_`],
            ['four backticks around a word', '````x````', '\\`\\`\\`\\`x\\`\\`\\`\\`'],
            ['struck text and a spoiler', '~~a~~ ||b||', String.raw`\~\~a\~\~ \|\|b\|\|`],
            ['a link without marks, which stays a link', 'https://x.example/a-b _c_', String.raw`https://x.example/a-b \_c\_`],
            // Discord would show the backslashes that are inside a link.
            ['a link with marks, which becomes plain text', 'https://x.example/a_b', String.raw`https\://x.example/a\_b`],
            ['the same marks inside a line', 'Is a > b - c #1. ok?', 'Is a > b - c #1. ok?'],
        ])('%s', (_kind, text, expected) => {
            expect(show(text)).toBe(expected);
        });
    });

    test('shows a long text in full', () => {
        expect(card({ ...REPLY, text: 'A'.repeat(400) }).description).toBe('A'.repeat(400));
    });

    // Discord allows 4096 units, and escaping doubles these.
    test('shows a text that is too long when it is escaped in a code block', () => {
        expect(card({ ...DM, text: '*'.repeat(2048) }).description).toBe(String.raw`\*`.repeat(2048));
        expect(card({ ...DM, text: `${'*'.repeat(2048)}a` }).description).toBe(`\`\`\`\n${'*'.repeat(2048)}a\n\`\`\``);
        expect(card({ ...DM, text: '*'.repeat(4088) }).description).toHaveLength(4096);
    });

    test.each([
        ['does not fit in a code block either', '*'.repeat(4089)],
        ['would end the code block', `${'*'.repeat(2049)}\`\`\` and more`],
    ])('makes no card for a text that is too long when it is escaped and %s', (_why, text) => {
        expect(() => card({ ...DM, text })).toThrow('Received one or more errors');
    });

    test('truncates the parent post to 280 characters', () => {
        expect(parentPostOf('B'.repeat(280))).toBe('B'.repeat(280));
        expect(parentPostOf('B'.repeat(281))).toBe(`${'B'.repeat(279)}…`);
    });

    test('cuts the parent post by UTF-16 units, so long emoji sequences cannot overflow the field', () => {
        // 120 graphemes, but 1320 units: over Discord's 1024-unit field limit.
        expect(parentPostOf('👨‍👩‍👧‍👦'.repeat(120))).toBe(`${'👨‍👩‍👧‍👦'.repeat(25)}👨‍…`);
    });

    test('escapes the parent post before it cuts it, so the field keeps its limit and never ends in half an escape', () => {
        expect(parentPostOf('['.repeat(300))).toBe(`${String.raw`\[`.repeat(139)}…`);
    });
});
