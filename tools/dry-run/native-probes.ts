import { logger } from '@hughescr/logger';
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { inspectStores, readMemoryDirectories, reportContext, type StoreProbe } from './probe';
import { DryRunError } from './runtime';
import { previewOutbound, reportRecovery } from './storage';
import { createContextBuilder } from '@/agent';
import { systemClock, type SessionRole } from '@/agent/session';
import type { createStorageLayer } from '@/app';
import { createBootRecoveryRuntime } from '@/app/runtime';
import { sessionConfigSchema } from '@/config/schemas';
import { BskyRejectionBackend } from '@/integrations/bsky';
import { bskyDmCheckpointSchema, bskyFeedCheckpointSchema, bskyNotificationCheckpointSchema } from '@/integrations/bsky/checkpoint/types';
import { CalendarRegistryBackend } from '@/integrations/caldav';
import { ChannelRegistryBackend } from '@/integrations/discord';
import { discordChannelCheckpointSchema } from '@/integrations/discord/inbox/types';
import { createGuildId, DM_SCOPE } from '@/integrations/discord/types';
import { AllowlistSagaBackend, ApprovedOutboundActionBackend } from '@/services';
import { ESCALATE_AFTER_MS } from '@/services/approved-outbound-action/outcome-reporter';
import { PersonAllowlist, readUserVersion, type OperationalStateKey, type OperationalStateSchema } from '@/storage';

// Stryker disable all: native SQLite and production backend bindings exercised by the operator smoke run; probe result handling is tested with injected readers.

type Storage = Awaited<ReturnType<typeof createStorageLayer>>;

function quoteIdentifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
}

