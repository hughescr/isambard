import { describe, expect, test } from 'bun:test';
import { InvariantViolationError } from '@/errors';
import { describeApprovedActionOutcome } from '@/services/approved-outbound-action/outcome';
import type { ApprovedOutboundAction } from '@/services/approved-outbound-action/types';

const ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const REVISION = '2026-09-24T12:00:00.000Z';

function row(overrides: Partial<ApprovedOutboundAction>): ApprovedOutboundAction {
    return {
        id:           ID,
        state:        'executed',
        type:         'email_send',
        params:       { uid: 42 },
        approvalCard: { channelId: '1283746501928374650', messageId: '1419283746501928374' },
        createdAt:    '2026-09-24T11:00:00.000Z',
        updatedAt:    REVISION,
        ...overrides,
    };
}

const EMAIL = { type: 'email_send' as const, params: { uid: 42 } };
const REPLY = { type: 'bsky_reply' as const, params: { text: 'Thanks for the link!', parentUri: 'at://x', parentCid: 'cid' } };
const DM = { type: 'bsky_dm' as const, params: { text: 'See you Tuesday', convoId: 'convo-1' } };

describe('describeApprovedActionOutcome', () => {
    test('email_send executed', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'executed' }))).toEqual({
            source: 'email-approval',
            key:    `${ID}:executed:${REVISION}`,
            wake:   true,
            text:   'Outbound email (uid 42) was sent.',
            card:   { tone: 'sent', title: 'Sent ✓' },
        });
    });

    test('email_send failed transiently', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'failed', lastError: 'socket hang up', failureKind: 'transient' }))).toEqual({
            source: 'email-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Outbound email (uid 42) failed to send: socket hang up. It will be tried again automatically, until 3 days after its approval.',
            card:   { tone: 'retrying', title: 'Send failed — will try again, until 3 days after the approval', detail: 'socket hang up' },
        });
    });

    test('an email_send that expired after refusals was not sent, and says why', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'failed', lastError: 'HTTP 403', failureKind: 'expired' }))).toEqual({
            source: 'email-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Outbound email (uid 42) was not sent: HTTP 403. It was approved more than 3 days ago, so it will not be tried again.',
            card:   { tone: 'failed', title: 'Not sent — given up 3 days after the approval', detail: 'HTTP 403' },
        });
    });

    test.each([undefined, ''])('a bsky_reply that expired before its first try (lastError %p) was not posted', (lastError) => {
        expect(describeApprovedActionOutcome(row({ ...REPLY, state: 'failed', lastError, failureKind: 'expired' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Bluesky reply "Thanks for the link!" was not posted: it could not be tried in time. It was approved more than 3 days ago, so it will not be tried again.',
            card:   { tone: 'failed', title: 'Not posted — given up 3 days after the approval', detail: 'it could not be tried in time' },
        });
    });

    test('a bsky_dm that expired after a send with no clear answer may have been sent, and says where to look', () => {
        expect(describeApprovedActionOutcome(row({ ...DM, state: 'failed', lastError: 'socket hang up', failureKind: 'expired', ambiguousSends: 1 }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Bluesky DM "See you Tuesday" may or may not have been sent: a send was started and never confirmed (socket hang up). It was approved more than 3 days ago, so it will not be checked or tried again. Look in the DM conversation before you ask for it again.',
            card:   { tone: 'failed', title: 'Outcome unknown — given up 3 days after the approval; look in the DM conversation', detail: 'socket hang up' },
        });
    });

    test('a bsky_reply that expired with an unknown outcome names its own verb and destination', () => {
        expect(describeApprovedActionOutcome(row({ ...REPLY, state: 'failed', failureKind: 'expired', ambiguousSends: 2 }))).toMatchObject({
            text: 'Bluesky reply "Thanks for the link!" may or may not have been posted: a send was started and never confirmed (unknown error). It was approved more than 3 days ago, so it will not be checked or tried again. Look in the account’s Bluesky posts before you ask for it again.',
            card: { title: 'Outcome unknown — given up 3 days after the approval; look in the account’s Bluesky posts' },
        });
    });

    test('email_send unverified is an interim amber report that does not wake Izzy', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'unverified', lastError: 'fetch failed' }))).toEqual({
            source: 'email-approval',
            key:    `${ID}:unverified:${REVISION}`,
            wake:   false,
            text:   'Outbound email (uid 42): no clear answer from email (fetch failed), so it may or may not have been sent. Checking Sent Mail before deciding whether to resend; you will be told the result.',
            card:   { tone: 'retrying', title: 'Outcome unknown — checking Sent Mail before any resend', detail: 'fetch failed' },
        });
    });

    test('bsky_reply unverified names the account’s posts as where it is checked', () => {
        expect(describeApprovedActionOutcome(row({ ...REPLY, state: 'unverified', lastError: 'No response within 120s, so it may or may not have been delivered.' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:unverified:${REVISION}`,
            wake:   false,
            text:   'Bluesky reply "Thanks for the link!": no clear answer from Bluesky (No response within 120s, so it may or may not have been delivered.), so it may or may not have been posted. Checking the account’s Bluesky posts before deciding whether to resend; you will be told the result.',
            card:   { tone: 'retrying', title: 'Outcome unknown — checking the account’s Bluesky posts before any resend', detail: 'No response within 120s, so it may or may not have been delivered.' },
        });
    });

    test('bsky_dm unverified names the DM conversation as where it is checked', () => {
        expect(describeApprovedActionOutcome(row({ ...DM, state: 'unverified', lastError: 'socket hang up' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:unverified:${REVISION}`,
            wake:   false,
            text:   'Bluesky DM "See you Tuesday": no clear answer from Bluesky (socket hang up), so it may or may not have been sent. Checking the DM conversation before deciding whether to resend; you will be told the result.',
            card:   { tone: 'retrying', title: 'Outcome unknown — checking the DM conversation before any resend', detail: 'socket hang up' },
        });
    });

    test('an escalated email_send unverified row keeps checking, offers the admin controls and carries the admin alert (#125)', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'unverified', lastError: 'fetch failed', escalated: true }))).toEqual({
            source:     'email-approval',
            key:        `${ID}:unverified:${REVISION}`,
            wake:       false,
            text:       'Outbound email (uid 42): no clear answer from email (fetch failed), so it may or may not have been sent. Checking Sent Mail before deciding whether to resend; you will be told the result.',
            card:       { tone: 'retrying', title: 'Outcome still unknown after 24 h — still checking Sent Mail; Mark sent or Resend below', detail: 'fetch failed' },
            escalation: { alert: 'Outbound email (uid 42): outcome still unknown after 24 h. Still checking Sent Mail; press Mark sent if you know it arrived, or Resend to send it again.' },
        });
    });

    test('an escalated bsky_dm unverified row names its own destination and verb', () => {
        const report = describeApprovedActionOutcome(row({ ...DM, state: 'unverified', lastError: 'socket hang up', escalated: true }));
        expect(report.card.title).toBe('Outcome still unknown after 24 h — still checking the DM conversation; Mark sent or Resend below');
        expect(report.escalation).toEqual({ alert: 'Bluesky DM "See you Tuesday": outcome still unknown after 24 h. Still checking the DM conversation; press Mark sent if you know it arrived, or Resend to send it again.' });
    });

    test('an unescalated unverified row carries no admin alert', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'unverified', lastError: 'fetch failed', escalated: false }))).not.toHaveProperty('escalation');
    });

    test('email_send marked sent by the admin says the destination never confirmed it', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'executed', resolvedBy: 'admin' }))).toEqual({
            source: 'email-approval',
            key:    `${ID}:executed:${REVISION}`,
            wake:   true,
            text:   'Outbound email (uid 42) was marked sent by the admin; Sent Mail never confirmed it.',
            card:   { tone: 'sent', title: 'Marked sent by admin — not confirmed in Sent Mail' },
        });
    });

    test('bsky_reply marked posted by the admin uses its own verb and destination and does not wake Izzy', () => {
        expect(describeApprovedActionOutcome(row({ ...REPLY, state: 'executed', resolvedBy: 'admin' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:executed:${REVISION}`,
            wake:   false,
            text:   'Bluesky reply "Thanks for the link!" was marked posted by the admin; the account’s Bluesky posts never confirmed it.',
            card:   { tone: 'sent', title: 'Marked posted by admin — not confirmed in the account’s Bluesky posts' },
        });
    });

    test('an unverified row with no lastError reports an unknown error, truncated like any other', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'unverified' })).card.detail).toBe('unknown error');
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'unverified', lastError: '' })).card.detail).toBe('unknown error');
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'unverified', lastError: 'x'.repeat(600) })).card.detail).toHaveLength(500);
    });

    test('email_send failed permanently', () => {
        expect(describeApprovedActionOutcome(row({ ...EMAIL, state: 'failed', lastError: 'uid not found', failureKind: 'permanent' }))).toEqual({
            source: 'email-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Outbound email (uid 42) failed to send and will not be retried: uid not found',
            card:   { tone: 'failed', title: 'Send failed — will not be retried', detail: 'uid not found' },
        });
    });

    test('bsky_reply executed', () => {
        expect(describeApprovedActionOutcome(row({ ...REPLY, state: 'executed' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:executed:${REVISION}`,
            wake:   false,
            text:   'Bluesky reply "Thanks for the link!" was posted.',
            card:   { tone: 'sent', title: 'Posted ✓' },
        });
    });

    test('bsky_reply failed transiently', () => {
        expect(describeApprovedActionOutcome(row({ ...REPLY, state: 'failed', lastError: 'HTTP 502', failureKind: 'transient' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Bluesky reply "Thanks for the link!" failed to post: HTTP 502. It will be tried again automatically, until 3 days after its approval.',
            card:   { tone: 'retrying', title: 'Post failed — will try again, until 3 days after the approval', detail: 'HTTP 502' },
        });
    });

    test('bsky_reply failed permanently', () => {
        expect(describeApprovedActionOutcome(row({ ...REPLY, state: 'failed', lastError: 'Post exceeds 300 graphemes', failureKind: 'permanent' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Bluesky reply "Thanks for the link!" failed to post and will not be retried: Post exceeds 300 graphemes',
            card:   { tone: 'failed', title: 'Post failed — will not be retried', detail: 'Post exceeds 300 graphemes' },
        });
    });

    test('bsky_dm executed', () => {
        expect(describeApprovedActionOutcome(row({ ...DM, state: 'executed' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:executed:${REVISION}`,
            wake:   false,
            text:   'Bluesky DM "See you Tuesday" was sent.',
            card:   { tone: 'sent', title: 'DM sent ✓' },
        });
    });

    test('bsky_dm failed transiently', () => {
        expect(describeApprovedActionOutcome(row({ ...DM, state: 'failed', lastError: 'rate limited', failureKind: 'transient' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Bluesky DM "See you Tuesday" failed to send: rate limited. It will be tried again automatically, until 3 days after its approval.',
            card:   { tone: 'retrying', title: 'DM failed — will try again, until 3 days after the approval', detail: 'rate limited' },
        });
    });

    test('bsky_dm failed permanently', () => {
        expect(describeApprovedActionOutcome(row({ ...DM, state: 'failed', lastError: 'convo gone', failureKind: 'permanent' }))).toEqual({
            source: 'bsky-approval',
            key:    `${ID}:failed:${REVISION}`,
            wake:   true,
            text:   'Bluesky DM "See you Tuesday" failed to send and will not be retried: convo gone',
            card:   { tone: 'failed', title: 'DM failed — will not be retried', detail: 'convo gone' },
        });
    });

    test('a failure with no lastError reports an unknown error', () => {
        const report = describeApprovedActionOutcome(row({ ...EMAIL, state: 'failed', failureKind: 'permanent' }));

        expect(report.card.detail).toBe('unknown error');
        expect(report.text).toBe('Outbound email (uid 42) failed to send and will not be retried: unknown error');
    });

    test('the failure key carries the revision so each attempt is reported separately', () => {
        const first = describeApprovedActionOutcome(row({ ...EMAIL, state: 'failed', failureKind: 'transient', updatedAt: '2026-09-24T12:00:00.000Z' }));
        const second = describeApprovedActionOutcome(row({ ...EMAIL, state: 'failed', failureKind: 'transient', updatedAt: '2026-09-24T13:00:00.000Z' }));

        expect(first.key).toBe(`${ID}:failed:2026-09-24T12:00:00.000Z`);
        expect(second.key).toBe(`${ID}:failed:2026-09-24T13:00:00.000Z`);
    });

    test('error text is truncated at 500 characters', () => {
        const report = describeApprovedActionOutcome(row({ ...EMAIL, state: 'failed', failureKind: 'permanent', lastError: 'e'.repeat(600) }));

        expect(report.card.detail).toBe(`${'e'.repeat(497)}...`);
    });

    test('a Bluesky text snippet is truncated at 100 characters', () => {
        const report = describeApprovedActionOutcome(row({ ...DM, params: { text: 'x'.repeat(150), convoId: 'c' } }));

        expect(report.text).toBe(`Bluesky DM "${'x'.repeat(97)}..." was sent.`);
    });

    test('an email row without a numeric uid falls back to the generic label', () => {
        expect(describeApprovedActionOutcome(row({ type: 'email_send', params: { uid: '42' } })).text).toBe('Outbound email was sent.');
    });

    test.each([0, -1])('an email row with the numeric uid %p still names it', (uid) => {
        expect(describeApprovedActionOutcome(row({ type: 'email_send', params: { uid } })).text).toBe(`Outbound email (uid ${uid}) was sent.`);
    });

    test('a Bluesky row with empty string text still quotes it', () => {
        expect(describeApprovedActionOutcome(row({ type: 'bsky_reply', params: { text: '' } })).text).toBe('Bluesky reply "" was posted.');
    });

    test('a Bluesky row without string text falls back to the generic label', () => {
        expect(describeApprovedActionOutcome(row({ type: 'bsky_reply', params: { text: 7 } })).text).toBe('Bluesky reply was posted.');
    });

    for(const state of ['approved', 'sending'] as const) {
        test(`a ${state} row has no outcome to describe`, () => {
            let thrown: unknown;
            try {
                describeApprovedActionOutcome(row({ state }));
            } catch (err) {
                thrown = err;
            }

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual({
                location:  'describeApprovedActionOutcome',
                invariant: 'an action that is approved or still sending has no outcome yet',
            });
        });
    }
});
