import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { run, type DryRunDeps } from '../../../../tools/dry-run/run';

const source = '/rehearsal.sqlite';
const directory = '/tmp/isambard-dry-run-123';
const copy = `${directory}/isambard.sqlite`;
const live = '/data/live.sqlite';
const scope = 'Scope: Discord, sessions and the application lifecycle do not start in this dry run; integration tests and the cutover smoke test cover them.';
const usage = 'Usage: bun tools/dry-run.ts <rehearsal-database-file> [--inventory-only | --model-timeout-minutes <n>]';
const file = { isFile: true, nlink: 1, size: 4096 };
const expiry = { deleted: { session_journal: 0, outbox: 0, allowlist_sagas: 0, approved_actions: 0, approved_action_admin_pings: 0, bsky_rejections: 0, memories: 2 }, failed: [] };
const expiryLines = [
    'Expiry (on this snapshot, as of this run):', 'Expiry deleted session_journal: 0', 'Expiry deleted outbox: 0',
    'Expiry deleted allowlist_sagas: 0', 'Expiry deleted approved_actions: 0', 'Expiry deleted approved_action_admin_pings: 0',
    'Expiry deleted bsky_rejections: 0', 'Expiry deleted memories: 2',
];

function fixture() {
    const calls: unknown[][] = [];
    const lines: string[] = [];
    const vectors = {
        model:  'model.gguf',
        counts: jest.fn(() => {
            calls.push(['count']);
            return { total: 4, pending: 0 };
        }),
        orphanCount: jest.fn(() => {
            calls.push(['orphans']);
            return 0;
        }),
        search: jest.fn(async () => {
            calls.push(['search']);
            return { live: 4, hits: 1 };
        }),
    };
    const session = {
        vectors,
        invariantCounts: jest.fn(() => {
            calls.push(['invariants']);
            return { outbox: 0, approved: 0, sending: 0 };
        }),
        setQueryOnly: jest.fn((flag: boolean) => { calls.push(['query_only', flag]); }),
        inspect:      jest.fn(async () => { calls.push(['inspect']); }),
        runOnce:      jest.fn(() => {
            calls.push(['expiry']);
            return expiry;
        }),
        preview: jest.fn(async (): Promise<string[]> => {
            calls.push(['preview']);
            return [];
        }),
        close: jest.fn(async () => { calls.push(['close']); }),
    };
    const deps = {
        home:      '/home/operator',
        tmp:       '/tmp',
        vectorsOn: true,
        livePath:  jest.fn(() => live),
        realpath:  jest.fn((input: string): string | undefined => input),
        stat:      jest.fn((input: string) => (input === source ? file : undefined)),
        makeTemp:  jest.fn((prefix: string) => {
            calls.push(['temp', prefix]);
            return directory;
        }),
        chmod:         jest.fn((target: string, mode: number) => { calls.push(['chmod', target, mode]); }),
        copyExclusive: jest.fn((from: string, to: string) => { calls.push(['copy', from, to]); }),
        chdir:         jest.fn((target: string) => { calls.push(['cwd', target]); }),
        open:          jest.fn<DryRunDeps['open']>(async (target, enableVectors, _onError) => {
            calls.push(['open', target, enableVectors]);
            return enableVectors ? session : { ...session, vectors: undefined };
        }),
        check: jest.fn((target: string, activeModel: string | undefined) => {
            calls.push(['check', target, activeModel]);
            return 0;
        }),
        now:  () => Date.now(),
        wait: jest.fn(async (ms: number) => { jest.advanceTimersByTime(ms); }),
        log:  (line: string) => { lines.push(line); },
    } satisfies DryRunDeps;
    return { calls, lines, deps, session, vectors };
}