function rowCount(db: Database, table: string): number {
    return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${quoteIdentifier(table)}`).get()!.n;
}

// The app binds these roles individually; fail typecheck if a role is added but not previewed.
const SESSION_ROLES = Object.values({ conversation: 'conversation', perch: 'perch' } satisfies { [Role in SessionRole]: Role });

export function reportSchema(db: Database, log: (line: string) => void): void {
    log('Open checks: passed');
    log(`Schema version: ${readUserVersion(db)}`);
}

export function migrationInvariants(db: Database): { outbox: number, approved: number, sending: number } {
    // Unlike expiry, these reads consider even expired rows: the production dequeue ignores TTL.
    return db.query<{ outbox: number, approved: number, sending: number }, []>(`
        SELECT (SELECT count(*) FROM outbox) AS outbox,
               count(*) FILTER (WHERE state = 'approved') AS approved,
               count(*) FILTER (WHERE state = 'sending') AS sending
        FROM approved_actions WHERE state IN ('approved', 'sending')
    `).get()!;
}

export async function previewNativeStores(storage: Storage, log: (line: string) => void): Promise<string[]> {
    const now = Date.now();
    const clock = { ...systemClock, now: () => now };
    const backend = new ApprovedOutboundActionBackend(storage.db);
    const [review, sessions] = await Promise.all([
        previewOutbound(backend, new Date(now - ESCALATE_AFTER_MS).toISOString(), log),
        Promise.all(SESSION_ROLES.map(async (role) => {
            const journal = storage.createJournal(role, clock);
            // Use the production window and fold without calling runBoot (which writes).
            const recovery = createBootRecoveryRuntime(journal, clock, logger);
            const [id, { recovery: counts }] = await Promise.all([storage.createResumeStore(role).load(), recovery.loadRecovery()]);
            return { role, present: id !== undefined, counts };
        })),
    ]);
    if(sessions.filter(({ present }) => present).length !== rowCount(storage.db, 'session_resume')) {
        throw new DryRunError('unreadable or unknown-role session resume rows');
    }
    for(const { role, present, counts } of sessions) {
        reportRecovery(role, present, counts, log);
    }
    return review;
}

/** Use the same schemas as the integration checkpoint managers for their known keys. */
function checkpointSchema({ owner, name }: OperationalStateKey): OperationalStateSchema<unknown> {
    if(owner === 'discord' && /^channels\/[^/]+\/checkpoint$/.test(name)) {
        return discordChannelCheckpointSchema;
    }
    if(owner === 'bsky') {
        if(name === 'notifications/checkpoint') {
            return bskyNotificationCheckpointSchema;
        }
        if(name === 'dm/checkpoint') {
            return bskyDmCheckpointSchema;
        }
        if(/^feeds\/[^/]+\/checkpoint$/.test(name)) {
            return bskyFeedCheckpointSchema;
        }
    }
    // Legacy-only keys have no active integration schema; still decode their stored JSON.
    return z.unknown();
}

/** Use the production read APIs; compare SQL counts where the reads suppress invalid rows. */
function storeProbes(storage: Storage): StoreProbe[] {
    const { db } = storage;
    const allowlist = new PersonAllowlist(db);
    const saga = new AllowlistSagaBackend(db);
    const approvals = new ApprovedOutboundActionBackend(db);
    const calendar = new CalendarRegistryBackend(db);
    const channels = new ChannelRegistryBackend(db);
    const bsky = new BskyRejectionBackend(db);

    function probe(store: string, table: string, read: () => Promise<number>): StoreProbe {
        return {
            store,
            read: async () => {
                const count = await read();
                return { read: count, unreadable: rowCount(db, table) - count };
            },
        };
    }

    return [
        {
            store: 'memories',
            read:  async () => {
                const directories = db.query<{ dir: string, n: number }, [number]>(`
                    SELECT dir, count(*) AS n FROM memories WHERE expires_at IS NULL OR expires_at > ?
                    GROUP BY dir ORDER BY dir
                `).all(Math.floor(Date.now() / 1000));
                return readMemoryDirectories(directories, dir => storage.memoryBackend.list(dir));
            },
        },
        probe('contacts', 'contacts', async () => {
            const contacts = await storage.contactBackend.listContacts();
            return contacts.length;
        }),
        probe('person allowlist', 'allowlist', async () => {
            await allowlist.load();
            const entries = await allowlist.list();
            return entries.length;
        }),
        probe('allowlist saga', 'allowlist_sagas', async () => {
            const ids = db.query<{ id: string }, []>('SELECT id FROM allowlist_sagas ORDER BY id').all();
            const entries = await Promise.all(ids.map(({ id }) => saga.get(id)));
            return entries.filter(entry => entry.status === 'found').length;
        }),
        probe('approval admin pings', 'approved_action_admin_pings', async () => {
            const ids = db.query<{ action_id: string }, []>('SELECT action_id FROM approved_action_admin_pings ORDER BY action_id').all();
            const entries = await Promise.all(ids.map(({ action_id: actionId }) => approvals.getAdminPing(actionId)));
            return entries.filter(entry => entry !== undefined).length;
        }),
        probe('calendar registry', 'calendar_registrations', async () => {
            const users = await calendar.listRegisteredUserIds();
            const entries = await Promise.all([calendar.getSharedRecord(), ...users.map(user => calendar.getUserRecord(user))]);
            return entries.filter(entry => entry !== null).length;
        }),
        probe('channel registry', 'discord_channels', async () => {
            const scopes = db.query<{ scope: string }, []>('SELECT DISTINCT scope FROM discord_channels ORDER BY scope').all();
            const results = await Promise.all(scopes.map(({ scope }) => channels.getChannelsByScope(scope === DM_SCOPE ? DM_SCOPE : createGuildId(scope))));
            return results.reduce((count, rows) => count + rows.length, 0);
        }),
        {
            store: 'well-known channels',
            read:  async () => {
                const { length: read } = await channels.getAllWellKnownChannels();
                const { n } = db.query<{ n: number }, []>('SELECT count(*) AS n FROM discord_channels WHERE well_known IS NOT NULL').get()!;
                return { read, unreadable: n - read };
            },
        },
        probe('Bluesky rejections', 'bsky_rejections', async () => {
            const rejections = await bsky.listRejections();
            return rejections.length;
        }),
        probe('session journal', 'session_journal', async () => {
            const results = await Promise.all(SESSION_ROLES.map(role => storage.sessionJournalBackend.readSince(role, '')));
            return results.reduce((count, rows) => count + rows.length, 0);
        }),
        probe('operational state', 'operational_state', async () => {
            const rows = db.query<{ owner: string, name: string }, []>('SELECT owner, name FROM operational_state ORDER BY owner, name').all();
            const results = await Promise.all(rows.map(async ({ owner, name }) => {
                if(owner !== 'discord' && owner !== 'bsky') {
                    return false;
                }
                const key = { owner, name } satisfies OperationalStateKey;
                const result = await storage.operationalStateStore.read(key, checkpointSchema(key));
                return result.status === 'valid';
            }));
            return results.filter(Boolean).length;
        }),
    ];
}

export async function inspectNativeStores(storage: Storage, log: (line: string) => void): Promise<void> {
    log('Production read probes (decode only; not source parity):');
    await inspectStores(storeProbes(storage), log);
    const context = createContextBuilder({ backend: storage.memoryBackend });
    const { bootEventsWindowMs } = sessionConfigSchema.parse({});
    // createBootBundleBuilder's default in src/agent/session/boot-bundle.ts is not exported.
    const bootEventsLimit = 50;
    await reportContext(context, bootEventsWindowMs, bootEventsLimit, new Date(), () => performance.now(), log);
}
