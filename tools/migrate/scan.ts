import type { AttributeValue, ScanCommandInput, ScanCommandOutput } from '@aws-sdk/client-dynamodb';
import { requireConsumedReadUnits, reserveReadUnits, waitForReadBudget } from './pacing';

const THROTTLING = new Set<unknown>(['ProvisionedThroughputExceededException', 'ThrottlingException', 'RequestLimitExceeded']);
const RETRY_DELAYS_MS = [100, 200, 400];
const PAGE_SIZE = 100;

export class ScanThrottledError extends Error {
    override readonly name = 'ScanThrottledError';

    constructor(page: number, cause: unknown) {
        super(`Scan page ${page}: still throttled after ${RETRY_DELAYS_MS.length} retries`, { cause });
    }
}

export interface ScanOptions {
    table:              string
    consistent:         boolean
    readUnitsPerSecond: number
}

export interface ScanDeps {
    sendPage: (input: ScanCommandInput) => Promise<ScanCommandOutput>
    now:      () => number
    sleep:    (ms: number) => Promise<void>
    log:      (line: string) => void
    onPage:   (rows: Record<string, AttributeValue>[]) => Promise<void>
}

export interface ScanSummary {
    pages:      number
    items:      number
    units:      number
    cutoffMs:   number
    consistent: boolean
}

function isThrottle(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'name' in error && THROTTLING.has(error.name);
}

async function sendWithRetry(input: ScanCommandInput, page: number, deps: ScanDeps): Promise<ScanCommandOutput> {
    let attempt = 0;
    while(true) {
        try {
            // eslint-disable-next-line eslint/no-await-in-loop -- each attempt must settle before deciding whether to retry.
            return await deps.sendPage(input);
        } catch (error) {
            if(!isThrottle(error)) {
                throw error;
            }
            const delay = RETRY_DELAYS_MS.at(attempt);
            if(delay === undefined) {
                throw new ScanThrottledError(page, error);
            }
            // eslint-disable-next-line eslint/no-await-in-loop -- do not retry until the backoff expires.
            await deps.sleep(delay);
            attempt++;
        }
    }
}

export async function scanTable(options: ScanOptions, deps: ScanDeps): Promise<ScanSummary> {
    let input: ScanCommandInput = {
        TableName:              options.table,
        ConsistentRead:         options.consistent,
        ReturnConsumedCapacity: 'TOTAL',
        Limit:                  PAGE_SIZE,
    };
    let pages = 0;
    let items = 0;
    let units = 0;
    while(true) {
        pages++;
        // eslint-disable-next-line eslint/no-await-in-loop -- pagination requires the preceding cursor and capacity report.
        const page = await sendWithRetry(input, pages, deps);
        const completedAtMs = deps.now();
        const rows = page.Items ?? [];
        // eslint-disable-next-line eslint/no-await-in-loop -- persist this page even if its capacity report is missing.
        await deps.onPage(rows);
        const pageUnits = requireConsumedReadUnits(page.ConsumedCapacity?.CapacityUnits, pages);
        const cursor = page.LastEvaluatedKey;
        items += rows.length;
        units += pageUnits;
        deps.log(`Scan: ${pages} pages, ${items} items, ${units} read units`);
        if(cursor === undefined || Object.keys(cursor).length === 0) {
            return { pages, items, units, cutoffMs: completedAtMs, consistent: options.consistent };
        }
        const nextReadAtMs = reserveReadUnits(completedAtMs, pageUnits, options.readUnitsPerSecond);
        // eslint-disable-next-line eslint/no-await-in-loop -- pay this page's capacity debt before the next request.
        await waitForReadBudget(nextReadAtMs, deps.now, deps.sleep);
        input = { ...input, ExclusiveStartKey: cursor };
    }
}
