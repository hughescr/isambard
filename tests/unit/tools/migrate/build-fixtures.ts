/**
 * Legacy rows for the migration build's tests: typed DynamoDB items built from plain JS, decoded
 * by the tool's own classifier (so every fixture passes the strict readers), and a full dump of
 * the built tables ordered by primary key.
 */
import type { Database } from 'bun:sqlite';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { TABLES, type TableName } from '../../../../tools/migrate/builder/insert';
import { classify } from '../../../../tools/migrate/classify';
import { applyCutoff, type LiveRows } from '../../../../tools/migrate/cutoff';
import type { AttributeMap } from '../../../../tools/migrate/legacy/shared';
import { toAttributeValue } from './legacy-av-fixtures';

export const ID_A = '11111111-1111-4111-8111-111111111111';
export const ID_B = '22222222-2222-4222-8222-222222222222';
export const ID_C = '33333333-3333-4333-8333-333333333333';
export const NOW = '2026-11-05T12:00:00.000Z';
export const LATER = '2026-11-06T08:30:00.000Z';
export const TTL = 1_800_000_000;
export const SNOWFLAKE = '123456789012345678';
export const SNOWFLAKE_B = '987654321098765432';

/** One typed item; a `Set` becomes a string set, `undefined` members are omitted. */
export function item(PK: string, SK: string, attributes: Record<string, unknown>): AttributeMap {
    const entries = Object.entries(attributes)
        .filter(([, value]) => value !== undefined)
        .map(([name, value]): [string, AttributeValue] => [name, value instanceof Set ? { SS: [...value] as string[] } : toAttributeValue(value)]);
    return { PK: { S: PK }, SK: { S: SK }, ...Object.fromEntries(entries) };
}

/** The live rows the tool would hand the build for `items`; a fixture the readers reject is a test bug. */
export function live(items: readonly AttributeMap[]): LiveRows {
    const classification = classify(items);
    if(classification.rejects.length > 0) {
        throw new TypeError(`fixture rejected: ${classification.rejects.map(reject => reject.reason).join('; ')}`);
    }
    return applyCutoff(classification, 0).live;
}

/** A memory row whose time-index keys are the ones production derives from its path and update time, unless `attributes` gives others. */
export function memory(path: string, attributes: Record<string, unknown> = {}): AttributeMap {
    const slash = path.lastIndexOf('/');
    const parent = slash === 0 ? '/' : path.slice(0, slash);
    const second = path.indexOf('/', 1);
    const updatedAt = typeof attributes.updatedAt === 'string' ? attributes.updatedAt : LATER;
    return item(`DIR#${parent}`, `FILE#${path.slice(slash + 1)}`, {
        GSI1PK:      `LAYER#${second === -1 ? path.slice(1) : path.slice(1, second)}`,
        GSI1SK:      `UPDATED#${updatedAt}`,
        path,
        content:     `content of ${path}`,
        contentType: 'text/plain',
        createdAt:   NOW,
        updatedAt,
        ...attributes,
    });
}

export function contact(personId: string, attributes: Record<string, unknown> = {}): AttributeMap {
    return item(`CONTACT#${personId}`, 'PROFILE', {
        personId,
        displayName: `Person ${personId}`,
        identifiers: [{ platform: 'name', value: `Person ${personId}` }],
        createdAt:   NOW,
        updatedAt:   LATER,
        ...attributes,
    });
}

export function allowlisted(personId: string, attributes: Record<string, unknown> = {}): AttributeMap {
    return item('PERSON#ALLOWLIST', `PERSON#${personId}`, { personId, addedAt: NOW, addedBy: 'operator', ...attributes });
}

export function calendar(owner: string, servers: unknown[]): AttributeMap {
    return item(`CALCAL#${owner}`, 'CALENDARS', { servers, createdAt: NOW, updatedAt: LATER });
}

export function server(serverId: string, calendars: { calendarPath: string, label: string }[], description = 'iCloud'): Record<string, unknown> {
    return { serverId, description, serverUrl: 'https://caldav.example.com/', username: 'ada', password: 'app-password', calendars };
}

