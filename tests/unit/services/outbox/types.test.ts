import { describe, expect, test } from 'bun:test';
import { channelIdSchema } from '@/config';
import { serializedDiscordPayloadSchema } from '@/services/outbox/discord-payload';
import { drainerDiscardReasonSchema, outboxDiscardReasonSchema, outboxItemSchema } from '@/services/outbox/types';

const validItem = {
    id:          'aaaaaaaa-1111-4222-8333-444444444444',
    createdAt:   '2026-03-30T12:00:00.000Z',
    type:        'agent_response',
    service:     'discord',
    destination: 'channel-123',
    payload:     { text: 'Hello world' },
    priority:    'medium',
    dedupeKey:   'dedup-abc',
    progress:    {},
};

describe('outboxItemSchema', () => {
    test('accepts a nonempty branded destination and rejects an empty destination', () => {
        const valid = outboxItemSchema.parse({ ...validItem, epoch: 0 });
        expect(valid.destination).toBe(channelIdSchema.parse('channel-123'));
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, destination: '' }).success).toBe(false);
    });

    test('accepts epoch zero and rejects negative epochs', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0 }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: -1 }).success).toBe(false);
    });

    test('legacy progress defaults attemptCount to zero and rejects invalid counts and services', () => {
        expect(outboxItemSchema.parse({ ...validItem, epoch: 0 }).progress.attemptCount).toBe(0);
        expect(outboxItemSchema.parse({ ...validItem, epoch: 0, progress: { attemptCount: 9 } }).progress.attemptCount).toBe(9);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { attemptCount: -1 } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { attemptCount: 1.5 } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, service: 'email' }).success).toBe(false);
    });

    test('ttl accepts a valid epoch-seconds integer and rejects a negative one', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, ttl: 1_700_000_000 }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, ttl: -1 }).success).toBe(false);
    });

    test('progress.deliveryToken accepts the 16-character producer value and the 17-character base budget, but rejects 18 characters', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveryToken: '0123456789abcdef' } }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveryToken: '0'.repeat(17) } }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveryToken: '0'.repeat(18) } }).success).toBe(false);
    });

    test('progress.deliveryToken accepts exactly one through seventeen characters', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveryToken: 'a' } }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveryToken: 'abcdefghijklmnopq' } }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveryToken: 'abcdefghijklmnopqr' } }).success).toBe(false);
    });

    test('progress.deliveryToken rejects an empty token at its exact validation path', () => {
        const result = outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveryToken: '' } });

        expect(result.success).toBe(false);
        if(!result.success) {
            expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ['progress', 'deliveryToken'], code: 'too_small', minimum: 1 }));
        }
    });

    test('a legacy row without replyToMessageId or deliveredParts parses unchanged', () => {
        const legacy = { ...validItem, epoch: 0, progress: { attemptCount: 2, deliveryToken: '0123456789abcdef' } };

        expect(outboxItemSchema.parse(legacy) as unknown).toEqual(legacy);
    });

    test('keeps a reply reference and a delivered-part count', () => {
        const item = { ...validItem, epoch: 0, payload: { text: 'Hi', replyToMessageId: '1234567890' }, progress: { attemptCount: 1, deliveredParts: 2 } };

        expect(outboxItemSchema.parse(item) as unknown).toEqual(item);
    });

    test('progress.deliveredParts accepts zero and rejects negative and fractional counts', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveredParts: 0 } }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveredParts: -1 } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { deliveredParts: 1.5 } }).success).toBe(false);
    });

    test('payload.replyToMessageId rejects an empty id', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, payload: { text: 'Hi', replyToMessageId: '' } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, payload: { text: 'Hi', replyToMessageId: '1' } }).success).toBe(true);
    });

    test('progress.pendingDiscard keeps each reportable discard reason', () => {
        for(const reason of ['stale_epoch', 'permanent_error', 'classified_abandon', 'reply_target_deleted'] as const) {
            expect(outboxItemSchema.parse({ ...validItem, epoch: 0, progress: { pendingDiscard: reason } }).progress.pendingDiscard).toBe(reason);
        }
    });

    test('progress.pendingDiscard rejects card_target_gone and unknown reasons', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { pendingDiscard: 'card_target_gone' } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { pendingDiscard: 'bogus' } }).success).toBe(false);
    });

    test('origin accepts notification and rejects any other origin', () => {
        expect(outboxItemSchema.parse({ ...validItem, epoch: 0, origin: 'notification' }).origin).toBe('notification');
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, origin: 'discord' }).success).toBe(false);
    });

    test('progress.pendingDiscard rejects card_target_gone', () => {
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, progress: { pendingDiscard: 'card_target_gone' } }).success).toBe(false);
    });

    test('completion accepts an email approval card and rejects other kinds and malformed data', () => {
        const completion = { kind: 'email_approval_card', draftUid: 42, edits: 0 } as const;
        expect(outboxItemSchema.parse({ ...validItem, epoch: 0, completion }).completion).toStrictEqual(completion);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: { ...completion, kind: 'other' } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: { ...completion, draftUid: 1.5 } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: { ...completion, draftUid: -1 } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: { ...completion, draftUid: 0 } }).success).toBe(true);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: { ...completion, edits: 1.5 } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: { ...completion, edits: -1 } }).success).toBe(false);
        expect(outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: { kind: 'email_approval_card', edits: 0 } }).success).toBe(false);
    });

    test('completion carries the replaced card, and a row queued before that field existed parses without it', () => {
        const completion = { kind: 'email_approval_card', draftUid: 42, edits: 0 } as const;
        const previousCard = { channelId: 'admin-ch', messageId: 'card-1', draftUid: 41 };
        const parse = (value: unknown) => outboxItemSchema.safeParse({ ...validItem, epoch: 0, completion: value });

        expect(parse({ ...completion, previousCard }).data?.completion).toStrictEqual({ ...completion, previousCard });
        expect(parse(completion).data?.completion).toStrictEqual(completion);
        expect(parse({ ...completion, previousCard: { ...previousCard, draftUid: 0 } }).success).toBe(true);
        expect(parse({ ...completion, previousCard: { ...previousCard, draftUid: -1 } }).success).toBe(false);
        expect(parse({ ...completion, previousCard: { ...previousCard, draftUid: 1.5 } }).success).toBe(false);
        expect(parse({ ...completion, previousCard: { ...previousCard, channelId: '' } }).success).toBe(false);
        expect(parse({ ...completion, previousCard: { ...previousCard, messageId: '' } }).success).toBe(false);
    });

    test('round-trips a replaced approval card with single-character IDs', () => {
        const completion = { kind: 'email_approval_card', draftUid: 42, edits: 0, previousCard: { channelId: '1', messageId: '2', draftUid: 41 } } as const;
        expect(outboxItemSchema.parse({ ...validItem, epoch: 0, completion }).completion).toEqual(completion);
    });

    test('a legacy row without completion parses without the key', () => {
        expect(outboxItemSchema.parse({ ...validItem, epoch: 0 })).not.toHaveProperty('completion');
    });

    test('a legacy row without pendingDiscard or origin parses without either key', () => {
        const parsed = outboxItemSchema.parse({ ...validItem, epoch: 0 });

        expect(parsed).not.toHaveProperty('origin');
        expect(parsed.progress).toStrictEqual({ attemptCount: 0 });
    });
});

