import { describe, test, expect, mock } from 'bun:test';
import type { NotifyParams } from '@/agent';
import { createChannelId } from '@/agent/types';
import { DISCORD_MAX_LENGTH } from '@/integrations/discord/messages';
import { createOutboxDiscardReporter, describeDiscardedMessage } from '@/integrations/discord/outbox-discard-notice';
import { DISCARD_NOTICE_TEXT_LIMIT, deliveryTokenFor, messageChunksFor } from '@/integrations/discord/outbox-replay';
import type { OutboxItem } from '@/services/outbox';
import { maxContentLengthForDeliveryCode } from '@/utils/delivery-code';

const ITEM_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const HEAD = 'A queued Discord message to channel ch-1 was dropped and NOT delivered: ';
const UNCONFIRMED_HEAD = 'A queued Discord message to channel ch-1 was dropped, but it may already have been posted: the outbox has no record of its delivery, and ';

function makeItem(overrides: Partial<OutboxItem> = {}): OutboxItem {
    return {
        id:          ITEM_ID,
        createdAt:   '2026-09-25T12:00:00.000Z',
        type:        'agent_response',
        service:     'discord',
        destination: createChannelId('ch-1'),
        payload:     { text: 'The undelivered words' },
        priority:    'high',
        dedupeKey:   'dedupe',
        progress:    { attemptCount: 10, deliveryToken: 'budgettoken' },
        epoch:       0,
        ...overrides,
    };
}

/** Text of `parts` chunks with no whitespace, so joining its chunks differs from the original. */
function textOfParts(parts: number): string {
    const budget = maxContentLengthForDeliveryCode(deliveryTokenFor(makeItem(), 0), DISCORD_MAX_LENGTH);
    return 'a'.repeat(budget * (parts - 1) + 1);
}

