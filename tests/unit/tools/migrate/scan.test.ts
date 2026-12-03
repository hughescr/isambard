import { describe, expect, it, mock } from 'bun:test';
import type { ScanCommandInput, ScanCommandOutput } from '@aws-sdk/client-dynamodb';
import { ConsumedCapacityMissingError, waitForReadBudget } from '../../../../tools/migrate/pacing';
import { scanTable, ScanThrottledError } from '../../../../tools/migrate/scan';

const options = { table: 'source', consistent: true, readUnitsPerSecond: 5 };
const first = { PK: { S: 'first' } };
const last = { PK: { S: 'last' } };
const baseInput = { TableName: 'source', Limit: 100, ConsistentRead: true, ReturnConsumedCapacity: 'TOTAL' } satisfies ScanCommandInput;
const emptyPage: ScanCommandOutput = { $metadata: {}, ConsumedCapacity: { CapacityUnits: 0 } };

function fixture() {
    let time = 5000;
    const log = mock<(line: string) => void>();
    const onPage = mock<(items: NonNullable<ScanCommandOutput['Items']>) => Promise<void>>().mockResolvedValue(undefined);
    const sendPage = mock<(input: ScanCommandInput) => Promise<ScanCommandOutput>>();
    function advance(ms: number): void {
        time += ms;
    }
    const sleep = mock(async (ms: number) => {
        advance(ms);
    });
    return { advance, sendPage, now: () => time, sleep, log, onPage };
}

