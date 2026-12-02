/**
 * Legacy readers for the work stores of the DynamoDB table (#155 migration): the outbox, the
 * allowlist saga, approved outbound actions and their admin-ping records. Each reader recognises
 * its partition by exact key, checks that the key and the body agree, and decodes the body with the
 * schema the production code validated it with. They never write and never touch AWS; the raw
 * `TTL` attribute is left to the caller (every one of these rows carries one, and it is required).
 * A row that cannot be represented faithfully stops the migration (`invalidRow`, or the schema's
 * own `ZodError`), it is never skipped.
 *
 * @module tools/migrate/legacy/work
 */
import { invalidRow, type LegacyKeys } from './shared';
import { allowlistSagaSchema, type AllowlistSaga } from '@/services/allowlist-saga/types';
import { adminPingSchema, approvedOutboundActionSchema, type AdminPing, type ApprovedOutboundAction } from '@/services/approved-outbound-action/types';
import { outboxItemSchema, type OutboxItem, type OutboxPriority, type OutboxService } from '@/services/outbox/types';

const OUTBOX_PK_PREFIX    = 'OUTBOX#';
const SAGA_PK             = 'ALLOWLIST#SAGA';
const ACTION_PK           = 'APPROVAL#SAGA';
const ADMIN_PING_PK       = 'APPROVAL#ADMIN_PING';
const ITEM_SORT_KEY       = /^ITEM#(?<rank>[012])#(?<dedupeKey>.*)/s;
const ID_SORT_KEY_PREFIX  = 'SAGA#';

/** The priority each rank (the digit the legacy sort key packed) stands for. */
const PRIORITY_BY_RANK = ['high', 'medium', 'low'] as const satisfies readonly OutboxPriority[];

/** One outbox row: the columns the legacy key carried, plus the whole validated item. */
export interface OutboxRow {
    readonly service:       OutboxService
    readonly priority:      OutboxPriority
    /** 0 high, 1 medium, 2 low: the `priority` column. */
    readonly priorityRank:  0 | 1 | 2
    readonly dedupeKey:     string
    /** The `next_attempt_at` column; absent for rows written before delayed delivery. */
    readonly nextAttemptAt: string | undefined
    readonly item:          OutboxItem
}

/** One allowlist saga: the guard column values plus the whole validated saga. */
export interface AllowlistSagaRow {
    readonly id:        string
    readonly state:     AllowlistSaga['state']
    readonly createdAt: string
    readonly updatedAt: string
    readonly saga:      AllowlistSaga
}

/** One admin-ping record; `message` is present when the ping carried the controls. */
export interface AdminPingRow {
    readonly actionId: string
    readonly message:  AdminPing['message']
}

/** The id after `SAGA#` in a sort key, or undefined when the key is not of that form. */
function idFromSortKey(sk: string): string | undefined {
    return sk.startsWith(ID_SORT_KEY_PREFIX) ? sk.slice(ID_SORT_KEY_PREFIX.length) : undefined;
}

function readOutbox(keys: LegacyKeys, value: Record<string, unknown>): OutboxRow {
    const service = keys.PK.slice(OUTBOX_PK_PREFIX.length);
    if(service === '') {
        return invalidRow('outbox service is empty');
    }
    const groups = ITEM_SORT_KEY.exec(keys.SK)?.groups;
    if(groups === undefined) {
        return invalidRow('outbox sort key is not ITEM#<priority>#<dedupe key>');
    }
    const item = outboxItemSchema.parse(value);
    const rank = Number(groups.rank) as 0 | 1 | 2;
    if(item.service !== service) {
        return invalidRow('outbox key service differs from the item service');
    }
    if(item.priority !== PRIORITY_BY_RANK[rank]) {
        return invalidRow('outbox key priority differs from the item priority');
    }
    if(item.dedupeKey !== groups.dedupeKey) {
        return invalidRow('outbox key dedupe key differs from the item dedupe key');
    }
    if(item.ttl !== undefined && item.ttl !== value.TTL) {
        return invalidRow('outbox item ttl differs from the TTL attribute');
    }
    return { service: item.service, priority: item.priority, priorityRank: rank, dedupeKey: item.dedupeKey, nextAttemptAt: item.progress.nextAttemptAt, item };
}

function readAllowlistSaga(keys: LegacyKeys, value: Record<string, unknown>): AllowlistSagaRow {
    const saga = allowlistSagaSchema.parse(value);
    if(idFromSortKey(keys.SK) !== saga.id) {
        return invalidRow('allowlist saga sort key is not SAGA#<id> of the saga');
    }
    return { id: saga.id, state: saga.state, createdAt: saga.createdAt, updatedAt: saga.updatedAt, saga };
}

function readApprovedAction(keys: LegacyKeys, value: Record<string, unknown>): ApprovedOutboundAction {
    const action = approvedOutboundActionSchema.parse(value);
    if(idFromSortKey(keys.SK) !== action.id) {
        return invalidRow('approved action sort key is not SAGA#<id> of the action');
    }
    return action;
}

function readAdminPing(keys: LegacyKeys, value: Record<string, unknown>): AdminPingRow {
    const actionId = idFromSortKey(keys.SK);
    if(actionId === undefined || actionId === '') {
        return invalidRow('admin ping sort key is not SAGA#<action id>');
    }
    return { actionId, message: adminPingSchema.parse(value).message };
}

/**
 * Readers for the work stores. TTL: every row carries the raw `TTL` attribute and it is required:
 * outbox (the item's own `ttl` when it has one, else 24 hours from the last write), saga (30 days
 * from its creation), approved action and its admin ping (30 days from the action's creation).
 */
export const workReaders = [
    {
        kind:    'outbox',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(OUTBOX_PK_PREFIX),
        read:    readOutbox,
    },
    {
        kind:    'allowlistSaga',
        matches: (keys: LegacyKeys): boolean => keys.PK === SAGA_PK,
        read:    readAllowlistSaga,
    },
    {
        kind:    'approvedAction',
        matches: (keys: LegacyKeys): boolean => keys.PK === ACTION_PK,
        read:    readApprovedAction,
    },
    {
        kind:    'adminPing',
        matches: (keys: LegacyKeys): boolean => keys.PK === ADMIN_PING_PK,
        read:    readAdminPing,
    },
] as const;