export function channel(channelId: string, attributes: { scope?: string, isMuted?: boolean, wellKnown?: string } = {}): AttributeMap {
    const scope = attributes.scope ?? 'DM';
    return item(`CHANNEL#${channelId}`, 'METADATA', {
        channelId,
        guildId:     scope,
        isMuted:     attributes.isMuted ?? false,
        isWellKnown: attributes.wellKnown,
        GSI1PK:      `GUILD#${scope}`,
        GSI2PK:      attributes.wellKnown === undefined ? undefined : `WELLKNOWN#${attributes.wellKnown}`,
        GSI2SK:      attributes.wellKnown === undefined ? undefined : 'CHANNEL',
        createdAt:   NOW,
        updatedAt:   LATER,
    });
}

/** A journal row; a `shutdown` entry unless `attributes` gives another. */
export function journal(role: string, at: string, sequence: string, attributes?: Record<string, unknown>): AttributeMap {
    return item(`SESSION_JOURNAL#${role}`, `${at}#${sequence}`, { at, ...attributes ?? { type: 'shutdown' }, TTL });
}

export function resume(role: string, sessionId = ID_A): AttributeMap {
    return item(`TASK_SESSION#${role}`, `TASK_SESSION#${role}`, { sessionId, updatedAt: LATER });
}

export function operationalState(owner: string, name: string, content: string): AttributeMap {
    return item(`OPERATIONAL_STATE#${owner}`, name, { content, updatedAt: LATER });
}

export function outboxItem(dedupeKey: string): AttributeMap {
    return item('OUTBOX#discord', `ITEM#0#${dedupeKey}`, {
        id:          ID_A, createdAt:   NOW, type:        'agent_response', service:     'discord', destination: SNOWFLAKE, payload:     { text: 'hello' },
        priority:    'high', dedupeKey, progress:    { attemptCount: 0 }, epoch:       3, TTL,
    });
}

export function saga(id: string, attributes: Record<string, unknown> = {}): AttributeMap {
    return item('ALLOWLIST#SAGA', `SAGA#${id}`, {
        id, platform: 'email', identifierValue: 'ada@example.com', addedBy: 'outbound-approval', createdAt: NOW, updatedAt: LATER, state: 'pending_name', TTL,
        ...attributes,
    });
}

export function action(id: string, attributes: Record<string, unknown> = {}): AttributeMap {
    return item('APPROVAL#SAGA', `SAGA#${id}`, {
        id, state:          'executed', type:           'email_send', params:         { draftId: 'draft-1', nested: { list: [1, 'two'] } },
        approvalCard:   { channelId: SNOWFLAKE, messageId: SNOWFLAKE_B }, firstClaimedAt: NOW, createdAt:      NOW, updatedAt:      LATER, TTL,
        ...attributes,
    });
}

export function adminPing(actionId: string, message?: { channelId: string, messageId: string }): AttributeMap {
    return item('APPROVAL#ADMIN_PING', `SAGA#${actionId}`, { message, TTL });
}

export function rejection(uuid: string, attributes: Record<string, unknown> = {}): AttributeMap {
    return item('BSKY#REJECTED', `REJECTION#${uuid}`, {
        type: 'dm', uuid, text: 'a dm', recipientHandles: ['ada.example.com', 'abe.example.com'], convoId: 'convo-1', reason: 'not allowlisted', rejectedAt: NOW, TTL,
        ...attributes,
    });
}

const PRIMARY_KEYS: Record<TableName, string> = {
    memories:                    'id',
    memory_tags:                 'tag, memory_id',
    contacts:                    'person_id',
    contact_identifiers:         'person_id, position',
    allowlist:                   'person_id',
    calendar_registrations:      'scope',
    calendar_servers:            'scope, position',
    calendar_entries:            'scope, server_position, position',
    discord_channels:            'channel_id',
    session_journal:             'id',
    session_resume:              'role',
    operational_state:           'owner, name',
    outbox:                      'seq',
    allowlist_sagas:             'id',
    approved_actions:            'id',
    approved_action_admin_pings: 'action_id',
    bsky_rejections:             'uuid',
};

/** Every row of `table`, every column, ordered by primary key. */
export function rows(db: Database, table: TableName): unknown[] {
    return db.query(`SELECT * FROM ${table} ORDER BY ${PRIMARY_KEYS[table]}`).all();
}

/** Every built table, every column, ordered by primary key, plus the AUTOINCREMENT counters. */
export function dump(db: Database): Record<string, unknown[]> {
    return {
        ...Object.fromEntries(TABLES.map(table => [table, rows(db, table)])),
        sqlite_sequence: db.query('SELECT name, seq FROM sqlite_sequence ORDER BY name').all(),
    };
}
