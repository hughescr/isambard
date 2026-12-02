/**
 * Legacy readers for the state stores of the DynamoDB table (#155 migration): the session journal,
 * the session-resume record and operational state. Each reader recognises its partition by key,
 * checks that the key and the body agree, and decodes the body with the schema the production code
 * validated it with. They never write and never touch AWS; the raw `TTL` attribute is left to the
 * caller. A row that cannot be represented faithfully stops the migration (`invalidRow`, or the
 * schema's own `ZodError`), it is never skipped.
 *
 * @module tools/migrate/legacy/state
 */
import { invalidRow, type LegacyKeys } from './shared';
import { journalEntrySchema, type JournalEntry } from '@/storage/session-journal/types';
import { sessionResumeItemSchema, type SessionId } from '@/storage/session-resume/types';

const JOURNAL_PK_PREFIX = 'SESSION_JOURNAL#';
const RESUME_PK_PREFIX  = 'TASK_SESSION#';
const STATE_PK_PREFIX   = 'OPERATIONAL_STATE#';

/** `<ISO time>#<sequence>`; the writer pads the sequence to six digits, a long-lived process could exceed that. */
const JOURNAL_SORT_KEY = /^([^#]+)#(\d{6,})$/;

const resumeBodySchema = sessionResumeItemSchema.omit({ PK: true, SK: true });

/** One session-journal row. `sortKey` is the legacy order key: rows of a role are inserted in its order. */
export interface SessionJournalRow {
    /** The conductor role from the key. Not narrowed: the journal never validated it. */
    readonly role:    string
    readonly sortKey: string
    /** The entry time as the canonical ISO string (equal to the sort key's time). */
    readonly at:      string
    readonly type:    JournalEntry['type']
    readonly entry:   JournalEntry
}

/** One session-resume record. `role` stays a plain string so a preflight can name an unknown one. */
export interface SessionResumeRow {
    readonly role:      string
    readonly sessionId: SessionId
    readonly updatedAt: string
}

/** One operational-state row; `content` is the stored text exactly as written, valid JSON or not. */
export interface OperationalStateRow {
    readonly owner:     string
    readonly name:      string
    readonly content:   string
    readonly updatedAt: string
}

function readSessionJournal(keys: LegacyKeys, value: Record<string, unknown>): SessionJournalRow {
    const role = keys.PK.slice(JOURNAL_PK_PREFIX.length);
    if(role === '') {
        return invalidRow('session journal role is empty');
    }
    const match = JOURNAL_SORT_KEY.exec(keys.SK);
    if(match === null) {
        return invalidRow('session journal sort key is not <time>#<sequence>');
    }
    const time = match[1];
    if(value.at !== time) {
        return invalidRow('session journal sort key time differs from the entry time');
    }
    const entry = journalEntrySchema.parse(value);
    if(entry.at.toISOString() !== time) {
        return invalidRow('session journal entry time is not a canonical ISO time');
    }
    return { role, sortKey: keys.SK, at: time, type: entry.type, entry };
}

function readSessionResume(keys: LegacyKeys, value: Record<string, unknown>): SessionResumeRow {
    const role = keys.PK.slice(RESUME_PK_PREFIX.length);
    if(role === '') {
        return invalidRow('session-resume role is empty');
    }
    if(keys.SK !== keys.PK) {
        return invalidRow('session-resume sort key differs from its partition key');
    }
    const parsed = resumeBodySchema.safeParse(value);
    if(!parsed.success) {
        // The body is a flat object, so every issue's path is its one field name; never the value.
        const fields = parsed.error.issues.map(issue => String(issue.path[0])).join(', ');
        return invalidRow(`session-resume row for role "${role}" has unreadable fields: ${fields}`);
    }
    return { role, sessionId: parsed.data.sessionId, updatedAt: parsed.data.updatedAt };
}

function readOperationalState(keys: LegacyKeys, value: Record<string, unknown>): OperationalStateRow {
    const owner = keys.PK.slice(STATE_PK_PREFIX.length);
    if(owner === '') {
        return invalidRow('operational-state owner is empty');
    }
    if(keys.SK === '') {
        return invalidRow('operational-state name is empty');
    }
    if(typeof value.content !== 'string') {
        return invalidRow('operational-state content must be text');
    }
    if(typeof value.updatedAt !== 'string') {
        return invalidRow('operational-state update time must be text');
    }
    return { owner, name: keys.SK, content: value.content, updatedAt: value.updatedAt };
}

/**
 * Readers for the state stores. TTL: journal rows always carry one (30 days; required), session
 * resume and operational state never carry one.
 */
export const stateReaders = [
    {
        kind:    'sessionJournal',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(JOURNAL_PK_PREFIX),
        read:    readSessionJournal,
    },
    {
        kind:    'sessionResume',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(RESUME_PK_PREFIX),
        read:    readSessionResume,
    },
    {
        kind:    'operationalState',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(STATE_PK_PREFIX),
        read:    readOperationalState,
    },
] as const;
