import { describe, expect, it, jest } from 'bun:test';
import { inspectStores, readMemoryDirectories, reportContext } from '../../../../tools/dry-run/probe';
import { previewOutbound, reportFirstPass, reportRecovery } from '../../../../tools/dry-run/storage';

const expiry = {
    session_journal:             0,
    outbox:                      0,
    allowlist_sagas:             0,
    approved_actions:            0,
    approved_action_admin_pings: 0,
    bsky_rejections:             0,
    memories:                    1,
};

const cutoff = '2026-12-01T00:00:00.000Z';
const email = { id: 'email-id', state: 'failed' as const, failureKind: 'transient' as const, type: 'email_send' as const };
const reply = { ...email, id: 'reply-id', type: 'bsky_reply' as const };
const permanent = { ...email, id: 'permanent-id', failureKind: 'permanent' as const };
const executed = { ...email, id: 'executed-id', state: 'executed' as const };
const unknown = { ...email, id: 'unknown-id', state: 'unverified' as const };
const escalated = { ...unknown, id: 'escalated-id', escalated: true };

function listing(unreadable: number) {
    return {
        listAll:               jest.fn(async () => ({ actions: [email, reply, permanent, executed, unknown, escalated], unreadable })),
        listOpen:              jest.fn(async () => [unknown, escalated]),
        listOutcomeReportWork: jest.fn(async (_since: string) => [unknown, executed]),
    };
}