describe('describeDiscardedMessage', () => {
    test('tells Izzy an exhausted message was not delivered, where it was going, why, and what it said', () => {
        const item = makeItem({ progress: { attemptCount: 10, lastError: 'Missing Access' } });

        expect(describeDiscardedMessage(item, 'permanent_error')).toStrictEqual({
            source: 'discord-outbox',
            key:    ITEM_ID,
            wake:   true,
            text:   `${HEAD}it ran out of delivery attempts (last error: Missing Access). Undelivered text:\n\nThe undelivered words`,
        });
    });

    test('names a classified abandon as a permanent Discord rejection', () => {
        const item = makeItem({ progress: { attemptCount: 1, lastError: 'Missing Permissions', outcome: 'retryable' } });

        expect(describeDiscardedMessage(item, 'classified_abandon').text).toBe(`${HEAD}Discord rejected it with an error judged permanent (last error: Missing Permissions). Undelivered text:\n\nThe undelivered words`);
    });

    test('names a stale epoch and omits the error when there was none', () => {
        expect(describeDiscardedMessage(makeItem({ progress: { attemptCount: 0 } }), 'stale_epoch').text).toBe(`${HEAD}it was queued under a Discord connection that no longer applies. Undelivered text:\n\nThe undelivered words`);
    });

    test('says an unconfirmed message may already have been posted instead of claiming it was not delivered', () => {
        const item = makeItem({ progress: { attemptCount: 10, outcome: 'unknown', lastError: 'Discord delivery verification remains indeterminate' } });

        expect(describeDiscardedMessage(item, 'permanent_error').text).toBe(`${UNCONFIRMED_HEAD}it ran out of delivery attempts (last error: Discord delivery verification remains indeterminate). Check the channel before sending it again. Unconfirmed text:\n\nThe undelivered words`);
    });

    test('leaves the text empty for an item without text', () => {
        expect(describeDiscardedMessage(makeItem({ payload: {}, progress: { attemptCount: 0 } }), 'stale_epoch').text).toBe(`${HEAD}it was queued under a Discord connection that no longer applies. Undelivered text:\n\n`);
    });

    test('shows the original text, not rejoined parts, when no part was posted', () => {
        const text = textOfParts(2);
        const item = makeItem({ payload: { text }, progress: { attemptCount: 10, deliveryToken: 'budgettoken', deliveredParts: 0 } });

        expect(describeDiscardedMessage(item, 'permanent_error').text).toBe(`${HEAD}it ran out of delivery attempts. Undelivered text:\n\n${text}`);
    });

    test('shows only the parts not yet posted and says how many were', () => {
        const item = makeItem({ payload: { text: textOfParts(3) }, progress: { attemptCount: 10, deliveryToken: 'budgettoken', deliveredParts: 1 } });
        const rest = messageChunksFor(item).slice(1).join('\n\n');

        expect(describeDiscardedMessage(item, 'permanent_error').text).toBe(`${HEAD}it ran out of delivery attempts. The first 1 of 3 parts were already posted; only the rest is shown. Undelivered text:\n\n${rest}`);
        expect(rest).toBe(`${messageChunksFor(item)[1]}\n\na`);
    });

    test('bounds the undelivered text', () => {
        const text = 'b'.repeat(DISCARD_NOTICE_TEXT_LIMIT + 1);

        expect(describeDiscardedMessage(makeItem({ payload: { text }, progress: { attemptCount: 0 } }), 'stale_epoch').text).toBe(`${HEAD}it was queued under a Discord connection that no longer applies. Undelivered text:\n\n${'b'.repeat(DISCARD_NOTICE_TEXT_LIMIT)}… [1 more characters not shown]`);
    });

    test('does not wake Izzy for a reply to a notification turn', () => {
        expect(describeDiscardedMessage(makeItem({ origin: 'notification' }), 'classified_abandon').wake).toBe(false);
    });

    test('says an expired message may have been posted, since nothing records that it was not', () => {
        expect(describeDiscardedMessage(makeItem({ progress: { attemptCount: 0 } }), 'expired')).toStrictEqual({
            source: 'discord-outbox',
            key:    ITEM_ID,
            wake:   true,
            text:   'A queued Discord message to channel ch-1 was dropped: it expired 24 hours after it was queued or last tried. There is no record that it was posted, but it may have been. Check the channel before sending it again. Unconfirmed text:\n\nThe undelivered words',
        });
        expect(describeDiscardedMessage(makeItem({ origin: 'notification' }), 'expired').wake).toBe(false);
    });

    test('an expired message posted in part has no record only of the rest, and keeps the last error', () => {
        const item = makeItem({ payload: { text: textOfParts(2) }, progress: { attemptCount: 3, deliveryToken: 'budgettoken', deliveredParts: 1, outcome: 'retryable', lastError: 'Missing Access' } });

        expect(describeDiscardedMessage(item, 'expired').text).toBe('A queued Discord message to channel ch-1 was dropped: it expired 24 hours after it was queued or last tried (last error: Missing Access). The first 1 of 2 parts were already posted; only the rest is shown. There is no record that the rest was posted, but it may have been. Check the channel before sending it again. Unconfirmed text:\n\na');
    });

    test('bounds the text of an expired message', () => {
        const text = 'b'.repeat(DISCARD_NOTICE_TEXT_LIMIT + 1);

        expect(describeDiscardedMessage(makeItem({ payload: { text } }), 'expired').text).toEndWith(`Unconfirmed text:\n\n${'b'.repeat(DISCARD_NOTICE_TEXT_LIMIT)}… [1 more characters not shown]`);
    });

    test('an expired message of unknown outcome says it may have been posted, and keeps its partial delivery', () => {
        const item = makeItem({ payload: { text: textOfParts(2) }, progress: { attemptCount: 3, deliveryToken: 'budgettoken', deliveredParts: 1, outcome: 'unknown', lastError: 'socket hang up' } });

        expect(describeDiscardedMessage(item, 'expired').text).toBe(`${UNCONFIRMED_HEAD}it expired 24 hours after it was queued or last tried (last error: socket hang up). Check the channel before sending it again. At least the first 1 of 2 parts were posted; only the rest is shown. Unconfirmed text:\n\na`);
    });

    test.each([
        ['perch_output', 'perch output'],
        ['catch_up_output', 'catch-up output'],
    ] as const)('names a discarded %s and never wakes Izzy for it', (type, kind) => {
        expect(describeDiscardedMessage(makeItem({ type, progress: { attemptCount: 0 } }), 'expired')).toStrictEqual({
            source: 'discord-outbox',
            key:    ITEM_ID,
            wake:   false,
            text:   `A queued Discord message (${kind}) to channel ch-1 was dropped: it expired 24 hours after it was queued or last tried. There is no record that it was posted, but it may have been. Check the channel before sending it again. Unconfirmed text:\n\nThe undelivered words`,
        });
        expect(describeDiscardedMessage(makeItem({ type, progress: { attemptCount: 10, outcome: 'unknown' } }), 'permanent_error').text).toBe(`A queued Discord message (${kind}) to channel ch-1 was dropped, but it may already have been posted: the outbox has no record of its delivery, and it ran out of delivery attempts. Check the channel before sending it again. Unconfirmed text:\n\nThe undelivered words`);
    });

    test.each([
        ['email_approval', 'an email'],
        ['bsky_approval', 'a Bluesky reply or message'],
        ['contact_approval', 'a contact change'],
    ] as const)('quietly names the kind of a discarded approval card (%s) and says to look before asking again', (type, kind) => {
        const item = makeItem({ type, payload: { embeds: [{ title: 'Card' }] }, progress: { attemptCount: 10, outcome: 'unknown', lastError: 'Missing Access' } });

        expect(describeDiscardedMessage(item, 'permanent_error')).toStrictEqual({
            source: 'discord-outbox',
            key:    ITEM_ID,
            wake:   false,
            text:   `The queued request to approve ${kind} was dropped: it ran out of delivery attempts (last error: Missing Access). The admin may never have seen its card in channel ch-1, but the card can be there all the same. Look in the channel before you ask again.`,
        });
    });

    test('names the draft of a discarded email approval card', () => {
        const item = makeItem({ type: 'email_approval', completion: { kind: 'email_approval_card', draftUid: 0, edits: 2 } });

        expect(describeDiscardedMessage(item, 'expired').text).toBe('The queued request to approve an email (draft UID 0) was dropped: it expired 24 hours after it was queued or last tried. The admin may never have seen its card in channel ch-1, but the card can be there all the same. Look in the channel before you ask again.');
    });
});

