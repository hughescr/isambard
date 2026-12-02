import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { z } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { CheckpointManager } from '@/integrations/discord/inbox/checkpoint-manager';
import { createChannelId, createGuildId } from '@/integrations/discord/types';
import { SqliteOperationalStateBackend } from '@/storage/operational-state/sqlite-backend';
import type { OperationalStateKey } from '@/storage/operational-state/types';

interface StoredRow {
    owner:      string
    name:       string
    content:    string
    updated_at: string
}

const NOW = new Date('2026-09-24T01:02:03.456Z');
const schema = z.object({ n: z.number() });
const channelKey: OperationalStateKey = { owner: 'discord', name: 'channels/123/checkpoint' };
const WARNING = 'OperationalStateBackend.listByPrefix(): skipping undecodable row';

describe('SqliteOperationalStateBackend', () => {
    let db: Database;
    let backend: SqliteOperationalStateBackend;

    function rows(): StoredRow[] {
        return db.query<StoredRow, []>('SELECT * FROM operational_state ORDER BY owner, name').all();
    }

    function insertRaw(owner: string, name: string, content: string): void {
        db.query('INSERT INTO operational_state (owner, name, content, updated_at) VALUES ($owner, $name, $content, $updatedAt)').run({
            owner, name, content, updatedAt: 'x',
        });
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new SqliteOperationalStateBackend(db, () => NOW);
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('put', () => {
        test('writes exactly one row: owner, name, the value as JSON and the clock time', async () => {
            await backend.put(channelKey, { n: 1 });

            expect(rows()).toEqual([{
                owner: 'discord', name: 'channels/123/checkpoint', content: '{"n":1}', updated_at: '2026-09-24T01:02:03.456Z',
            }]);
        });

        test('uses the system clock when no clock is injected', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-10-01T00:00:00.500Z'));

            await new SqliteOperationalStateBackend(db).put(channelKey, { n: 1 });

            expect(rows()[0]?.updated_at).toBe('2026-10-01T00:00:00.500Z');
        });

        test('a second put for the same key replaces the content and the time', async () => {
            await backend.put(channelKey, { n: 1 });
            await new SqliteOperationalStateBackend(db, () => new Date('2026-09-25T00:00:00.000Z')).put(channelKey, { n: 2 });

            expect(rows()).toEqual([{
                owner: 'discord', name: 'channels/123/checkpoint', content: '{"n":2}', updated_at: '2026-09-25T00:00:00.000Z',
            }]);
        });

        test('the same name under each owner is a separate row', async () => {
            await backend.put({ owner: 'discord', name: 'dm/checkpoint' }, { n: 1 });
            await backend.put({ owner: 'bsky', name: 'dm/checkpoint' }, { n: 2 });

            expect(rows().map(row => [row.owner, row.content])).toEqual([['bsky', '{"n":2}'], ['discord', '{"n":1}']]);
        });

        test('rejects with the database error when the write fails', async () => {
            db.close();

            await expect(backend.put(channelKey, { n: 1 })).rejects.toThrow();
        });
    });

    describe('read', () => {
        test('a missing key is absent, whatever other keys exist', async () => {
            await backend.put({ owner: 'bsky', name: 'channels/123/checkpoint' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'channels/124/checkpoint' }, { n: 2 });

            await expect(backend.read(channelKey, schema)).resolves.toEqual({ status: 'absent' });
        });

        test('read returns what put wrote, immediately and for the same key only', async () => {
            await backend.put(channelKey, { n: 5 });
            await expect(backend.read(channelKey, schema)).resolves.toEqual({ status: 'valid', value: { n: 5 } });

            await backend.put(channelKey, { n: 6 });
            await expect(backend.read(channelKey, schema)).resolves.toEqual({ status: 'valid', value: { n: 6 } });
        });

        test('non-JSON content is stored byte for byte and read as invalid json', async () => {
            const text = '{oops é \u{1F600} \n\t%_';
            insertRaw('discord', 'channels/123/checkpoint', text);

            const read = await backend.read(channelKey, schema);

            expect(read).toEqual({ status: 'invalid', reason: 'json', error: expect.any(SyntaxError) });
            expect(rows()[0]?.content).toBe(text);
        });

        test('content that fails the schema is invalid schema', async () => {
            await backend.put(channelKey, { n: 'x' });

            const read = await backend.read(channelKey, schema);

            expect(read).toEqual({ status: 'invalid', reason: 'schema', error: expect.any(z.ZodError) });
        });

        test('rejects with the database error when the read fails', async () => {
            db.close();

            await expect(backend.read(channelKey, schema)).rejects.toThrow();
        });
    });

    describe('listByPrefix', () => {
        test('returns the decodable values under the prefix in name order, whatever the put order', async () => {
            await backend.put({ owner: 'discord', name: 'channels/2/checkpoint' }, { n: 2 });
            await backend.put({ owner: 'discord', name: 'channels/10/checkpoint' }, { n: 10 });
            await backend.put({ owner: 'discord', name: 'channels/1/checkpoint' }, { n: 1 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'channels/' }, schema)).resolves.toEqual([{ n: 1 }, { n: 10 }, { n: 2 }]);
        });

        test('excludes names outside the prefix and other owners', async () => {
            await backend.put({ owner: 'discord', name: 'channels/1/checkpoint' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'channel/1/checkpoint' }, { n: 2 });
            await backend.put({ owner: 'discord', name: 'xchannels/1/checkpoint' }, { n: 3 });
            await backend.put({ owner: 'bsky', name: 'channels/1/checkpoint' }, { n: 4 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'channels/' }, schema)).resolves.toEqual([{ n: 1 }]);
            await expect(backend.listByPrefix({ owner: 'bsky', name: 'channels/' }, schema)).resolves.toEqual([{ n: 4 }]);
        });

        test('a prefix equal to a whole name matches that row; the empty prefix matches every row of the owner', async () => {
            await backend.put({ owner: 'bsky', name: 'dm/checkpoint' }, { n: 1 });
            await backend.put({ owner: 'bsky', name: 'notifications/checkpoint' }, { n: 2 });

            await expect(backend.listByPrefix({ owner: 'bsky', name: 'dm/checkpoint' }, schema)).resolves.toEqual([{ n: 1 }]);
            await expect(backend.listByPrefix({ owner: 'bsky', name: '' }, schema)).resolves.toEqual([{ n: 1 }, { n: 2 }]);
        });

        test('% and _ in a prefix are literal, not wildcards', async () => {
            await backend.put({ owner: 'discord', name: 'a%b/1' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'axxb/2' }, { n: 2 });
            await backend.put({ owner: 'discord', name: 'a_b/3' }, { n: 3 });
            await backend.put({ owner: 'discord', name: 'azb/4' }, { n: 4 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'a%' }, schema)).resolves.toEqual([{ n: 1 }]);
            await expect(backend.listByPrefix({ owner: 'discord', name: 'a_' }, schema)).resolves.toEqual([{ n: 3 }]);
            await expect(backend.listByPrefix({ owner: 'discord', name: 'a%b/' }, schema)).resolves.toEqual([{ n: 1 }]);
        });

        test('matches by character, including multi-byte characters', async () => {
            await backend.put({ owner: 'discord', name: 'é\u{1F600}/1' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'é/2' }, { n: 2 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'é\u{1F600}' }, schema)).resolves.toEqual([{ n: 1 }]);
        });

        test('returns an empty list and logs nothing when no row matches', async () => {
            await expect(backend.listByPrefix({ owner: 'discord', name: 'channels/' }, schema)).resolves.toEqual([]);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('skips an undecodable row with one exact warning while the rows around it are returned', async () => {
            await backend.put({ owner: 'discord', name: 'channels/1/checkpoint' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'channels/2/checkpoint' }, { n: 'bad' });
            insertRaw('discord', 'channels/3/checkpoint', '{oops');
            await backend.put({ owner: 'discord', name: 'channels/4/checkpoint' }, { n: 4 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'channels/' }, schema)).resolves.toEqual([{ n: 1 }, { n: 4 }]);

            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).toHaveBeenNthCalledWith(1, {
                owner:  'discord',
                name:   'channels/2/checkpoint',
                reason: 'schema',
                err:    expect.any(z.ZodError),
                msg:    WARNING,
            });
            expect(mockLogger.warn).toHaveBeenNthCalledWith(2, {
                owner:  'discord',
                name:   'channels/3/checkpoint',
                reason: 'json',
                err:    expect.any(SyntaxError),
                msg:    WARNING,
            });
        });

        test('rejects with the database error when the query fails', async () => {
            db.close();

            await expect(backend.listByPrefix({ owner: 'discord', name: 'channels/' }, schema)).rejects.toThrow();
        });
    });

    describe('read-your-writes through the Discord checkpoint manager', () => {
        test('sequential receipt and handled updates lose no progress', async () => {
            const channelId = createChannelId('123456789012345678');
            const guildId = createGuildId('987654321098765432');
            const manager = new CheckpointManager({ store: backend });

            await manager.updateLastSeen(channelId, guildId, '2026-09-24T00:00:01.000Z', '200');
            await manager.updateHandled(channelId, '200', '2026-09-24T00:00:02.000Z');
            await manager.updateLastSeen(channelId, guildId, '2026-09-24T00:00:03.000Z', '300');

            expect(await manager.load(channelId)).toMatchObject({
                lastSeenAt:        '2026-09-24T00:00:03.000Z',
                lastSeenMessageId: '300',
                handled:           { messageId: '200', at: '2026-09-24T00:00:02.000Z' },
            });
            expect(rows()).toHaveLength(1);
        });
    });
});
