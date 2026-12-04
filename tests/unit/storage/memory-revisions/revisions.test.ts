import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { ensureMemoryFts } from '@/storage/memory-fts/fts-index';
import { EXCERPT_MAX_CHARS, searchMemoryKeywords } from '@/storage/memory-fts/search';
import { getRevision } from '@/storage/memory-revisions/get-revision';
import { listRevisions, PREVIEW_MAX_CHARS } from '@/storage/memory-revisions/list-revisions';
import { ensureMemoryRevisionsFts } from '@/storage/memory-revisions/revisions-fts';
import { createMemoryPath } from '@/storage/memory-tool/types';

const NOW = 1000;

let db: Database;

beforeEach(() => {
    db = createTestDatabase();
    ensureMemoryRevisionsFts(db);
});

afterEach(() => {
    jest.restoreAllMocks();
    db.close();
});

interface RevisionFixture {
    path?:            string
    content?:         string
    contentType?:     string
    metadata?:        string
    tags?:            string
    createdAt?:       string
    sourceUpdatedAt?: string
    supersededAt?:    string
    cause?:           'update' | 'delete'
}

/** Writes a revision row directly, as the capture triggers would, and returns its id. */
function addRevision(fixture: RevisionFixture = {}): number {
    return db.query(
        `INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause)
         VALUES ($path, $content, $contentType, $metadata, $tags, $createdAt, $sourceUpdatedAt, $supersededAt, $cause)`
    ).run({
        path:            fixture.path ?? '/state/a',
        content:         fixture.content ?? 'content',
        contentType:     fixture.contentType ?? 'text/plain',
        metadata:        fixture.metadata ?? '{}',
        tags:            fixture.tags ?? '[]',
        createdAt:       fixture.createdAt ?? '2026-01-01T00:00:00.000Z',
        sourceUpdatedAt: fixture.sourceUpdatedAt ?? '2026-01-02T00:00:00.000Z',
        supersededAt:    fixture.supersededAt ?? '2026-01-03T00:00:00.000Z',
        cause:           fixture.cause ?? 'update',
    }).lastInsertRowid as number;
}

function addLive(path: string, expiresAt: number | null = null): void {
    db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, expires_at) VALUES (?, 'live', 'text/plain', 'h', 't', 't', ?)", [path, expiresAt]);
}

function list(extra: { path?: string, query?: string, limit?: number, nowSeconds?: number } = {}) {
    return listRevisions(db, { limit: 10, nowSeconds: NOW, ...extra });
}

