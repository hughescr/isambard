import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { buildDatabase } from '../../../../tools/migrate/builder/build';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { action, adminPing, ID_A, ID_B, ID_C, LATER, live, memory, NOW, outboxItem, rejection, rows, saga, SNOWFLAKE, SNOWFLAKE_B, TTL } from './build-fixtures';

const ID_D = '44444444-4444-4444-8444-444444444444';
const ID_E = '55555555-5555-4555-8555-555555555555';
/** Different from both `createdAt` (NOW) and `updatedAt` (LATER), so the first claim cannot be mistaken for either. */
const CLAIMED = '2026-11-05T12:45:00.000Z';

describe('work stores build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    describe('outbox', () => {
        it('never copies a queued item: any outbox row stops the build, naming every row, before anything is written', () => {
            expect(() => buildDatabase(db, live([memory('/state/a'), outboxItem('first'), outboxItem('second')])))
                .toThrow('Cannot build outbox {"PK":"OUTBOX#discord","SK":"ITEM#0#first"}, {"PK":"OUTBOX#discord","SK":"ITEM#0#second"}: the outbox must be empty at cutover; queued items are never copied');
            expect(rows(db, 'memories')).toEqual([]);
            expect(rows(db, 'outbox')).toEqual([]);
            expect(() => buildDatabase(db, live([outboxItem('only')])))
                .toThrow('Cannot build outbox {"PK":"OUTBOX#discord","SK":"ITEM#0#only"}: the outbox must be empty at cutover; queued items are never copied');
        });
    });

    describe('allowlist sagas', () => {
        it('writes the guard columns from the saga, the whole saga as JSON, and the legacy expiry', () => {
            const result = buildDatabase(db, live([saga(ID_A, {
                state: 'pending_review', fuzzyMatches: ['ada', 'abe'], matchIndex: 1, adminDisplayName: 'Ada', displayNameHint: 'A.',
            })]));
            expect(rows(db, 'allowlist_sagas')).toEqual([{
                id:         ID_A,
                state:      'pending_review',
                saga:       `{"id":"${ID_A}","platform":"email","identifierValue":"ada@example.com","displayNameHint":"A.","addedBy":"outbound-approval","createdAt":"${NOW}","updatedAt":"${LATER}","state":"pending_review","adminDisplayName":"Ada","fuzzyMatches":["ada","abe"],"matchIndex":1}`,
                created_at: NOW,
                updated_at: LATER,
                expires_at: TTL,
            }]);
            expect(result.rows.allowlist_sagas).toBe(1);
        });
    });

    describe('approved actions', () => {
        it('writes every column of an action with every optional field present', () => {
            const result = buildDatabase(db, live([action(ID_A, {
                state:                'unverified',
                claimId:              ID_C,
                failureKind:          'transient',
                lastError:            'timed out',
                ambiguousSends:       2,
                resolvedBy:           'admin',
                firstClaimedAt:       CLAIMED,
                outcomeReportPending: true,
                outcomeNotified:      false,
                escalated:            true,
            })]));
            expect(rows(db, 'approved_actions')).toEqual([{
                id:                     ID_A,
                state:                  'unverified',
                type:                   'email_send',
                params:                 '{"draftId":"draft-1","nested":{"list":[1,"two"]}}',
                approval_channel_id:    SNOWFLAKE,
                approval_message_id:    SNOWFLAKE_B,
                claim_id:               ID_C,
                failure_kind:           'transient',
                last_error:             'timed out',
                first_claimed_at:       CLAIMED,
                ambiguous_sends:        2,
                resolved_by:            'admin',
                outcome_report_pending: 1,
                outcome_notified:       0,
                escalated:              1,
                created_at:             NOW,
                updated_at:             LATER,
                expires_at:             TTL,
            }]);
            expect(result.rows.approved_actions).toBe(1);
        });

        it('writes absent optional fields as NULL, and each of the three optional booleans independently as NULL, 0 or 1', () => {
            buildDatabase(db, live([
                action(ID_A, { state: 'approved', firstClaimedAt: undefined }),
                action(ID_B, { outcomeReportPending: true, outcomeNotified: false, escalated: false, firstClaimedAt: CLAIMED }),
                action(ID_C, { outcomeReportPending: false, outcomeNotified: true, escalated: false }),
                action(ID_D, { outcomeReportPending: false, outcomeNotified: false, escalated: true }),
                action(ID_E, { outcomeNotified: true }),
            ]));
            const flags = (id: string) => db.query('SELECT outcome_report_pending AS pending, outcome_notified AS notified, escalated, first_claimed_at AS claimed FROM approved_actions WHERE id = $id').get({ id });
            expect(flags(ID_A)).toEqual({ pending: null, notified: null, escalated: null, claimed: null });
            expect(flags(ID_B)).toEqual({ pending: 1, notified: 0, escalated: 0, claimed: CLAIMED });
            expect(flags(ID_C)).toEqual({ pending: 0, notified: 1, escalated: 0, claimed: NOW });
            expect(flags(ID_D)).toEqual({ pending: 0, notified: 0, escalated: 1, claimed: NOW });
            expect(flags(ID_E)).toEqual({ pending: null, notified: 1, escalated: null, claimed: NOW });
            expect(db.query('SELECT count(*) AS n FROM approved_actions WHERE claim_id IS NOT NULL OR failure_kind IS NOT NULL OR last_error IS NOT NULL OR ambiguous_sends IS NOT NULL OR resolved_by IS NOT NULL').get()).toEqual({ n: 0 });
        });

        it('writes admin pings with and without the message, with no action row needed', () => {
            const result = buildDatabase(db, live([adminPing(ID_A, { channelId: SNOWFLAKE, messageId: SNOWFLAKE_B }), adminPing(ID_B)]));
            expect(rows(db, 'approved_action_admin_pings')).toEqual([
                { action_id: ID_A, channel_id: SNOWFLAKE, message_id: SNOWFLAKE_B, expires_at: TTL },
                { action_id: ID_B, channel_id: null, message_id: null, expires_at: TTL },
            ]);
            expect(result.rows.approved_action_admin_pings).toBe(2);
        });
    });

    describe('Bluesky rejections', () => {
        it('writes the uuid, the rejection time, the persisted shape as JSON and the legacy expiry', () => {
            const result = buildDatabase(db, live([
                rejection(ID_A),
                rejection(ID_B, {
                    type:             'reply', targetHandle:     'ada.example.com', parentUri:        'at://did:plc:a/app.bsky.feed.post/1', parentCid:        '', rejectedAt:       LATER,
                    recipientHandles: undefined, convoId:          undefined,
                }),
            ]));
            expect(rows(db, 'bsky_rejections')).toEqual([
                {
                    uuid:        ID_A,
                    rejected_at: NOW,
                    rejection:   `{"type":"dm","uuid":"${ID_A}","text":"a dm","recipientHandles":["ada.example.com","abe.example.com"],"convoId":"convo-1","reason":"not allowlisted","rejectedAt":"${NOW}"}`,
                    expires_at:  TTL,
                },
                {
                    uuid:        ID_B,
                    rejected_at: LATER,
                    rejection:   `{"type":"reply","uuid":"${ID_B}","text":"a dm","targetHandle":"ada.example.com","parentUri":"at://did:plc:a/app.bsky.feed.post/1","parentCid":"","reason":"not allowlisted","rejectedAt":"${LATER}"}`,
                    expires_at:  TTL,
                },
            ]);
            expect(result.rows.bsky_rejections).toBe(2);
        });
    });
});
