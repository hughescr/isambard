import { z } from 'zod';
import { InvalidSource, type Expectation, type Source } from './model';
import { epochSecondsSchema, journalEntrySchema } from '@/storage';

const roleSchema = z.enum(['conversation', 'perch']);
const timestampSchema = z.iso.datetime();

export function sessionJournal({ PK, SK, fields }: Source): Expectation {
    const role = roleSchema.parse(PK.slice('SESSION_JOURNAL#'.length));
    const at = timestampSchema.parse(fields.at);
    // padStart(6) is a minimum width; the writer never wraps or truncates the counter.
    if(/^([^#]+)#\d{6,}$/u.exec(SK)?.[1] !== at) {
        throw new InvalidSource();
    }
    const { PK: _pk, SK: _sk, TTL: _ttl, ...body } = fields;
    const parsed = journalEntrySchema.parse(body);
    if(Object.keys(body).some(key => !Object.hasOwn(parsed, key))) {
        throw new InvalidSource();
    }
    const entry = { ...parsed, at };
    const expiresAt = epochSecondsSchema.parse(fields.TTL);
    return { expiresAt, rows: [{ table: 'session_journal', values: { role, at, type: entry.type, entry, expires_at: expiresAt } }] };
}