describe('listRevisions, browsing', () => {
    it('returns the summary of each revision, newest first', () => {
        const first = addRevision({ path: '/state/a', content: 'one', supersededAt: 's1', sourceUpdatedAt: 'u1', cause: 'update', contentType: 'text/plain' });
        const second = addRevision({ path: '/identity/b', content: 'two', supersededAt: 's2', sourceUpdatedAt: 'u2', cause: 'delete', contentType: 'text/markdown' });
        expect(list()).toEqual([
            {
                id:              second, path:            createMemoryPath('/identity/b'), cause:           'delete', supersededAt:    's2', sourceUpdatedAt: 'u2',
                contentType:     'text/markdown', preview:         'two', liveExists:      false,
            },
            {
                id:              first, path:            createMemoryPath('/state/a'), cause:           'update', supersededAt:    's1', sourceUpdatedAt: 'u1',
                contentType:     'text/plain', preview:         'one', liveExists:      false,
            },
        ]);
    });

    it('does not return content, tags or metadata beyond the preview', () => {
        addRevision({ content: 'secret body', tags: '["t"]', metadata: '{"k":1}' });
        expect(Object.keys(list()[0] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual(
            ['cause', 'contentType', 'id', 'liveExists', 'path', 'preview', 'sourceUpdatedAt', 'supersededAt']
        );
    });

    it('filters by path exactly, not by prefix', () => {
        const wanted = addRevision({ path: '/state/a' });
        addRevision({ path: '/state/ab' });
        addRevision({ path: '/state/a/b' });
        expect(list({ path: '/state/a' }).map(entry => entry.id)).toEqual([wanted]);
        expect(list({ path: '/state/none' })).toEqual([]);
    });

    it('lists the newest first by id whatever the recorded times', () => {
        const older = addRevision({ supersededAt: '2026-09-09T00:00:00.000Z' });
        const newer = addRevision({ supersededAt: '2026-01-01T00:00:00.000Z' });
        expect(list().map(entry => entry.id)).toEqual([newer, older]);
    });

    it('stops at the limit, keeping the newest', () => {
        const ids = [1, 2, 3].map(() => addRevision());
        expect(list({ limit: 2 }).map(entry => entry.id)).toEqual([ids[2], ids[1]]);
        expect(list({ limit: 1 }).map(entry => entry.id)).toEqual([ids[2]]);
    });

    it('returns nothing, and runs no statement, unless the limit is a positive safe integer', () => {
        addRevision();
        const query = spyOn(db, 'query');
        for(const limit of [0, -1, Number.NaN, 1.5, 0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
            expect(list({ limit })).toEqual([]);
        }
        expect(query).not.toHaveBeenCalled();
        expect(list({ limit: Number.MAX_SAFE_INTEGER })).toHaveLength(1);
    });
});

describe('listRevisions, the preview of a browse', () => {
    it('is the whole content up to the bound, and the first code points plus an ellipsis beyond it', () => {
        addRevision({ content: 'x'.repeat(PREVIEW_MAX_CHARS - 1) });
        addRevision({ content: 'y'.repeat(PREVIEW_MAX_CHARS) });
        addRevision({ content: `${'z'.repeat(PREVIEW_MAX_CHARS)}tail` });
        const [cut, exact, short] = list().map(entry => entry.preview);
        expect(PREVIEW_MAX_CHARS).toBe(200);
        expect(cut).toBe(`${'z'.repeat(200)}...`);
        expect(exact).toBe('y'.repeat(200));
        expect(short).toBe('x'.repeat(199));
    });

    it('cuts at 200 code points, never inside a surrogate pair', () => {
        addRevision({ content: '😀'.repeat(201) });
        const preview = list()[0]?.preview ?? '';
        expect(preview).toBe(`${'😀'.repeat(200)}...`);
    });

    it('keeps content of exactly 200 astral code points whole, without an ellipsis', () => {
        addRevision({ content: '😀'.repeat(200) });
        expect(list()[0]?.preview).toBe('😀'.repeat(200));
    });

    it('is bounded for content with an embedded NUL, which SQL length() would stop at', () => {
        addRevision({ content: `prefix\u0000${'n'.repeat(500)}` });
        const preview = list()[0]?.preview ?? '';
        expect(preview).toBe(`prefix\u0000${'n'.repeat(193)}...`);
        expect([...preview]).toHaveLength(PREVIEW_MAX_CHARS + 3);
    });

    it('cuts NUL-bearing astral content at 200 code points too', () => {
        addRevision({ content: `\u0000${'😀'.repeat(300)}` });
        expect(list()[0]?.preview).toBe(`\u0000${'😀'.repeat(199)}...`);
    });
});

describe('listRevisions, the path condition', () => {
    /** The statement the call prepares, the names it binds and the plan `EXPLAIN QUERY PLAN` gives that statement. */
    function planOf(extra: { path?: string, query?: string }): { sql: string, bound: string[], plan: string } {
        const query = db.query.bind(db);
        const executions: { mock: { calls: unknown[][] } }[] = [];
        const prepared = spyOn(db, 'query').mockImplementation(((sql: string) => {
            const statement = query(sql);
            executions.push(spyOn(statement, 'all'));
            return statement;
        }) as typeof db.query);
        list(extra);
        const sql = String(prepared.mock.calls[0]?.[0]);
        const bound = Object.keys(executions[0]?.mock.calls[0]?.[0] as object);
        jest.restoreAllMocks();
        const bindings = { path: '/state/a', nowSeconds: NOW, limit: 10, previewChars: 200, expression: 'x', open: '', close: '', ellipsis: '', tokens: 1 };
        const used = Object.fromEntries(Object.entries(bindings).filter(([name]) => sql.includes(`$${name}`)));
        const plan = db.query<{ detail: string }, typeof used>(`EXPLAIN QUERY PLAN ${sql}`).all(used).map(row => row.detail).join('\n');
        return { sql, bound, plan };
    }

    it('seeks memory_revisions_path when browsing one path, and binds no path otherwise', () => {
        const withPath = planOf({ path: '/state/a' });
        expect(withPath.sql).toContain('r.path = $path');
        expect(withPath.sql).not.toContain('$path IS NULL');
        expect(withPath.bound).toContain('path');
        expect(withPath.plan).toContain('memory_revisions_path');
        const without = planOf({});
        expect(without.sql).not.toContain('$path');
        expect(without.bound).not.toContain('path');
    });

    it('filters a search by one path with a plain equality too, and binds no path otherwise', () => {
        const withPath = planOf({ path: '/state/a', query: 'glacier' });
        expect(withPath.sql).toContain('r.path = $path');
        expect(withPath.sql).not.toContain('$path IS NULL');
        expect(withPath.bound).toContain('path');
        const without = planOf({ query: 'glacier' });
        expect(without.sql).not.toContain('$path');
        expect(without.bound).not.toContain('path');
    });

    it('treats a path as exact text, not as SQL', () => {
        const wanted = addRevision({ path: "/state/it's" });
        addRevision({ path: '/state/other' });
        expect(list({ path: "/state/it's" }).map(entry => entry.id)).toEqual([wanted]);
        expect(list({ path: "' OR 1=1 --" })).toEqual([]);
    });
});

describe('listRevisions, liveExists', () => {
    it('is true only for a revision whose path holds a live memory', () => {
        addLive('/state/live');
        addLive('/state/forever', null);
        addLive('/state/later', NOW + 1);
        addLive('/state/boundary', NOW);
        addLive('/state/past', NOW - 1);
        for(const name of ['live', 'forever', 'later', 'boundary', 'past', 'absent']) {
            addRevision({ path: `/state/${name}` });
        }
        const exists = Object.fromEntries(list().map(entry => [entry.path, entry.liveExists]));
        expect(exists).toEqual({
            '/state/live':     true,
            '/state/forever':  true,
            '/state/later':    true,
            '/state/boundary': false,
            '/state/past':     false,
            '/state/absent':   false,
        });
    });

    it('judges expiry at the given time', () => {
        addLive('/state/a', 500);
        addRevision({ path: '/state/a' });
        expect(list({ nowSeconds: 499 })[0]?.liveExists).toBe(true);
        expect(list({ nowSeconds: 500 })[0]?.liveExists).toBe(false);
    });

    it('is the same for every revision of a path', () => {
        addLive('/state/a');
        addRevision({ path: '/state/a' });
        addRevision({ path: '/state/a', cause: 'delete' });
        expect(list().map(entry => entry.liveExists)).toEqual([true, true]);
    });
});

describe('listRevisions, searching', () => {
    it('returns the revisions that match, with the matching text as the preview', () => {
        const match = addRevision({ path: '/state/trip', content: 'we saw a glacier today' });
        addRevision({ path: '/state/other', content: 'a volcano' });
        expect(list({ query: 'glacier' })).toEqual([{
            id:              match, path:            createMemoryPath('/state/trip'), cause:           'update', supersededAt:    '2026-01-03T00:00:00.000Z',
            sourceUpdatedAt: '2026-01-02T00:00:00.000Z', contentType:     'text/plain', preview:         'we saw a glacier today', liveExists:      false,
        }]);
    });

    it('matches the path too, folds case and accents, and ORs the terms', () => {
        const byPath = addRevision({ path: '/state/Crème', content: 'zzz' });
        const byContent = addRevision({ path: '/state/b', content: 'Zoë' });
        addRevision({ path: '/state/c', content: 'other' });
        expect(list({ query: 'creme zoe' }).map(entry => entry.id).toSorted((a, b) => a - b)).toEqual([byPath, byContent]);
    });

    it('bounds a long match to an excerpt around it', () => {
        addRevision({ content: `${'before '.repeat(60)}glacier${' after'.repeat(60)}` });
        const preview = list({ query: 'glacier' })[0]?.preview ?? '';
        expect(preview).toContain('glacier');
        expect([...preview].length).toBeLessThanOrEqual(EXCERPT_MAX_CHARS);
        expect(preview.startsWith('…')).toBe(true);
    });

    it('orders by relevance, then newest first', () => {
        const weak = addRevision({ content: `glacier ${'padding '.repeat(30)}` });
        const strongOld = addRevision({ content: 'glacier glacier' });
        const strongNew = addRevision({ content: 'glacier glacier' });
        expect(list({ query: 'glacier' }).map(entry => entry.id)).toEqual([strongNew, strongOld, weak]);
    });

    it('filters by path and honours the limit', () => {
        const a = addRevision({ path: '/state/a', content: 'glacier' });
        addRevision({ path: '/state/b', content: 'glacier' });
        const a2 = addRevision({ path: '/state/a', content: 'glacier' });
        expect(list({ query: 'glacier', path: '/state/a' }).map(entry => entry.id)).toEqual([a2, a]);
        expect(list({ query: 'glacier', limit: 1 })).toHaveLength(1);
    });

    it('reports whether the memory is live, as a browse does', () => {
        addLive('/state/a');
        addRevision({ path: '/state/a', content: 'glacier' });
        addRevision({ path: '/state/b', content: 'glacier' });
        expect(list({ query: 'glacier' }).map(entry => [entry.path, entry.liveExists])).toEqual([[createMemoryPath('/state/b'), false], [createMemoryPath('/state/a'), true]]);
    });

    it('returns nothing, never the whole history, for a query without a usable term, and runs no statement', () => {
        addRevision({ content: 'glacier' });
        const query = spyOn(db, 'query');
        for(const text of ['', '   ', ',;: - ( ) "']) {
            expect(list({ query: text })).toEqual([]);
        }
        expect(query).not.toHaveBeenCalled();
    });

    it('returns nothing, and runs no statement, unless the limit is a positive safe integer', () => {
        addRevision({ content: 'glacier' });
        const query = spyOn(db, 'query');
        for(const limit of [0, -1, Number.NaN, 1.5]) {
            expect(list({ query: 'glacier', limit })).toEqual([]);
        }
        expect(query).not.toHaveBeenCalled();
    });

    it('never finds a live memory, and the live keyword search never finds a revision', () => {
        ensureMemoryFts(db);
        addLive('/state/live');
        db.run("UPDATE memories SET content = 'harbour lights' WHERE path = '/state/live'");
        db.run("UPDATE memories SET content = 'quiet' WHERE path = '/state/live'");
        expect(list({ query: 'quiet' })).toEqual([]);
        expect(list({ query: 'harbour' })).toHaveLength(1);
        expect(searchMemoryKeywords(db, { query: 'harbour', limit: 10, nowSeconds: NOW })).toEqual([]);
        expect(searchMemoryKeywords(db, { query: 'quiet', limit: 10, nowSeconds: NOW }).map(hit => hit.path)).toEqual([createMemoryPath('/state/live')]);
    });
});

describe('getRevision', () => {
    it('returns the whole revision', () => {
        const id = addRevision({
            path:            '/identity/me', content:         'full text', contentType:     'text/markdown', metadata:        '{"k":[1,2],"n":null}', tags:            '["a","b"]',
            createdAt:       'c', sourceUpdatedAt: 'u', supersededAt:    's', cause:           'delete',
        });
        expect(getRevision(db, id)).toEqual({
            id, path:            createMemoryPath('/identity/me'), content:         'full text', contentType:     'text/markdown', tags:            new Set(['a', 'b']),
            metadata:        { k: [1, 2], n: null }, createdAt:       'c', sourceUpdatedAt: 'u', supersededAt:    's', cause:           'delete',
        });
    });

    it('returns an empty tag set for a revision without tags', () => {
        const id = addRevision({ tags: '[]' });
        expect(getRevision(db, id)?.tags).toEqual(new Set());
    });

    it('returns undefined for an id that does not exist', () => {
        const id = addRevision();
        expect(getRevision(db, id + 1)).toBeUndefined();
        expect(getRevision(db, 0)).toBeUndefined();
    });

    it('returns the revision with the given id, not another', () => {
        const first = addRevision({ content: 'one' });
        const second = addRevision({ content: 'two' });
        expect(getRevision(db, first)?.content).toBe('one');
        expect(getRevision(db, second)?.content).toBe('two');
    });
});
