import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { createContextBuilder } from '@/agent/context-builder';
import type { BskyRejectionBackend } from '@/integrations/bsky';
import { MemoryToolBackend } from '@/storage/memory-tool/backend';

const NOW = new Date('2026-03-18T12:00:00.000Z');
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

let db: ReturnType<typeof createTestDatabase>;

beforeEach(() => {
    db = createTestDatabase();
});

afterEach(() => {
    db.close();
});

function backend() {
    const store = new MemoryToolBackend(db);
    store.getStateItemsScored = mock(async () => []);
    store.searchByTimeRange = mock(async () => []);
    store.listByLayer = mock(async () => ({ items: [] }));
    return store;
}

describe('context builder LLM-mutant gaps', () => {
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
