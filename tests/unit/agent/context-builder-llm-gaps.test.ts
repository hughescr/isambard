import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { createContextBuilder, type CalendarService } from '@/agent/context-builder';
import { CaldavTimeoutError } from '@/errors';
import type { BskyRejectionBackend } from '@/integrations/bsky';
import { MemoryToolBackend } from '@/storage/memory-tool/backend';
import { createMemoryPath } from '@/storage/memory-tool/types';

const NOW = new Date('2026-03-18T12:00:00.000Z');
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

let db: ReturnType<typeof createTestDatabase>;

beforeEach(() => {
    db = createTestDatabase();
});

afterEach(() => {
    db.close();
    jest.useRealTimers();
});

function backend() {
    const store = new MemoryToolBackend(db);
    store.list = mock(async () => ({ items: [] }));
    store.getStateItemsScored = mock(async () => []);
    store.searchByTimeRange = mock(async () => []);
    store.listByLayer = mock(async () => ({ items: [] }));
    return store;
}

function item(path: string, updatedAt: string) {
    return {
        path:        createMemoryPath(path),
        content:     `content of ${path}`,
        contentType: 'text/plain' as const,
        metadata:    {},
        createdAt:   updatedAt,
        updatedAt,
    };
}

describe('context builder LLM-mutant gaps', () => {
    test('a calendar timeout reporting 0 ms is described as 0 ms, not as unknown', async () => {
        const calendarService = {
            registry: { getAllCalendars: mock(async () => { throw new CaldavTimeoutError('timed out', { timeoutMs: 0, operation: 'connect' }); }) },
            client:   { getContextEvents: mock(async () => ({ events: [], failed: [], unavailable: [] })) },
        } as unknown as CalendarService;

        const result = await createContextBuilder({ backend: backend(), calendarService }).buildUserMessagePrefix('u');

        expect(result).toContain('[Calendar unavailable: connection to calendar server timed out after 0ms]');
    });

    test('summarised older events are headed by their own start and end ages, in that order', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(NOW);
        const store = backend();
        store.searchByTimeRange = mock(async () => [
            item('/events/old.md', '2026-03-18T05:00:00.000Z'),
            item('/events/new.md', '2026-03-18T11:00:00.000Z'),
        ]);
        const summarizeEventBatches = mock(async () => [{
            startTime: '2026-03-18T07:00:00.000Z',
            endTime:   '2026-03-18T10:00:00.000Z',
            count:     4,
            summary:   'batch summary text',
        }]);

        const result = await createContextBuilder({ backend: store, maxEventFullItems: 1, summarizeEventBatches }).buildUserMessagePrefix('u');

        expect(result).toContain('[Events from 5h ago to 2h ago (4 events)]\nbatch summary text');
    });

    test('a rejected DM lists every recipient handle, not just the first', async () => {
        const bskyRejectionBackend = {
            listRejections: mock(async () => [{
                type:             'dm',
                uuid:             'group-dm',
                text:             'hello all',
                recipientHandles: ['alice.bsky.social', 'bob.bsky.social', 'carol.bsky.social'],
                convoId:          'group-convo',
                reason:           'too chatty',
                rejectedAt:       '2026-03-18T09:00:00.000Z',
            }]),
        } as unknown as BskyRejectionBackend;

        const result = await createContextBuilder({ backend: backend(), bskyRejectionBackend }).buildPerchContext(NOW);

        expect(result).toContain('  Recipients: ["alice.bsky.social","bob.bsky.social","carol.bsky.social"]\n');
    });

    test('loadRecentEvents searches the 14 days ending at the supplied time, not the wall clock', async () => {
        const store = backend();

        await createContextBuilder({ backend: store }).loadRecentEvents(7, NOW);

        expect(store.searchByTimeRange).toHaveBeenCalledWith(
            new Date(NOW.getTime() - FOURTEEN_DAYS_MS).toISOString(),
            NOW.toISOString(),
            'events',
            { limit: 7 }
        );
    });

    test('perch recent events are loaded relative to the perch context time, not the wall clock', async () => {
        const store = backend();

        await createContextBuilder({ backend: store }).buildPerchContext(NOW);

        expect(store.searchByTimeRange).toHaveBeenCalledTimes(1);
        expect(store.searchByTimeRange).toHaveBeenCalledWith(
            new Date(NOW.getTime() - FOURTEEN_DAYS_MS).toISOString(),
            NOW.toISOString(),
            'events',
            { limit: 5 }
        );
    });
});
