import { describe, test, expect } from 'bun:test';
import { InvariantViolationError } from '@/errors';
import { assertTransition } from '@/services/approved-outbound-action/transitions';
import type { ApprovedOutboundAction, ApprovedOutboundActionState, ClaimedApprovedOutboundAction, UnverifiedApprovedOutboundAction } from '@/services/approved-outbound-action/types';

const ACTION_UUID = 'aaaaaaaa-1111-4222-8333-444444444444';
const CLAIM_ID = '11111111-2222-4333-8444-555555555555';

const BASE_ACTION: ApprovedOutboundAction = {
    id:           ACTION_UUID,
    state:        'approved',
    type:         'bsky_reply',
    params:       { text: 'hello', targetHandle: 'user.bsky.social' },
    approvalCard: { channelId: '1283746501928374650', messageId: '1419283746501928374' },
    createdAt:    '2026-03-30T10:00:00.000Z',
    updatedAt:    '2026-03-30T10:00:00.000Z',
};

const FAILED_TRANSIENT: ApprovedOutboundAction = {
    ...BASE_ACTION,
    state:          'failed',
    lastError:      'socket hang up',
    failureKind:    'transient',
    firstClaimedAt: '2026-03-30T10:30:00.000Z',
    updatedAt:      '2026-03-30T11:00:00.000Z',
};

const SENDING: ClaimedApprovedOutboundAction = {
    ...BASE_ACTION,
    firstClaimedAt: '2026-03-30T11:45:00.000Z',
    state:          'sending',
    claimId:        CLAIM_ID,
    updatedAt:      '2026-03-30T11:45:00.000Z',
};

const UNVERIFIED: UnverifiedApprovedOutboundAction = {
    ...BASE_ACTION,
    state:                'unverified',
    lastError:            'fetch failed',
    ambiguousSends:       1,
    firstClaimedAt:       '2026-03-30T11:45:00.000Z',
    outcomeReportPending: true,
    outcomeNotified:      true,
    updatedAt:            '2026-03-30T11:46:00.000Z',
};

describe('assertTransition', () => {
    const legal: [string, ApprovedOutboundAction, ApprovedOutboundActionState][] = [
        ['approved -> sending', BASE_ACTION, 'sending'],
        ['sending -> executed', SENDING, 'executed'],
        ['sending -> failed', SENDING, 'failed'],
        ['sending -> unverified', SENDING, 'unverified'],
        ['unverified -> executed', UNVERIFIED, 'executed'],
        ['unverified -> approved', UNVERIFIED, 'approved'],
        ['failed(transient) -> sending (a retry)', FAILED_TRANSIENT, 'sending'],
        ['approved -> failed (expired before its first try)', BASE_ACTION, 'failed'],
        ['failed(transient) -> failed (expired)', FAILED_TRANSIENT, 'failed'],
        ['unverified -> failed (expired)', UNVERIFIED, 'failed'],
    ];
    for(const [name, prior, to] of legal) {
        test(`allows ${name}`, () => {
            expect(() => assertTransition(prior, to)).not.toThrow();
        });
    }

    const illegal: [string, ApprovedOutboundAction, ApprovedOutboundActionState, string][] = [
        ['executed -> approved', { ...BASE_ACTION, state: 'executed' }, 'approved', 'illegal transition executed -> approved'],
        ['executed -> failed', { ...BASE_ACTION, state: 'executed' }, 'failed', 'illegal transition executed -> failed'],
        ['executed -> executed', { ...BASE_ACTION, state: 'executed' }, 'executed', 'illegal transition executed -> executed'],
        ['executed -> sending', { ...BASE_ACTION, state: 'executed' }, 'sending', 'illegal transition executed -> sending'],
        ['approved -> approved', BASE_ACTION, 'approved', 'illegal transition approved -> approved'],
        ['approved -> executed (a send without a claim)', BASE_ACTION, 'executed', 'illegal transition approved -> executed'],
        ['sending -> approved', SENDING, 'approved', 'illegal transition sending -> approved'],
        ['sending -> sending', SENDING, 'sending', 'illegal transition sending -> sending'],
        ['failed(permanent) -> sending', { ...FAILED_TRANSIENT, failureKind: 'permanent' }, 'sending', 'illegal transition failed(permanent) -> sending'],
        ['failed(permanent) -> failed', { ...FAILED_TRANSIENT, failureKind: 'permanent' }, 'failed', 'illegal transition failed(permanent) -> failed'],
        ['failed(expired) -> sending', { ...FAILED_TRANSIENT, failureKind: 'expired' }, 'sending', 'illegal transition failed(expired) -> sending'],
        ['failed(transient) -> executed', FAILED_TRANSIENT, 'executed', 'illegal transition failed(transient) -> executed'],
        ['failed(transient) -> approved (a retry claims the row directly)', FAILED_TRANSIENT, 'approved', 'illegal transition failed(transient) -> approved'],
        ['failed(permanent) -> unverified', { ...FAILED_TRANSIENT, failureKind: 'permanent' }, 'unverified', 'illegal transition failed(permanent) -> unverified'],
        ['failed(transient) -> unverified (a retry never checks first)', FAILED_TRANSIENT, 'unverified', 'illegal transition failed(transient) -> unverified'],
        ['approved -> unverified (an unknown outcome without a claim)', BASE_ACTION, 'unverified', 'illegal transition approved -> unverified'],
        ['executed -> unverified', { ...BASE_ACTION, state: 'executed' }, 'unverified', 'illegal transition executed -> unverified'],
        ['unverified -> sending (a resend without a check)', UNVERIFIED, 'sending', 'illegal transition unverified -> sending'],
        ['unverified -> unverified', UNVERIFIED, 'unverified', 'illegal transition unverified -> unverified'],
    ];
    for(const [name, prior, to, invariant] of illegal) {
        test(`rejects ${name} with an InvariantViolationError`, () => {
            let thrown: unknown;
            try {
                assertTransition(prior, to);
            } catch (err: unknown) {
                thrown = err;
            }
            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual({
                location: 'ApprovedOutboundActionBackend.assertTransition',
                invariant,
            });
        });
    }
});
