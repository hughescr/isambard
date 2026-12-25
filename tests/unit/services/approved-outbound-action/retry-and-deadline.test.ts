/**
 * When a refused send is tried again, and when an approved action is given up: the executor on the
 * real store and the real health record. Only the sends, the destination checks and the clock are fake.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { BskyAuthError, BskyRateLimitError, WildDuckError } from '@/errors';
import { ApprovedOutboundActionBackend } from '@/services/approved-outbound-action/backend';
import { MIN_RETRY_DELAY_MS, createApprovedOutboundActionExecutor, type ApprovedOutboundActionExecutor } from '@/services/approved-outbound-action/executor';
import { createApprovedActionOutcomeReporter } from '@/services/approved-outbound-action/outcome-reporter';
import { SEND_WINDOW_MS, type ApprovedOutboundAction, type DeliveryCheck } from '@/services/approved-outbound-action/types';
import { ServiceHealthRegistryImpl } from '@/services/health-registry';
import type { ServiceLogger } from '@/services/types';
import { createExpiryJob } from '@/storage/sqlite/expiry-job';

const ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const ID_2 = 'bbbbbbbb-1111-4222-8333-444444444444';
const ID_3 = 'cccccccc-1111-4222-8333-444444444444';
const CLAIM_ID = '11111111-2222-4333-8444-555555555555';
const APPROVED_AT = '2026-03-30T10:00:00.000Z';
const START = Date.parse(APPROVED_AT);
const MINUTE = 60_000;
/** The revision of a send refused at the approval, on a clock that stands still: 1 ms for the claim and 1 ms for the refusal. */
const REFUSED_AT = 2;
const NOTHING = { executed: 0, failed: 0, unverified: 0 };
const REFUSED = { executed: 0, failed: 1, unverified: 0 };
const SENT = { executed: 1, failed: 0, unverified: 0 };

const APPROVED: ApprovedOutboundAction = {
    id:           ID,
    state:        'approved',
    type:         'bsky_reply',
    params:       { text: 'hello' },
    approvalCard: { channelId: '1283746501928374650', messageId: '1419283746501928374' },
    createdAt:    APPROVED_AT,
    updatedAt:    APPROVED_AT,
};
const CLAIMED_BEFORE = { ...APPROVED, firstClaimedAt: APPROVED_AT, lastError: 'slow down' };
const REFUSED_ROW: ApprovedOutboundAction = { ...CLAIMED_BEFORE, state: 'failed', failureKind: 'transient' };
const UNVERIFIED_ROW: ApprovedOutboundAction = { ...CLAIMED_BEFORE, state: 'unverified', ambiguousSends: 1 };

let db: Database;
let backend: ApprovedOutboundActionBackend;
let registry: ServiceHealthRegistryImpl;
let send: ReturnType<typeof mock<() => Promise<void>>>;
let check: ReturnType<typeof mock<() => Promise<DeliveryCheck>>>;
let logger: Record<keyof ServiceLogger, ReturnType<typeof mock<(obj: object, msg: string) => void>>>;
let onOutcomeRecorded: ReturnType<typeof mock<() => void>>;
let executor: ApprovedOutboundActionExecutor;

/** Set the clock to `sinceApproval` milliseconds after the approval. */
function at(sinceApproval: number): void {
    jest.setSystemTime(new Date(START + sinceApproval));
}

function refuseWith(err: Error): void {
    send.mockImplementation(async () => {
        throw err;
    });
}

function reconnect(): void {
    registry.sendEvent('bsky', { type: 'CONNECTION_LOST' });
    registry.sendEvent('bsky', { type: 'CONNECT_SUCCESS' });
}

beforeEach(() => {
    jest.useFakeTimers();
    at(-MINUTE);
    db = createTestDatabase();
    backend = new ApprovedOutboundActionBackend(db);
    logger = { debug: mock(() => undefined), info: mock(() => undefined), warn: mock(() => undefined), error: mock(() => undefined) };
    registry = new ServiceHealthRegistryImpl({ logger });
    registry.sendEvent('bsky', { type: 'CONFIGURE' });
    registry.sendEvent('bsky', { type: 'CONNECT_SUCCESS' });
    send = mock(async () => undefined);
    check = mock(async (): Promise<DeliveryCheck> => ({ verdict: 'delivered' }));
    onOutcomeRecorded = mock(() => undefined);
    const verifier = { check, contentKey: () => undefined };
    executor = createApprovedOutboundActionExecutor({
        backend,
        registry,
        executors: { bsky_reply: send, bsky_dm: send, email_send: send },
        verifiers: { bsky_reply: verifier, bsky_dm: verifier, email_send: verifier },
        logger,
        onOutcomeRecorded,
    });
    at(0);
});