describe('expiry and previews', () => {
    it('prints every available count but refuses missing counts and failed tables', () => {
        const log = jest.fn();
        const { memories: _missing, ...deleted } = expiry;
        expect(() => reportFirstPass({ deleted, failed: ['outbox'] }, log)).toThrow('expiry first pass failed for: outbox, memories');
        expect(log.mock.calls).toEqual([
            ['Expiry (on this snapshot, as of this run):'], ['Expiry deleted session_journal: 0'], ['Expiry deleted outbox: 0'],
            ['Expiry deleted allowlist_sagas: 0'], ['Expiry deleted approved_actions: 0'], ['Expiry deleted approved_action_admin_pings: 0'],
            ['Expiry deleted bsky_rejections: 0'],
        ]);
    });

    it('refuses a single incomplete table', () => {
        const log = jest.fn();
        expect(() => reportFirstPass({ deleted: expiry, failed: ['outbox'] }, log)).toThrow('expiry first pass failed for: outbox');
        expect(log).toHaveBeenCalledTimes(8);
    });

    it('lists only unverified rows from the open actions', async () => {
        const log = jest.fn();
        const sending = { ...email, id: 'sending-id', state: 'sending' as const };
        const backend = {
            listAll:               async () => ({ actions: [unknown, sending], unreadable: 0 }),
            listOpen:              async () => [sending, unknown],
            listOutcomeReportWork: async () => [],
        };
        expect(await previewOutbound(backend, cutoff, log)).toEqual(['unverified: 1']);
        expect(log.mock.calls).toEqual([
            ['Approved outbound actions: 2 readable, 0 unreadable'], ['Outbound CANDIDATES (groups can overlap):'],
            ['  unverified: 1 [unknown-id]'], ['  escalated unverified: 0'], ['  transient failures: 0'], ['  outcome report / escalation: 0'],
        ]);
    });

    it('takes all three production listings and reports overlapping groups without a total', async () => {
        const log = jest.fn();
        const backend = listing(0);
        expect(await previewOutbound(backend, cutoff, log)).toEqual([
            'unverified: 2', 'escalated unverified: 1', 'transient failures (email_send): 1',
            'transient failures (bsky_reply): 1', 'outcome report / escalation: 2',
        ]);
        expect(log.mock.calls).toEqual([
            ['Approved outbound actions: 6 readable, 0 unreadable'], ['Outbound CANDIDATES (groups can overlap):'],
            ['  unverified: 2 [unknown-id, escalated-id]'], ['  escalated unverified: 1 [escalated-id]'],
            ['  transient failures (email_send): 1 [email-id]'], ['  transient failures (bsky_reply): 1 [reply-id]'],
            ['  outcome report / escalation: 2 [unknown-id, executed-id]'],
        ]);
        expect(backend.listAll).toHaveBeenCalledTimes(1);
        expect(backend.listOpen).toHaveBeenCalledTimes(1);
        expect(backend.listOutcomeReportWork.mock.calls).toEqual([[cutoff]]);
    });

    it('names the empty groups and does not ask for a review for terminal rows', async () => {
        const log = jest.fn();
        const backend = {
            listAll:               async () => ({ actions: [permanent, executed], unreadable: 0 }),
            listOpen:              async () => [],
            listOutcomeReportWork: async () => [],
        };
        expect(await previewOutbound(backend, cutoff, log)).toEqual([]);
        expect(log.mock.calls).toEqual([
            ['Approved outbound actions: 2 readable, 0 unreadable'], ['Outbound CANDIDATES (groups can overlap):'],
            ['  unverified: 0'], ['  escalated unverified: 0'], ['  transient failures: 0'], ['  outcome report / escalation: 0'],
        ]);
    });

    it('rejects any unreadable action without reporting candidates', async () => {
        const log = jest.fn();
        await expect(previewOutbound(listing(1), cutoff, log)).rejects.toThrow('1 unreadable approved outbound action(s)');
        expect(log.mock.calls).toEqual([['Approved outbound actions: 6 readable, 1 unreadable']]);
    });

    it.each(['listAll', 'listOpen', 'listOutcomeReportWork'] as const)('rejects a query error in %s', async (method) => {
        const log = jest.fn();
        const backend = listing(0);
        backend[method].mockRejectedValue(new RangeError('private value'));
        await expect(previewOutbound(backend, cutoff, log)).rejects.toBeInstanceOf(RangeError);
        expect(log).not.toHaveBeenCalled();
    });

    it('reports just session id presence and the folded journal counts', () => {
        const log = jest.fn();
        reportRecovery('conversation', true, {
            lostTasks: [{ id: 'task' }], undelivered: [{ text: 'secret' }], deliveredEnvelopeIds: ['delivered', 'another'],
        }, log);
        reportRecovery('perch', false, { lostTasks: [], undelivered: [], deliveredEnvelopeIds: [] }, log);
        expect(log.mock.calls).toEqual([
            ['Session conversation: resume id present: would attempt resume if this role is enabled'],
            ['Journal conversation: 1 lost tasks, 1 undelivered envelopes, 2 delivered ids'],
            ['Session perch: no resume id: would open fresh'],
            ['Journal perch: 0 lost tasks, 0 undelivered envelopes, 0 delivered ids'],
        ]);
    });
});