describe('dry run orchestration', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(0);
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    it.each([
        [], [''], ['--help'], [source, 'extra'], [source, '--wrong', '1'],
        [source, '--model-timeout-minutes'], [source, '--model-timeout-minutes', '1', 'extra'],
        [source, '--model-timeout-minutes', '0'], [source, '--model-timeout-minutes', '-1'],
        [source, '--model-timeout-minutes', 'Infinity'], [source, '--model-timeout-minutes', ' '],
        [source, '--model-timeout-minutes', '0x10'], [source, '--model-timeout-minutes', '1e300'],
        [source, '--model-timeout-minutes', '9'.repeat(310)], [source, '--inventory-only', 'extra'],
        [source, '--inventory-only', '--model-timeout-minutes', '1'],
    ].map(args => ({ args })))('rejects invalid arguments $args before doing work', async ({ args }) => {
        const { calls, deps, lines } = fixture();
        expect(await run(args, deps)).toBe(2);
        expect(lines).toEqual([usage]);
        expect(deps.livePath).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
    });

    it.each([
        [live, live, 'configured live database'],
        ['/DATA/LIVE.SQLITE', source, 'configured live database'],
        ['/alias.sqlite', live, 'configured live database'],
        ['/home/operator/Library/Application Support/Isambard/test.sqlite', source, 'Isambard application-support directory'],
        ['/home/operator/Library/Application Support/Isambard/sub/test.sqlite', source, 'Isambard application-support directory'],
        ['/alias.sqlite', '/home/operator/library/application support/isambard/test.sqlite', 'Isambard application-support directory'],
        ['/release/running/test.sqlite', source, 'running/ or scratch/ directory'],
        ['/alias.sqlite', '/release/Scratch/test.sqlite', 'running/ or scratch/ directory'],
        ['file:/data/live.sqlite', source, 'SQLite URI or in-memory database is not a file path'],
        [':memory:', source, 'SQLite URI or in-memory database is not a file path'],
    ])('refuses %s resolving to %s', async (input, canonical, reason) => {
        const { calls, deps, lines } = fixture();
        deps.realpath.mockImplementation(target => (target === input ? canonical : target));
        expect(await run([input], deps)).toBe(1);
        expect(lines).toEqual([`DRY RUN FAILED: Refused: ${reason}`]);
        expect(deps.stat).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
    });

    it.each([undefined, { ...file, isFile: false }, { ...file, nlink: 2 }])('refuses missing files, non-files and hard links (%j)', async (entry) => {
        const { calls, deps, lines } = fixture();
        deps.stat.mockReturnValue(entry);
        expect(await run([source, '--inventory-only'], deps)).toBe(1);
        const reason = entry?.nlink === 2 ? 'rehearsal database has multiple hard links' : 'rehearsal database must be an existing regular file';
        expect(lines).toEqual([`INVENTORY FAILED: Refused: ${reason}`]);
        expect(calls).toEqual([]);
    });

    it.each([
        '/my-rehearsal.sqlite',
        '/data/file:x.sqlite',
        '/home/operator/Library/Application Support/Other/x.sqlite',
        '/mnt/home/operator/Library/Application Support/Isambard/sub/x.sqlite',
    ])('accepts %s, which is neither a URI, an option nor protected', async (input) => {
        const { calls, deps } = fixture();
        deps.stat.mockImplementation(target => (target === input ? file : undefined));
        expect(await run([input], deps)).toBe(0);
        expect(calls.filter(([call]) => call === 'copy')).toEqual([['copy', input, copy]]);
    });

    it.each(['-wal', '-journal'])('refuses a one-byte %s sidecar', async (suffix) => {
        const { calls, deps, lines } = fixture();
        deps.stat.mockImplementation((input) => {
            if(input === `${source}${suffix}`) {
                return { ...file, size: 1 };
            }
            return input === source ? file : undefined;
        });
        expect(await run([source], deps)).toBe(1);
        expect(lines).toEqual([`DRY RUN FAILED: Refused: SQLite sidecar ${suffix} is nonempty; close and checkpoint the rehearsal database first`]);
        expect(calls).toEqual([]);
    });

    it.each(['10', '2', '0.00001'])('accepts a model timeout of %s minutes', async (minutes) => {
        const { deps } = fixture();
        expect(await run([source, '--model-timeout-minutes', minutes], deps)).toBe(0);
    });

    it('protects Application Support under a canonical home reached through a symlink', async () => {
        const { deps, lines } = fixture();
        deps.realpath.mockImplementation(input => (input === deps.home ? '/real/operator' : input));
        expect(await run(['/real/operator/Library/Application Support/Isambard/rehearsal.sqlite'], deps)).toBe(1);
        expect(deps.stat).not.toHaveBeenCalled();
        expect(lines).toEqual(['DRY RUN FAILED: Refused: Isambard application-support directory']);
    });

    it('refuses an input that cannot be resolved', async () => {
        const { calls, deps, lines } = fixture();
        deps.realpath.mockImplementation(input => (input === source ? undefined : input));
        expect(await run([source], deps)).toBe(1);
        expect(lines).toEqual(['DRY RUN FAILED: Refused: rehearsal database must be an existing regular file']);
        expect(calls).toEqual([]);
    });

    it.each([
        { requested: '/tmp', resolved: '/release/running', reason: 'running/ or scratch/ directory' },
        { requested: '/tmp', resolved: undefined, reason: 'system temporary directory does not exist' },
        { requested: '/release/scratch', resolved: '/tmp', reason: 'running/ or scratch/ directory' },
    ])('refuses an unsafe temporary root: $reason', async ({ requested, resolved, reason }) => {
        const { calls, deps, lines } = fixture();
        deps.realpath.mockImplementation(input => (input === requested ? resolved : input));
        expect(await run([source], { ...deps, tmp: requested })).toBe(1);
        expect(lines).toEqual([`DRY RUN FAILED: Refused: ${reason}`]);
        expect(calls).toEqual([]);
    });

    it.each(['-wal', '-journal'])('refuses a database with a nonempty %s sidecar', async (suffix) => {
        const { calls, deps, lines } = fixture();
        deps.stat.mockImplementation(input => (input === source || input === `${source}${suffix}` ? file : undefined));
        expect(await run([source], deps)).toBe(1);
        expect(lines).toEqual([`DRY RUN FAILED: Refused: SQLite sidecar ${suffix} is nonempty; close and checkpoint the rehearsal database first`]);
        expect(calls).toEqual([]);
    });

    it('accepts the empty WAL and shared-memory sidecar without copying either', async () => {
        const { calls, deps } = fixture();
        deps.stat.mockImplementation((input) => {
            if(input === `${source}-wal`) {
                return { ...file, size: 0 };
            }
            return input === source || input === `${source}-shm` ? file : undefined;
        });
        expect(await run([source], deps)).toBe(0);
        expect(calls.filter(([call]) => call === 'copy')).toEqual([['copy', source, copy]]);
    });

    it('does not open the copy if a nonempty WAL appears during copying', async () => {
        const { deps, lines } = fixture();
        deps.stat.mockImplementation((input) => {
            if(input === `${source}-wal` && deps.copyExclusive.mock.calls.length > 0) {
                return file;
            }
            return input === source ? file : undefined;
        });
        expect(await run([source], deps)).toBe(1);
        expect(deps.open).not.toHaveBeenCalled();
        expect(lines.at(-1)).toBe('DRY RUN FAILED: prepare private copy: SQLite sidecar -wal is nonempty; close and checkpoint the rehearsal database first');
    });

    it('copies, checks invariants, clears query-only, expires, searches, closes and checks in order', async () => {
        const { calls, deps, lines } = fixture();
        expect(await run([source], deps)).toBe(0);
        expect(deps.stat.mock.calls).toEqual([[source], [`${source}-wal`], [`${source}-journal`], [`${source}-wal`], [`${source}-journal`]]);
        expect(deps.realpath.mock.calls).toEqual([[deps.home], [source], [deps.tmp]]);
        expect(calls).toEqual([
            ['temp', '/tmp/isambard-dry-run-'], ['chmod', directory, 0o700], ['copy', source, copy],
            ['chmod', copy, 0o600], ['cwd', directory], ['open', copy, true], ['invariants'],
            ['query_only', true], ['inspect'], ['query_only', false], ['expiry'], ['preview'],
            ['count'], ['orphans'], ['search'], ['close'], ['check', copy, 'model.gguf'],
        ]);
        expect(lines).toEqual([
            `Temporary directory (kept): ${directory}`, scope, 'Vector feature: on (model.gguf)',
            ...expiryLines, 'Embedding complete: 4/4 embedded, 0 pending in 0.0 s since expiry wake',
            'Orphan vectors: 0', 'Vector search hits: 1', 'Storage stop completed without error',
            'Storage check verdict: CLEAN', 'Total run time: 0.0 s', 'DRY RUN PASSED',
        ]);
    });

    it('inventory does not open vectors, run probes, or reopen the database', async () => {
        const { calls, deps, lines } = fixture();
        expect(await run([source, '--inventory-only'], deps)).toBe(0);
        expect(calls.slice(5)).toEqual([['open', copy, false], ['invariants'], ['expiry'], ['preview'], ['close']]);
        expect(lines).toEqual([
            `Temporary directory (kept): ${directory}`, scope, 'Inventory only: vector cleanup not tested',
            ...expiryLines, 'Storage stop completed without error', 'Total run time: 0.0 s', 'INVENTORY CLEAR',
        ]);
    });

    it('reports vectors off separately from a vector-tested pass', async () => {
        const { calls, deps, lines } = fixture();
        expect(await run([source], { ...deps, vectorsOn: false })).toBe(0);
        expect(calls.slice(5)).toEqual([
            ['open', copy, false], ['invariants'], ['query_only', true], ['inspect'], ['query_only', false],
            ['expiry'], ['preview'], ['close'], ['check', copy, undefined],
        ]);
        expect(lines).toContain('Vector feature: off');
        expect(lines.at(-1)).toBe('DRY RUN PASSED (vectors not tested)');
    });

    it.each([
        { outbox: 1, approved: 0, sending: 0, reason: 'outbox is not empty (1 rows)' },
        { outbox: 0, approved: 1, sending: 0, reason: 'approved actions in flight (1 approved, 0 sending)' },
        { outbox: 0, approved: 2, sending: 0, reason: 'approved actions in flight (2 approved, 0 sending)' },
        { outbox: 0, approved: 0, sending: 1, reason: 'approved actions in flight (0 approved, 1 sending)' },
        { outbox: 0, approved: 0, sending: 3, reason: 'approved actions in flight (0 approved, 3 sending)' },
    ])('refuses to expire evidence of $reason', async ({ reason, ...counts }) => {
        const { deps, session, lines } = fixture();
        session.invariantCounts.mockReturnValue(counts);
        expect(await run([source], deps)).toBe(1);
        expect(session.inspect).not.toHaveBeenCalled();
        expect(session.runOnce).not.toHaveBeenCalled();
        expect(session.preview).not.toHaveBeenCalled();
        expect(session.close).toHaveBeenCalledTimes(1);
        expect(deps.check).not.toHaveBeenCalled();
        expect(lines.at(-1)).toBe(`DRY RUN FAILED: migration invariants: ${reason}`);
    });

    it.each([{ flags: [] }, { flags: ['--inventory-only'] }])('returns review exit 3 in either mode ($flags)', async ({ flags }) => {
        const { deps, session, lines } = fixture();
        session.preview.mockResolvedValue(['unverified: 1', 'outcome report / escalation: 1']);
        expect(await run([source, ...flags], deps)).toBe(3);
        expect(lines.at(-1)).toBe('OPERATOR REVIEW: unverified: 1; outcome report / escalation: 1');
    });

    it('returns review exit 3 for a single candidate group', async () => {
        const { deps, session, lines } = fixture();
        session.preview.mockResolvedValue(['unverified: 1']);
        expect(await run([source], deps)).toBe(3);
        expect(lines.at(-1)).toBe('OPERATOR REVIEW: unverified: 1');
    });

    it('names the expiry step when the first pass throws', async () => {
        const { deps, session, lines } = fixture();
        session.runOnce.mockImplementation(() => {
            throw new RangeError('private');
        });
        expect(await run([source], deps)).toBe(1);
        expect(lines.at(-1)).toBe('DRY RUN FAILED: expiry: RangeError');
    });

    it('reports step, close and error-log failures in that order', async () => {
        const { deps, session, lines } = fixture();
        deps.open.mockImplementation(async (_, _enableVectors, error) => {
            error('late storage error');
            return session;
        });
        session.preview.mockRejectedValue(new RangeError('private'));
        session.close.mockRejectedValue(new TypeError('private'));
        expect(await run([source, '--inventory-only'], deps)).toBe(1);
        expect(deps.check).not.toHaveBeenCalled();
        expect(lines.at(-1)).toBe('INVENTORY FAILED: outbound and session preview: RangeError; stop storage: TypeError; 1 error-level storage log(s)');
    });

    it('waits for an asynchronous storage check before reporting its verdict', async () => {
        const { deps, lines } = fixture();
        expect(await run([source], { ...deps, check: async () => {
            await Promise.resolve();
            return 0;
        } })).toBe(0);
        expect(lines.slice(-3)).toEqual(['Storage check verdict: CLEAN', 'Total run time: 0.0 s', 'DRY RUN PASSED']);
    });

    it('measures embedding and total time from nonzero monotonic starts', async () => {
        jest.setSystemTime(5000);
        const { deps, lines, session } = fixture();
        session.preview.mockImplementation(async () => {
            jest.advanceTimersByTime(1_000_000);
            return [];
        });
        expect(await run([source], deps)).toBe(0);
        expect(lines).toContain('Embedding complete: 4/4 embedded, 0 pending in 1000.0 s since expiry wake');
        expect(lines.at(-2)).toBe('Total run time: 1000.0 s');
    });

    it('clears query-only after a failed probe and never expires', async () => {
        const { calls, deps, session, lines } = fixture();
        session.inspect.mockImplementation(async () => {
            calls.push(['inspect']);
            throw new RangeError('private row');
        });
        expect(await run([source], deps)).toBe(1);
        expect(calls.slice(-3)).toEqual([['inspect'], ['query_only', false], ['close']]);
        expect(session.runOnce).not.toHaveBeenCalled();
        expect(lines.at(-1)).toBe('DRY RUN FAILED: production read probes: RangeError');
    });

    it('rejects missing active vectors when explicitly enabled', async () => {
        const { deps, session, lines } = fixture();
        deps.open.mockResolvedValue({ ...session, vectors: undefined });
        expect(await run([source], deps)).toBe(1);
        expect(session.runOnce).not.toHaveBeenCalled();
        expect(session.close).toHaveBeenCalledTimes(1);
        expect(lines.at(-1)).toBe('DRY RUN FAILED: open storage: vector feature enabled but the embedding worker is unavailable');
    });

    it('does not search when orphan vectors remain', async () => {
        const { vectors, deps, lines } = fixture();
        vectors.orphanCount.mockReturnValue(2);
        expect(await run([source], deps)).toBe(1);
        expect(vectors.search).not.toHaveBeenCalled();
        expect(lines.slice(-4)).toEqual([
            'Orphan vectors: 2', 'Storage stop completed without error', 'Total run time: 0.0 s',
            'DRY RUN FAILED: vector read: 2 orphan vectors remain',
        ]);
    });

    it.each([
        [4, 1, 'DRY RUN FAILED: vector read: no search hits for live memories'],
        [1, 1, 'DRY RUN FAILED: vector read: no search hits for live memories'],
        [0, 0, 'DRY RUN PASSED'],
    ] as const)('handles zero search hits for %d live memories', async (liveCount, code, verdict) => {
        const { vectors, deps, lines } = fixture();
        vectors.search.mockResolvedValue({ live: liveCount, hits: 0 });
        expect(await run([source], deps)).toBe(code);
        expect(lines).toContain('Vector search hits: 0');
        expect(lines.at(-1)).toBe(verdict);
    });

    it('uses a 30-minute default and emits only ten-second progress samples', async () => {
        const { deps, lines, vectors } = fixture();
        vectors.counts.mockReturnValue({ total: 11, pending: 7 });
        deps.wait.mockImplementationOnce(async () => {
            jest.advanceTimersByTime(1_790_000);
        });
        expect(await run([source], deps)).toBe(1);
        const progress = lines.filter(line => line.startsWith('Embedding progress:'));
        expect(progress).toEqual(['Embedding progress: 4/11 embedded, 0.0/min']);
        expect(deps.wait.mock.calls).toEqual(Array.from({ length: 11 }, () => [1000]));
        expect(lines.at(-1)).toBe('DRY RUN FAILED: observe embeddings: embedding timeout: 7 pending');
    });

    it('polls up to a fractional-minute deadline without overshooting it', async () => {
        const { deps, lines, vectors } = fixture();
        vectors.counts.mockReturnValue({ total: 9, pending: 8 });
        expect(await run([source, '--model-timeout-minutes', '0.025'], deps)).toBe(1);
        expect(deps.wait.mock.calls).toEqual([[1000], [500]]);
        expect(lines).toContain('Embedding incomplete: 8 pending after 1.5 s');
        expect(lines.at(-1)).toBe('DRY RUN FAILED: observe embeddings: embedding timeout: 8 pending');
    });

    it('polls for exactly the one millisecond left before the deadline', async () => {
        const { deps, lines, vectors } = fixture();
        vectors.counts.mockReturnValue({ total: 9, pending: 8 });
        const advances = [1499];
        deps.wait.mockImplementation(async (ms) => {
            jest.advanceTimersByTime(advances.shift() ?? ms);
        });
        expect(await run([source, '--model-timeout-minutes', '0.025'], deps)).toBe(1);
        expect(deps.wait.mock.calls).toEqual([[1000], [1]]);
        expect(lines).toContain('Embedding incomplete: 8 pending after 1.5 s');
    });

    it('times out when the last pending vector only completes after the deadline', async () => {
        const { deps, lines, vectors } = fixture();
        vectors.counts.mockImplementation(() => ({ total: 9, pending: Date.now() === 0 ? 5 : 0 }));
        deps.wait.mockImplementation(async () => {
            jest.advanceTimersByTime(5000);
        });
        expect(await run([source, '--model-timeout-minutes', '0.025'], deps)).toBe(1);
        expect(lines).toContain('Embedding incomplete: 0 pending after 5.0 s');
        expect(lines.at(-1)).toBe('DRY RUN FAILED: observe embeddings: embedding timeout: 0 pending');
    });

    it('waits for each poll to finish before sampling the counts again', async () => {
        const { deps, vectors } = fixture();
        let finished = 0;
        const seen: number[] = [];
        vectors.counts.mockImplementation(() => {
            seen.push(finished);
            return { total: 3, pending: finished < 2 ? 1 : 0 };
        });
        deps.wait.mockImplementation(async (ms) => {
            jest.advanceTimersByTime(ms);
            await Promise.resolve();
            finished++;
        });
        expect(await run([source], deps)).toBe(0);
        expect(seen).toEqual([0, 1, 2]);
    });

    it('logs a progress sample at exactly ten seconds, not one millisecond earlier', async () => {
        const { deps, lines, vectors } = fixture();
        vectors.counts.mockImplementation(() => {
            const now = Date.now();
            if(now < 9999) {
                return { total: 11, pending: 7 };
            }
            return { total: 11, pending: now < 10_000 ? 6 : 5 };
        });
        const advances = [9999, 1, 1_790_000];
        deps.wait.mockImplementation(async (ms) => {
            jest.advanceTimersByTime(advances.shift() ?? ms);
        });
        expect(await run([source], deps)).toBe(1);
        expect(lines.filter(line => line.startsWith('Embedding progress:'))).toEqual(['Embedding progress: 6/11 embedded, 12.0/min']);
    });

    it('reports work per minute at ten seconds and accepts completion exactly at the deadline', async () => {
        const { deps, lines, vectors } = fixture();
        vectors.counts.mockImplementation(() => {
            const now = Date.now();
            if(now < 10_000) {
                return { total: 30, pending: 25 };
            }
            return { total: 30, pending: now < 12_000 ? 5 : 0 };
        });
        expect(await run([source, '--model-timeout-minutes', '0.2'], deps)).toBe(0);
        expect(lines.filter(line => line.startsWith('Embedding progress:'))).toEqual(['Embedding progress: 25/30 embedded, 120.0/min']);
        expect(lines).toContain('Embedding complete: 30/30 embedded, 0 pending in 12.0 s since expiry wake');
        expect(lines.at(-2)).toBe('Total run time: 12.0 s');
    });

    it.each([
        ['livePath', 'Refused: RangeError'], ['realpath', 'Refused: RangeError'], ['stat', 'Refused: RangeError'],
        ['makeTemp', 'prepare private copy: RangeError'], ['chmod', 'prepare private copy: RangeError'],
        ['copyExclusive', 'prepare private copy: RangeError'], ['chdir', 'prepare private copy: RangeError'],
        ['check', 'storage check: RangeError'],
    ] as const)('reports a %s failure without raw exception text', async (stage, reason) => {
        const { deps, lines } = fixture();
        deps[stage].mockImplementation(() => {
            throw new RangeError('private value');
        });
        expect(await run([source], deps)).toBe(1);
        expect(lines.at(-1)).toBe(`DRY RUN FAILED: ${reason}`);
    });

    it('redacts non-Error throws from production reads', async () => {
        const { deps, session, lines } = fixture();
        session.preview.mockRejectedValue({ raw: 'private row' });
        expect(await run([source, '--inventory-only'], deps)).toBe(1);
        expect(session.close).toHaveBeenCalledTimes(1);
        expect(lines.at(-1)).toBe('INVENTORY FAILED: outbound and session preview: unknown error');
    });

    it('does not claim a normal close when open fails', async () => {
        const { deps, session, lines } = fixture();
        deps.open.mockRejectedValue(new RangeError('not a database'));
        expect(await run([source], deps)).toBe(1);
        expect(deps.check).not.toHaveBeenCalled();
        expect(session.close).not.toHaveBeenCalled();
        expect(lines.at(-1)).toBe('DRY RUN FAILED: open storage: RangeError');
    });

    it('gives a close failure precedence over review and does not reopen', async () => {
        const { deps, session, lines } = fixture();
        session.preview.mockResolvedValue(['unverified: 1']);
        session.close.mockRejectedValue(new RangeError('could not close'));
        expect(await run([source, '--inventory-only'], deps)).toBe(1);
        expect(deps.check).not.toHaveBeenCalled();
        expect(lines.at(-2)).toBe('Total run time: 0.0 s');
        expect(lines.at(-1)).toBe('INVENTORY FAILED: stop storage: RangeError');
    });

    it('requires a clean storage check after a successful vector read and close', async () => {
        const { deps, lines } = fixture();
        deps.check.mockReturnValue(1);
        expect(await run([source], deps)).toBe(1);
        expect(lines.slice(-3)).toEqual(['Storage check verdict: NOT CLEAN', 'Total run time: 0.0 s', 'DRY RUN FAILED: storage check was not CLEAN']);
    });

    it('stops waiting once a redacted storage error leaves work pending', async () => {
        const { deps, lines, session, vectors } = fixture();
        vectors.counts.mockReturnValue({ total: 7, pending: 4 });
        deps.open.mockImplementation(async (_, _enableVectors, error) => {
            deps.wait.mockImplementation(async (ms) => {
                jest.advanceTimersByTime(ms);
                error('Memory embedding pass failed');
            });
            return session;
        });
        expect(await run([source], deps)).toBe(1);
        expect(deps.wait.mock.calls).toEqual([[1000]]);
        expect(lines).toContain('Storage error: Memory embedding pass failed');
        expect(lines).toContain('Embedding incomplete: 4 pending after 1.0 s');
        expect(lines.at(-1)).toBe('DRY RUN FAILED: observe embeddings: embedding stopped after a storage error: 4 pending; 1 error-level storage log(s)');
    });

    it('fails on non-throwing storage errors even after a successful preview', async () => {
        const { deps, lines, session } = fixture();
        deps.open.mockImplementation(async (_, _enableVectors, error) => {
            error('storage blew up\nmore detail');
            return session;
        });
        expect(await run([source], deps)).toBe(1);
        expect(lines).toContain('Storage error: storage blew up more detail');
        expect(lines.at(-1)).toBe('DRY RUN FAILED: 1 error-level storage log(s)');
    });
});