describe('outboxDiscardReasonSchema', () => {
    test('lists every discard reason and the drainer schema excludes only card_target_gone', () => {
        expect(outboxDiscardReasonSchema.options).toEqual(['stale_epoch', 'permanent_error', 'classified_abandon', 'reply_target_deleted', 'card_target_gone']);
        expect(drainerDiscardReasonSchema.options).toEqual(['stale_epoch', 'permanent_error', 'classified_abandon', 'reply_target_deleted']);
    });
});

describe('serializedDiscordPayloadSchema', () => {
    for(const [description, embed] of [['null', null], ['array', []], ['string', 'x']] as const) {
        test(`rejects malformed ${description} embed element without throwing`, () => {
            expect(serializedDiscordPayloadSchema.safeParse({ embeds: [embed] }).success).toBe(false);
        });
    }

    for(const [description, component] of [
        ['non-action-row type', { type: 2, components: [] }],
        ['action row without components', { type: 1 }],
        ['action row with a null component', { type: 1, components: [null] }],
        ['action row with a valid then a null component', { type: 1, components: [{ type: 2, custom_id: 'approve', label: 'Approve', style: 3 }, null] }],
    ] as const) {
        test(`rejects malformed component row (${description}) without throwing`, () => {
            expect(serializedDiscordPayloadSchema.safeParse({ components: [component] }).success).toBe(false);
        });
    }

    test.each([undefined, null, 'x'])('rejects non-object payload %p without throwing', (payload) => {
        expect(serializedDiscordPayloadSchema.safeParse(payload).success).toBe(false);
    });

    test('preserves extra API payload fields', () => {
        const payload = {
            embeds:     [{ title: 'Approval needed', future_embed_field: 'kept' }],
            components: [{
                type:             1,
                components:       [{ type: 2, custom_id: 'approve', label: 'Approve', style: 3, future_component_field: 'kept' }],
                future_row_field: 'kept',
            }],
        };

        expect(serializedDiscordPayloadSchema.parse(payload)).toEqual(payload);
    });
});