describe('production read probes', () => {
    it('reports lengths and times without reporting context', async () => {
        const log = jest.fn();
        let clock = 100;
        const now = new Date(1000);
        const builder = {
            loadCoreIdentity:      jest.fn(async () => 'hidden'),
            loadHotState:          jest.fn(async (_now: Date) => ''),
            loadRecentEventsSince: jest.fn(async (_window: number, _limit: number, _now: Date) => [{ content: 'private' }]),
        };
        await reportContext(builder, 31_000, 7, now, () => clock++, log);
        expect(builder.loadCoreIdentity).toHaveBeenCalledTimes(1);
        expect(builder.loadHotState.mock.calls).toEqual([[now]]);
        expect(builder.loadRecentEventsSince.mock.calls).toEqual([[31_000, 7, now]]);
        expect(log.mock.calls).toEqual([
            ['Context core identity: 6 chars, 1 ms'], ['Context hot state: 0 chars, 1 ms (empty for this input)'],
            ['Context recent events: 1 events, 1 ms'],
        ]);
    });

    it('does not convert a context probe error into an empty result', async () => {
        const log = jest.fn();
        const builder = {
            loadCoreIdentity:      async () => { throw new RangeError('private'); },
            loadHotState:          async () => '',
            loadRecentEventsSince: async () => [],
        };
        await expect(reportContext(builder, 1, 1, new Date(0), () => 0, log)).rejects.toBeInstanceOf(RangeError);
        expect(log).not.toHaveBeenCalled();
    });

    it('waits for the last context probe and propagates its rejection', async () => {
        const log = jest.fn();
        const builder = {
            loadCoreIdentity:      async () => '',
            loadHotState:          async () => '',
            loadRecentEventsSince: async () => { throw new RangeError('private'); },
        };
        await expect(reportContext(builder, 1, 1, new Date(0), () => 0, log)).rejects.toBeInstanceOf(RangeError);
        expect(log.mock.calls).toEqual([
            ['Context core identity: 0 chars, 0 ms (empty for this input)'], ['Context hot state: 0 chars, 0 ms (empty for this input)'],
        ]);
    });

    it('names a non-Error read failure as unknown without echoing it', async () => {
        const log = jest.fn();
        const probes = [{ store: 'odd', read: jest.fn<() => Promise<{ read: number, unreadable: number }>>().mockRejectedValue({ raw: 'private row' }) }];
        await expect(inspectStores(probes, log)).rejects.toThrow('store reads failed: odd (unknown error)');
        expect(log.mock.calls).toEqual([['Store odd: read failed (unknown error)']]);
    });

    it('keeps failure order across several thrown reads', async () => {
        const probes = [
            { store: 'a', read: async () => { throw new RangeError('x'); } },
            { store: 'b', read: async () => { throw new TypeError('y'); } },
        ];
        await expect(inspectStores(probes, jest.fn())).rejects.toThrow('store reads failed: a (RangeError), b (TypeError)');
    });

    it('fails on a single unreadable row', async () => {
        const log = jest.fn();
        await expect(inspectStores([{ store: 'one', read: async () => ({ read: 0, unreadable: 1 }) }], log)).rejects.toThrow('store reads failed: one (1 unreadable)');
        expect(log.mock.calls).toEqual([['Store one: 0 rows read, 1 unreadable']]);
    });

    it('lists every memory directory, including users, and counts skipped rows', async () => {
        const list = jest.fn(async (directory: string) => ({ items: [directory] }));
        const directories = [{ dir: '/state', n: 1 }, { dir: '/users/x', n: 2 }];
        await expect(readMemoryDirectories(directories, list)).resolves.toEqual({ read: 2, unreadable: 1 });
        expect(list.mock.calls).toEqual([['/state'], ['/users/x']]);
    });

    it('reports valid rows and continues after a thrown read or unreadable rows', async () => {
        const log = jest.fn();
        const probes = [
            { store: 'one', read: async () => ({ read: 1, unreadable: 0 }) },
            { store: 'two', read: async () => { throw new RangeError('raw sensitive data'); } },
            { store: 'three', read: async () => ({ read: 0, unreadable: 2 }) },
            { store: 'four', read: async () => ({ read: 0, unreadable: 0 }) },
        ];
        await expect(inspectStores(probes, log)).rejects.toThrow('store reads failed: two (RangeError), three (2 unreadable)');
        expect(log.mock.calls).toEqual([
            ['Store one: 1 rows read, 0 unreadable'], ['Store two: read failed (RangeError)'],
            ['Store three: 0 rows read, 2 unreadable'], ['Store four: 0 rows read, 0 unreadable'],
        ]);
    });

    it('does not fail for empty or readable stores', async () => {
        const log = jest.fn();
        await expect(inspectStores([{ store: 'empty', read: async () => ({ read: 0, unreadable: 0 }) }], log)).resolves.toBeUndefined();
        expect(log.mock.calls).toEqual([['Store empty: 0 rows read, 0 unreadable']]);
    });
});
