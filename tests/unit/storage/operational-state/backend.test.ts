import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import { z } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { CheckpointManager } from '@/integrations/discord/inbox/checkpoint-manager';
import { createChannelId, createGuildId } from '@/integrations/discord/types';
import { OperationalStateBackend } from '@/storage/operational-state/backend';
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

describe('OperationalStateBackend', () => {
    let db: Database;
    let backend: OperationalStateBackend;

    function rows(): StoredRow[] {
        return db.query<StoredRow, []>('SELECT * FROM operational_state ORDER BY owner, name').all();
    }

    function insertRaw(owner: string, name: string, content: string): void {
        db.query('INSERT INTO operational_state (owner, name, content, updated_at) VALUES ($owner, $name, $content, $updatedAt)').run({
            owner, name, content, updatedAt: 'x',
        });
    }

    /** Puts one row per name under owner `discord`, the value `{ n: <index in names> }`. */
    async function putAll(names: string[]): Promise<void> {
        await Promise.all(names.map(async (name, index) => backend.put({ owner: 'discord', name }, { n: index })));
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new OperationalStateBackend(db, () => NOW);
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

            await new OperationalStateBackend(db).put(channelKey, { n: 1 });

            expect(rows()[0]?.updated_at).toBe('2026-10-01T00:00:00.500Z');
        });

        test('a second put for the same key replaces the content and the time', async () => {
            await backend.put(channelKey, { n: 1 });
            await new OperationalStateBackend(db, () => new Date('2026-09-25T00:00:00.000Z')).put(channelKey, { n: 2 });

            expect(rows()).toEqual([{
                owner: 'discord', name: 'channels/123/checkpoint', content: '{"n":2}', updated_at: '2026-09-25T00:00:00.000Z',
            }]);
        });

        test('the same name under each owner is a separate row', async () => {
            await backend.put({ owner: 'discord', name: 'dm/checkpoint' }, { n: 1 });
            await backend.put({ owner: 'bsky', name: 'dm/checkpoint' }, { n: 2 });

            expect(rows().map(row => [row.owner, row.content])).toEqual([['bsky', '{"n":2}'], ['discord', '{"n":1}']]);
        });

        test('a plain string that does not look like JSON is stored JSON-encoded and reads back as the same string', async () => {
            await backend.put(channelKey, 'hello world');

            expect(rows()[0]?.content).toBe('"hello world"');
            await expect(backend.read(channelKey, z.string())).resolves.toEqual({ status: 'valid', value: 'hello world' });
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

        test('a prefix with an embedded NUL matches only the names that start with all of it', async () => {
            await putAll(['a\u0000b2', 'a\u0000b1', 'a\u0000c', 'a\u0000', 'a', 'a\u0000a9', 'a\u0000b']);

            // 'a\0b' itself, then 'a\0b1', then 'a\0b2'; 'a\0c', 'a\0a9', 'a\0' and 'a' are outside.
            await expect(backend.listByPrefix({ owner: 'discord', name: 'a\u0000b' }, schema)).resolves.toEqual([{ n: 6 }, { n: 1 }, { n: 0 }]);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('a sibling that shares a shorter prefix but not the full one is excluded on both sides', async () => {
            await putAll(['chan/1', 'chan/', 'chan.', 'chan0', 'chanX', 'cha', 'chan/\u{10FFFF}']);

            // In name order: 'chan/', 'chan/1', 'chan/\u{10FFFF}'. 'chan.' sorts below the prefix and 'chan0' (the exclusive bound) above it.
            await expect(backend.listByPrefix({ owner: 'discord', name: 'chan/' }, schema)).resolves.toEqual([{ n: 1 }, { n: 0 }, { n: 6 }]);
        });

        test('the successor is taken on the last character: names starting with the prefix are in, the next character is out', async () => {
            await backend.put({ owner: 'discord', name: 'ab' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'abz' }, { n: 2 });
            await backend.put({ owner: 'discord', name: 'ac' }, { n: 3 });
            await backend.put({ owner: 'discord', name: 'aa' }, { n: 4 });
            await backend.put({ owner: 'discord', name: 'b' }, { n: 5 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'ab' }, schema)).resolves.toEqual([{ n: 1 }, { n: 2 }]);
        });

        test('a prefix ending in the highest code point is bounded by the successor of the character before it', async () => {
            const top = '\u{10FFFF}';
            await putAll([`a${top}`, `a${top}${top}`, `a${top}z`, 'a', 'b', 'a\u{10FFFE}', 'aa', 'ab']);

            // The prefix itself, then 'z' (0x7A) before U+10FFFF (0xF4 ...) as the next character; the rest sort outside.
            await expect(backend.listByPrefix({ owner: 'discord', name: `a${top}` }, schema)).resolves.toEqual([{ n: 0 }, { n: 2 }, { n: 1 }]);
        });

        test('a prefix ending one below the highest code point is bounded by the highest code point, not carried', async () => {
            await putAll(['a\u{10FFFE}', 'a\u{10FFFE}x', 'a\u{10FFFF}', 'a\u{10FFFF}x', 'b']);

            await expect(backend.listByPrefix({ owner: 'discord', name: 'a\u{10FFFE}' }, schema)).resolves.toEqual([{ n: 0 }, { n: 1 }]);
        });

        test('a prefix of only the highest code point has no upper bound', async () => {
            const top = '\u{10FFFF}';
            await backend.put({ owner: 'discord', name: top }, { n: 1 });
            await backend.put({ owner: 'discord', name: `${top}${top}` }, { n: 2 });
            await backend.put({ owner: 'discord', name: `${top}x` }, { n: 3 });
            await backend.put({ owner: 'discord', name: '\u{10FFFE}z' }, { n: 4 });
            await backend.put({ owner: 'bsky', name: top }, { n: 5 });

            await expect(backend.listByPrefix({ owner: 'discord', name: top }, schema)).resolves.toEqual([{ n: 1 }, { n: 3 }, { n: 2 }]);
        });

        test('a prefix ending just below the surrogate range is bounded by U+E000, not by a lone surrogate', async () => {
            await backend.put({ owner: 'discord', name: 'a\u{D7FF}' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'a\u{D7FF}\u{10000}' }, { n: 2 });
            await backend.put({ owner: 'discord', name: 'a\u{E000}' }, { n: 3 });
            await backend.put({ owner: 'discord', name: 'a\u{D7FE}' }, { n: 4 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'a\u{D7FF}' }, schema)).resolves.toEqual([{ n: 1 }, { n: 2 }]);
        });

        test('a prefix holding a lone surrogate is made well-formed first, so it matches names starting with U+FFFD', async () => {
            await backend.put({ owner: 'discord', name: '\u{FFFD}a' }, { n: 1 });
            await backend.put({ owner: 'discord', name: '\u{FFFE}' }, { n: 2 });
            await backend.put({ owner: 'discord', name: '\u{FFFC}' }, { n: 3 });

            await expect(backend.listByPrefix({ owner: 'discord', name: '\u{D800}' }, schema)).resolves.toEqual([{ n: 1 }]);
        });

        test('a prefix that ends in an astral character is bounded by the next code point, byte-wise', async () => {
            await backend.put({ owner: 'discord', name: '\u{10000}' }, { n: 1 });
            await backend.put({ owner: 'discord', name: '\u{10000}x' }, { n: 2 });
            await backend.put({ owner: 'discord', name: '\u{10001}' }, { n: 3 });
            await backend.put({ owner: 'discord', name: '\u{FFFF}' }, { n: 4 });

            await expect(backend.listByPrefix({ owner: 'discord', name: '\u{10000}' }, schema)).resolves.toEqual([{ n: 1 }, { n: 2 }]);
        });

        test('orders by the column\'s binary (UTF-8 byte) order: mixed case, non-ASCII, and U+E000 before U+10000', async () => {
            db.run('PRAGMA reverse_unordered_selects = ON');
            await putAll(['b', 'B', 'é', 'a', '\u{10000}', '\u{E000}', 'A', 'z', '\u{FFFF}', '']);

            // Expected name order: '' 'A' 'B' 'a' 'b' 'z' 'é' U+E000 U+FFFF U+10000 (JavaScript's UTF-16 sort would put U+10000 before U+E000).
            await expect(backend.listByPrefix({ owner: 'discord', name: '' }, schema)).resolves.toEqual(
                [9, 6, 1, 3, 0, 7, 2, 5, 8, 4].map(n => ({ n }))
            );
        });

        test('with a prefix, the order is by name even when the put order and the unordered scan order are reversed', async () => {
            db.run('PRAGMA reverse_unordered_selects = ON');
            await backend.put({ owner: 'discord', name: 'k/3' }, { n: 3 });
            await backend.put({ owner: 'discord', name: 'k/1' }, { n: 1 });
            await backend.put({ owner: 'discord', name: 'k/2' }, { n: 2 });

            await expect(backend.listByPrefix({ owner: 'discord', name: 'k/' }, schema)).resolves.toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
        });

        test('the query is a search on both key parts: owner and a name range', async () => {
            const query = spyOn(db, 'query');

            await backend.listByPrefix({ owner: 'discord', name: 'channels/' }, schema);

            const sql = String(query.mock.calls[0]?.[0]);
            expect(sql).toContain('ORDER BY name');
            const plan = db.query<{ detail: string }, { owner: string, lower: string, upper: string }>(`EXPLAIN QUERY PLAN ${sql}`).all({
                owner: 'discord', lower: 'channels/', upper: 'channels0',
            });
            expect(plan.map(step => step.detail)).toEqual(['SEARCH operational_state USING PRIMARY KEY (owner=? AND name>? AND name<?)']);
        });

        test('with no upper bound the query still searches on owner and the lower name bound, in key order without a sort', async () => {
            const query = spyOn(db, 'query');

            await backend.listByPrefix({ owner: 'discord', name: '\u{10FFFF}' }, schema);

            const sql = String(query.mock.calls[0]?.[0]);
            const plan = db.query<{ detail: string }, { owner: string, lower: string }>(`EXPLAIN QUERY PLAN ${sql}`).all({
                owner: 'discord', lower: '\u{10FFFF}',
            });
            expect(plan.map(step => step.detail)).toEqual(['SEARCH operational_state USING PRIMARY KEY (owner=? AND name>?)']);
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