describe('migration scan', () => {
    it('paginates with the unchanged cursor, reserves the reported fractional units, and captures T0 after the last read', async () => {
        const deps = fixture();
        deps.sendPage.mockResolvedValueOnce({ ...emptyPage, Items: [first], LastEvaluatedKey: first, ConsumedCapacity: { CapacityUnits: 2.5 } });
        deps.sendPage.mockImplementationOnce(async () => {
            deps.advance(80);
            return { ...emptyPage, Items: [last], LastEvaluatedKey: {}, ConsumedCapacity: { CapacityUnits: 4 } };
        });
        deps.onPage.mockImplementation(async () => {
            deps.advance(100);
        });

        expect(await scanTable(options, deps)).toEqual({ pages: 2, items: 2, units: 6.5, cutoffMs: 5580, consistent: true });
        expect(deps.sendPage.mock.calls).toEqual([[baseInput], [{ ...baseInput, ExclusiveStartKey: first }]]);
        expect(deps.sleep.mock.calls).toEqual([[400]]);
        expect(deps.onPage.mock.calls).toEqual([[[first]], [[last]]]);
        expect(deps.log.mock.calls).toEqual([['Scan: 1 pages, 1 items, 2.5 read units'], ['Scan: 2 pages, 2 items, 6.5 read units']]);
    });

    it('walks an empty intermediate page without sleeping when no units were used', async () => {
        const deps = fixture();
        deps.sendPage.mockResolvedValueOnce({ ...emptyPage, LastEvaluatedKey: first }).mockResolvedValueOnce(emptyPage);
        expect(await scanTable({ ...options, consistent: false }, deps)).toEqual({ pages: 2, items: 0, units: 0, cutoffMs: 5000, consistent: false });
        expect(deps.sendPage.mock.calls).toEqual([
            [{ ...baseInput, ConsistentRead: false }], [{ ...baseInput, ConsistentRead: false, ExclusiveStartKey: first }],
        ]);
        expect(deps.sleep.mock.calls).toEqual([]);
        expect(deps.onPage.mock.calls).toEqual([[[]], [[]]]);
    });

    it.each([undefined, {}, { CapacityUnits: -1 }, { CapacityUnits: Number.NaN }])('aborts even on a final page with invalid capacity (%j)', async (capacity) => {
        const deps = fixture();
        deps.sendPage.mockResolvedValue({ $metadata: {}, Items: [first], ConsumedCapacity: capacity });
        await expect(scanTable(options, deps)).rejects.toBeInstanceOf(ConsumedCapacityMissingError);
        deps.sendPage.mockClear();
        await expect(scanTable(options, deps)).rejects.toThrow('Scan page 1: missing or invalid consumed capacity');
        expect(deps.sendPage).toHaveBeenCalledTimes(1);
        expect(deps.onPage.mock.calls).toEqual([[[first]], [[first]]]);
    });

    it('backs off on each throttled attempt and accepts the last allowed attempt', async () => {
        const deps = fixture();
        deps.sendPage
            .mockRejectedValueOnce({ name: 'ProvisionedThroughputExceededException' })
            .mockRejectedValueOnce({ name: 'ThrottlingException' })
            .mockRejectedValueOnce({ name: 'RequestLimitExceeded' })
            .mockResolvedValueOnce(emptyPage);
        expect(await scanTable(options, deps)).toEqual({ pages: 1, items: 0, units: 0, cutoffMs: 5700, consistent: true });
        expect(deps.sendPage.mock.calls).toEqual([[baseInput], [baseInput], [baseInput], [baseInput]]);
        expect(deps.sleep.mock.calls).toEqual([[100], [200], [400]]);
    });

    it('resends the identical input when a later page is throttled, neither skipping nor duplicating items', async () => {
        const deps = fixture();
        deps.sendPage
            .mockResolvedValueOnce({ ...emptyPage, Items: [first], LastEvaluatedKey: first })
            .mockRejectedValueOnce({ name: 'ThrottlingException' })
            .mockRejectedValueOnce({ name: 'ProvisionedThroughputExceededException' })
            .mockResolvedValueOnce({ ...emptyPage, Items: [last] });
        expect(await scanTable(options, deps)).toEqual({ pages: 2, items: 2, units: 0, cutoffMs: 5300, consistent: true });
        const resumed = { ...baseInput, ExclusiveStartKey: first };
        expect(deps.sendPage.mock.calls).toEqual([[baseInput], [resumed], [resumed], [resumed]]);
        expect(deps.sendPage.mock.calls[2]?.[0]).toBe(deps.sendPage.mock.calls[1]?.[0]);
        expect(deps.sendPage.mock.calls[3]?.[0]).toBe(deps.sendPage.mock.calls[1]?.[0]);
        expect(deps.sleep.mock.calls).toEqual([[100], [200]]);
        expect(deps.onPage.mock.calls).toEqual([[[first]], [[last]]]);
    });

    it('settles each page callback, backoff and read-budget wait before it sends the next request', async () => {
        const deps = fixture();
        const events: string[] = [];
        async function ticks(count: number): Promise<void> {
            for(let tick = 0; tick < count; tick++) {
                // eslint-disable-next-line eslint/no-await-in-loop -- each tick must settle before the next.
                await Promise.resolve();
            }
        }
        let call = 0;
        deps.sendPage.mockImplementation(async () => {
            events.push(`send@${deps.now()}`);
            call++;
            if(call === 1) {
                throw { name: 'ThrottlingException' };
            }
            return call === 2
                ? { ...emptyPage, Items: [first], LastEvaluatedKey: first, ConsumedCapacity: { CapacityUnits: 5 } }
                : { ...emptyPage, Items: [last] };
        });
        deps.sleep.mockImplementation(async (ms) => {
            await ticks(10);
            deps.advance(ms);
            events.push(`slept ${ms}`);
        });
        deps.onPage.mockImplementation(async () => {
            await ticks(30);
            events.push('page done');
        });

        expect(await scanTable(options, deps)).toEqual({ pages: 2, items: 2, units: 5, cutoffMs: 6100, consistent: true });
        expect(events).toEqual(['send@5000', 'slept 100', 'send@5100', 'page done', 'slept 1000', 'send@6100', 'page done']);
    });

    it('reports the page and cause of a throttling failure', async () => {
        const deps = fixture();
        const cause = { name: 'ThrottlingException' };
        deps.sendPage.mockRejectedValue(cause);
        const failure: unknown = await scanTable(options, deps).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(ScanThrottledError);
        expect(failure).toMatchObject({ name: 'ScanThrottledError', message: 'Scan page 1: still throttled after 3 retries', cause });
    });

    it('stops after three retries with a typed failure', async () => {
        const deps = fixture();
        deps.sendPage.mockRejectedValue({ name: 'ThrottlingException' });
        await expect(scanTable(options, deps)).rejects.toBeInstanceOf(ScanThrottledError);
        expect(deps.sendPage).toHaveBeenCalledTimes(4);
        expect(deps.sleep.mock.calls).toEqual([[100], [200], [400]]);
    });

    it.each([null, 'throttle', { name: 'AccessDeniedException' }])('never retries a non-throttling error (%j)', async (error) => {
        const deps = fixture();
        deps.sendPage.mockRejectedValue(error);
        await expect(scanTable(options, deps)).rejects.toBe(error);
        expect(deps.sendPage).toHaveBeenCalledTimes(1);
        expect(deps.sleep).not.toHaveBeenCalled();
    });
});

describe('migration read-budget pacing', () => {
    it.each([
        [10, 9, [1]],
        [10, 10, []],
        [10, 11, []],
    ] as const)('with the next read due at %d and now %d, sleeps %j', async (nextReadAtMs, now, expected) => {
        const sleep = mock(async (_ms: number) => {});
        await waitForReadBudget(nextReadAtMs, () => now, sleep);
        expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([...expected]);
    });

    it('does not return until the sleep has finished', async () => {
        let slept = false;
        await waitForReadBudget(10, () => 0, async () => {
            await Promise.resolve();
            await Promise.resolve();
            slept = true;
        });
        expect(slept).toBe(true);
    });

    it('names its capacity error', () => {
        expect(new ConsumedCapacityMissingError(3)).toMatchObject({ name: 'ConsumedCapacityMissingError', message: 'Scan page 3: missing or invalid consumed capacity' });
    });
});