describe('createOutboxDiscardReporter', () => {
    test('notifies Izzy of a discarded agent response and returns whether they could be told', () => {
        const notify = mock((_item: OutboxItem, _params: NotifyParams, _reason: string): false | 'discarded' => false);
        const report = createOutboxDiscardReporter(notify);
        const item = makeItem();

        expect(report(item, 'permanent_error')).toBe(false);
        expect(notify).toHaveBeenCalledWith(item, describeDiscardedMessage(item, 'permanent_error'), 'permanent_error');
        notify.mockImplementation(() => 'discarded');
        expect(report(item, 'stale_epoch')).toBe('discarded');
        expect(notify).toHaveBeenLastCalledWith(item, describeDiscardedMessage(item, 'stale_epoch'), 'stale_epoch');
    });

    test.each(['agent_response', 'perch_output', 'catch_up_output', 'email_notification'] as const)('records the original waking dropped-reply notice with its target for %s', (type) => {
        const discard = mock((_item: OutboxItem, _params: NotifyParams, _reason: string): 'discarded' => 'discarded');
        const item = makeItem({ type, origin: type === 'agent_response' ? 'notification' : undefined, payload: { text: 'Queued words', replyToMessageId: '1400000000000000001' } });
        expect(createOutboxDiscardReporter(discard)(item, 'reply_target_deleted')).toBe('discarded');
        expect(discard.mock.calls).toEqual([[item, {
            source: 'discord-outbox',
            key:    ITEM_ID,
            wake:   true,
            text:   'A queued Discord reply was dropped and NOT posted: the message it replied to (1400000000000000001) in channel ch-1 was deleted before the reply could be delivered. Undelivered text:\n\nQueued words',
        }, 'reply_target_deleted']]);
    });

    test.each(['perch_output', 'catch_up_output'] as const)('records the discard of a %s for every reason', (type) => {
        const discard = mock((_item: OutboxItem, _params: NotifyParams, _reason: string): 'discarded' => 'discarded');
        const report = createOutboxDiscardReporter(discard);
        const item = makeItem({ type });

        for(const reason of ['permanent_error', 'classified_abandon', 'stale_epoch', 'expired'] as const) {
            expect(report(item, reason)).toBe('discarded');
            expect(discard).toHaveBeenLastCalledWith(item, describeDiscardedMessage(item, reason), reason);
        }
    });

    test.each(['email_approval', 'bsky_approval', 'contact_approval'] as const)('records the discard of an approval card (%s) for every reason', (type) => {
        const discard = mock((_item: OutboxItem, _params: NotifyParams, _reason: string): 'discarded' => 'discarded');
        const report = createOutboxDiscardReporter(discard);
        const item = makeItem({ type });

        for(const reason of ['permanent_error', 'classified_abandon', 'stale_epoch', 'expired'] as const) {
            expect(report(item, reason)).toBe('discarded');
            expect(discard).toHaveBeenLastCalledWith(item, describeDiscardedMessage(item, reason), reason);
        }
    });

    test('other discard reasons skip email notifications', () => {
        const notify = mock((_item: OutboxItem, _params: NotifyParams, _reason: string): false | 'discarded' => false);
        const report = createOutboxDiscardReporter(notify);

        expect(report(makeItem({ type: 'email_notification' }), 'classified_abandon')).toBe(true);
        expect(report(makeItem({ type: 'email_notification' }), 'expired')).toBe(true);
        expect(notify).not.toHaveBeenCalled();
    });
});