afterEach(() => {
    registry.stop();
    db.close();
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe('a refused send', () => {
    test('is tried again after 15 minutes, though its service never went offline', async () => {
        await backend.create(APPROVED);
        refuseWith(new BskyRateLimitError('slow down'));
        expect(await executor.executeOnce()).toEqual(REFUSED);

        send.mockImplementation(async () => undefined);
        at(REFUSED_AT + (15 * MINUTE) - 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        expect(send).toHaveBeenCalledTimes(1);

        at(REFUSED_AT + (15 * MINUTE));
        expect(await executor.executeOnce()).toEqual(SENT);
        expect(send).toHaveBeenCalledTimes(2);
        expect(await backend.get(ID)).toMatchObject({ state: 'executed', firstClaimedAt: APPROVED_AT });
        expect(MIN_RETRY_DELAY_MS).toBe(15 * MINUTE);
    });

    test('waits as long again as it has been failing', async () => {
        await backend.create(APPROVED);
        refuseWith(new BskyRateLimitError('slow down'));
        await executor.executeOnce();
        at(20 * MINUTE);
        expect(await executor.executeOnce()).toEqual(REFUSED);

        // Refused again 1 ms after that claim, so it had been failing for 20 minutes and 1 ms.
        at((40 * MINUTE) + 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        at((40 * MINUTE) + 2);
        expect(await executor.executeOnce()).toEqual(REFUSED);
        expect(send).toHaveBeenCalledTimes(3);
    });

    test('is tried again at once when its service came back after the failure', async () => {
        await backend.create(APPROVED);
        refuseWith(new BskyAuthError('session expired'));
        await executor.executeOnce();

        // Online since before the failure, or since the same instant, is not back after it.
        at(REFUSED_AT);
        reconnect();
        expect(await executor.executeOnce()).toEqual(NOTHING);

        at(REFUSED_AT + 1);
        reconnect();
        expect(await executor.executeOnce()).toEqual(REFUSED);
        expect(await executor.executeOnce()).toEqual(NOTHING);
    });

    test('is tried only once more at once while each login succeeds and the send is refused again', async () => {
        await backend.create(APPROVED);
        refuseWith(new BskyAuthError('session expired'));
        await executor.executeOnce();

        at(1000);
        reconnect();
        expect(await executor.executeOnce()).toEqual(REFUSED);
        for(const second of [2, 3, 4]) {
            at(second * 1000);
            reconnect();
            // eslint-disable-next-line no-await-in-loop -- each pass follows its own reconnection
            expect(await executor.executeOnce()).toEqual(NOTHING);
        }

        // The early try was refused 1 ms after its claim.
        at((15 * MINUTE) + 1000);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        at((15 * MINUTE) + 1001);
        expect(await executor.executeOnce()).toEqual(REFUSED);

        // That try waited its turn, so the next recovery may bring one forward again.
        at((15 * MINUTE) + 2000);
        reconnect();
        expect(await executor.executeOnce()).toEqual(REFUSED);
        at((15 * MINUTE) + 3000);
        reconnect();
        expect(await executor.executeOnce()).toEqual(NOTHING);
        expect(send).toHaveBeenCalledTimes(4);
    });

    test('is tried again by a service that this process never saw online only after the wait', async () => {
        await backend.create({ ...REFUSED_ROW, type: 'email_send' });
        registry.sendEvent('email', { type: 'CONFIGURE' });
        spyOn(registry, 'isAvailable').mockReturnValue(true);

        at((15 * MINUTE) - 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        at(15 * MINUTE);
        expect(await executor.executeOnce()).toEqual(SENT);
    });

    test.each([
        ['Bluesky', 'bsky_reply', new BskyRateLimitError('slow down', { retryAtMs: START + (40 * MINUTE) })],
        ['WildDuck', 'email_send', new WildDuckError('slow down', { status: 429, kind: 'http', retryAtMs: START + (40 * MINUTE) })],
    ] as const)('waits longer when %s names a later time', async (_service, type, err) => {
        registry.sendEvent('email', { type: 'CONFIGURE' });
        registry.sendEvent('email', { type: 'CONNECT_SUCCESS' });
        at(1);
        await backend.create({ ...APPROVED, type });
        refuseWith(err);
        await executor.executeOnce();

        at((40 * MINUTE) - 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        at(40 * MINUTE);
        expect(await executor.executeOnce()).toEqual(REFUSED);
    });

    test('drops the server\'s time once the action is no longer open', async () => {
        await backend.create(APPROVED);
        refuseWith(new BskyRateLimitError('slow down', { retryAtMs: START + (40 * MINUTE) }));
        await executor.executeOnce();
        spyOn(backend, 'listOpen').mockResolvedValueOnce([]);
        expect(await executor.executeOnce()).toEqual(NOTHING);

        at(REFUSED_AT + (15 * MINUTE));
        expect(await executor.executeOnce()).toEqual(REFUSED);
    });

    test('keeps the server\'s time when the outcome is written only on a later pass', async () => {
        await backend.create(APPROVED);
        refuseWith(new BskyRateLimitError('slow down', { retryAtMs: START + (40 * MINUTE) }));
        spyOn(backend, 'settleClaim').mockImplementationOnce(async () => {
            throw new Error('disk full');
        });
        await expect(executor.executeOnce()).rejects.toThrow('disk full');
        expect(await executor.executeOnce()).toEqual(REFUSED);

        at((40 * MINUTE) - 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
    });

    test.each([
        ['earlier than the usual wait', new BskyRateLimitError('slow down', { retryAtMs: START + MINUTE })],
        ['that is no number', new BskyRateLimitError('slow down', { retryAtMs: String(START + (40 * MINUTE)) })],
        ['on an error that is no rate limit', new BskyAuthError('session expired', { retryAtMs: START + (40 * MINUTE) })],
    ])('ignores a server time %s', async (_label, err) => {
        await backend.create(APPROVED);
        refuseWith(err);
        await executor.executeOnce();

        at(REFUSED_AT + (15 * MINUTE) - 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        at(REFUSED_AT + (15 * MINUTE));
        expect(await executor.executeOnce()).toEqual(REFUSED);
    });

    test('waits for the server\'s time, but not for the rest of the usual wait, when its service comes back', async () => {
        await backend.create(APPROVED);
        refuseWith(new BskyRateLimitError('slow down', { retryAtMs: START + (10 * MINUTE) }));
        await executor.executeOnce();
        at(MINUTE);
        reconnect();
        expect(await executor.executeOnce()).toEqual(NOTHING);

        at((10 * MINUTE) - 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        at(10 * MINUTE);
        expect(await executor.executeOnce()).toEqual(REFUSED);
        expect(send).toHaveBeenCalledTimes(2);
    });

    test('whose outcome is unknown is not sent when its service comes back, only checked', async () => {
        await backend.create(UNVERIFIED_ROW);
        check.mockResolvedValue({ verdict: 'undetermined', reason: 'no answer' });
        at(5 * MINUTE);
        reconnect();

        expect(await executor.executeOnce()).toEqual(NOTHING);
        expect(check).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
    });

    test('that is due waits while its service is down', async () => {
        await backend.create(REFUSED_ROW);
        registry.sendEvent('bsky', { type: 'CONNECTION_LOST' });
        at(15 * MINUTE);

        expect(await executor.executeOnce()).toEqual(NOTHING);
        expect(await backend.get(ID)).toEqual(REFUSED_ROW);
    });

    test('that the platform rejected for good is never tried again', async () => {
        await backend.create({ ...REFUSED_ROW, failureKind: 'permanent' });
        at(60 * MINUTE);
        reconnect();

        expect(await executor.executeOnce()).toEqual(NOTHING);
        expect(send).not.toHaveBeenCalled();
    });
});

describe('an action approved three days ago', () => {
    const expired = { state: 'failed', failureKind: 'expired', outcomeReportPending: true, updatedAt: new Date(START + SEND_WINDOW_MS).toISOString() } as const;

    test.each([
        ['never tried', APPROVED, { ...APPROVED, ...expired }],
        ['refused', REFUSED_ROW, { ...REFUSED_ROW, ...expired }],
        ['of unknown outcome', UNVERIFIED_ROW, { ...UNVERIFIED_ROW, ...expired }],
    ])('and %s is closed and reported, not sent or checked', async (_label, row, closed) => {
        await backend.create(row);
        at(SEND_WINDOW_MS);
        reconnect();

        expect(await executor.executeOnce()).toEqual(REFUSED);

        expect(await backend.get(ID)).toEqual(closed);
        expect(send).not.toHaveBeenCalled();
        expect(check).not.toHaveBeenCalled();
        expect(onOutcomeRecorded).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            { actionId: ID, type: 'bsky_reply', state: row.state },
            'Approved outbound action given up: it was approved more than 3 days ago'
        );
        expect(await executor.executeOnce()).toEqual(NOTHING);
    });

    test('is closed while its service is down', async () => {
        await backend.create(APPROVED);
        registry.sendEvent('bsky', { type: 'CONNECTION_LOST' });

        at(SEND_WINDOW_MS - 1);
        expect(await executor.executeOnce()).toEqual(NOTHING);
        at(SEND_WINDOW_MS);
        expect(await executor.executeOnce()).toEqual(REFUSED);
        expect(SEND_WINDOW_MS).toBe(3 * 24 * 60 * MINUTE);
    });

    test('is sent until its last moment', async () => {
        await backend.create(APPROVED);
        at(SEND_WINDOW_MS - 1);

        expect(await executor.executeOnce()).toEqual(SENT);
    });

    test.each([
        ['its claim', CLAIM_ID],
        ['no claim', undefined],
    ])('and still being sent under %s is left alone', async (_label, claimId) => {
        const sending: ApprovedOutboundAction = { ...APPROVED, state: 'sending', claimId, firstClaimedAt: APPROVED_AT, updatedAt: new Date(START + SEND_WINDOW_MS - 1).toISOString() };
        await backend.create(sending);
        at(SEND_WINDOW_MS);

        expect(await executor.executeOnce()).toEqual(NOTHING);
        expect(await backend.get(ID)).toEqual({ ...sending });
    });

    test('while an earlier row was being sent is closed instead of sent', async () => {
        await backend.create(APPROVED);
        await backend.create({ ...APPROVED, id: ID_2 });
        at(SEND_WINDOW_MS - 1);
        send.mockImplementation(async () => {
            at(SEND_WINDOW_MS);
        });

        expect(await executor.executeOnce()).toEqual({ executed: 1, failed: 1, unverified: 0 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(await backend.get(ID_2)).toMatchObject({ state: 'failed', failureKind: 'expired' });
    });

    test('while an earlier row was being sent stops the pass before the next send when it cannot be closed', async () => {
        await backend.create(APPROVED);
        await backend.create({ ...APPROVED, id: ID_2 });
        await backend.create({ ...APPROVED, id: ID_3, createdAt: new Date(START + SEND_WINDOW_MS).toISOString() });
        at(SEND_WINDOW_MS - 1);
        send.mockImplementation(async () => {
            at(SEND_WINDOW_MS);
        });
        spyOn(backend, 'expire').mockRejectedValue(new Error('disk full'));

        await expect(executor.executeOnce()).rejects.toThrow('disk full');
        expect(send).toHaveBeenCalledTimes(1);
        expect(await backend.get(ID_3)).toMatchObject({ state: 'approved' });
    });

    test('while its destination was being checked is closed instead of sent again', async () => {
        await backend.create(UNVERIFIED_ROW);
        at(SEND_WINDOW_MS - 1);
        check.mockImplementation(async () => {
            at(SEND_WINDOW_MS);
            return { verdict: 'not-delivered' };
        });

        expect(await executor.executeOnce()).toEqual(REFUSED);
        expect(send).not.toHaveBeenCalled();
        expect(await backend.get(ID)).toMatchObject({ state: 'failed', failureKind: 'expired', ambiguousSends: 1 });
    });

    test('that was decided elsewhere meanwhile is not reported again', async () => {
        await backend.create(APPROVED);
        at(SEND_WINDOW_MS);
        spyOn(backend, 'expire').mockResolvedValue(undefined);

        expect(await executor.executeOnce()).toEqual(NOTHING);
        expect(onOutcomeRecorded).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });

    test('and found by a start after its row\'s 30 days is reported once, never sent, and then deleted', async () => {
        await backend.create(REFUSED_ROW);
        at(31 * 24 * 60 * MINUTE);
        reconnect();
        const expiry = createExpiryJob({
            db,
            now:    Date.now,
            hooks:  { deleteExpiredOutbox: () => 0, deleteExpiredApprovedActions: nowSeconds => backend.deleteExpired(nowSeconds) },
            logger: { info: () => undefined, error: () => undefined },
        });
        const deliver = mock(async (_action: ApprovedOutboundAction) => true);
        const reporter = createApprovedActionOutcomeReporter({ backend, deliver, logger });

        // The first expiry pass runs before the executor and the reporter start.
        expect(expiry.runOnce()).toMatchObject({ deleted: { approved_actions: 0 }, failed: [] });
        expect(await executor.executeOnce()).toEqual(REFUSED);
        expect(expiry.runOnce().deleted.approved_actions).toBe(0);
        await reporter.reportOnce();
        expect(expiry.runOnce().deleted.approved_actions).toBe(1);
        await reporter.reportOnce();

        expect(send).not.toHaveBeenCalled();
        expect(deliver.mock.calls).toEqual([[{ ...REFUSED_ROW, failureKind: 'expired', outcomeReportPending: true, updatedAt: new Date().toISOString() }]]);
        expect(await backend.get(ID)).toBeUndefined();
    });

    test('stops the pass before any send when it cannot be closed', async () => {
        await backend.create(APPROVED);
        await backend.create({ ...APPROVED, id: ID_2, createdAt: new Date(START + SEND_WINDOW_MS).toISOString() });
        at(SEND_WINDOW_MS);
        spyOn(backend, 'expire').mockImplementation(async () => {
            throw new Error('disk full');
        });

        await expect(executor.executeOnce()).rejects.toThrow('disk full');
        expect(send).not.toHaveBeenCalled();
        expect(onOutcomeRecorded).not.toHaveBeenCalled();
    });
});
