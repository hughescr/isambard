export class ConsumedCapacityMissingError extends Error {
    override readonly name = 'ConsumedCapacityMissingError';

    constructor(page: number) {
        super(`Scan page ${page}: missing or invalid consumed capacity`);
    }
}

export function requireConsumedReadUnits(units: number | undefined, page: number): number {
    if(units === undefined || !Number.isFinite(units) || units < 0) {
        throw new ConsumedCapacityMissingError(page);
    }
    return units;
}

/** Reserve from the time a page completed, then let work between pages pay down the debt. */
export function reserveReadUnits(completedAtMs: number, units: number, unitsPerSecond: number): number {
    return completedAtMs + units * 1000 / unitsPerSecond;
}

export async function waitForReadBudget(
    nextReadAtMs: number,
    now: () => number,
    sleep: (ms: number) => Promise<void>
): Promise<void> {
    const waitMs = nextReadAtMs - now();
    if(waitMs > 0) {
        await sleep(waitMs);
    }
}
