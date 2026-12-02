import { isDeepStrictEqual } from 'node:util';
import { InvalidSource, type Expectation, type Source } from './model';
import { InvariantViolationError } from '@/errors';
import { calendarRegistryRecordSchema } from '@/integrations/caldav';

/** Compare a calendar registration and both ordered child tables. */
export function calendar(source: Source): Expectation {
    const prefix = 'CALCAL#';
    if(!source.PK.startsWith(prefix) || source.SK !== 'CALENDARS') {
        throw new InvariantViolationError('verify.calendar', 'invalid calendar key');
    }
    const scope = source.PK.slice(prefix.length);
    // The production reader uses the key even if a stale body holds a different scope: the scope
    // below only makes the rest of the body validate, and any non-empty scope key is a valid user ID.
    const { PK: _pk, SK: _sk, userId: _legacyScope, ...fields } = source.fields;
    const effective = { ...fields, scope: { kind: 'personal', userId: scope } };
    const item = calendarRegistryRecordSchema.parse(effective);
    if(!isDeepStrictEqual(effective, item)) {
        throw new InvalidSource();
    }
    const rows: Expectation['rows'] = [{
        table:  'calendar_registrations',
        values: { scope, created_at: item.createdAt, updated_at: item.updatedAt },
    }];
    for(const [serverPosition, server] of item.servers.entries()) {
        rows.push({
            table:  'calendar_servers',
            values: {
                scope,
                position:    serverPosition,
                server_id:   server.serverId,
                description: server.description,
                server_url:  server.serverUrl,
                username:    server.username,
                password:    server.password,
            },
        });
        for(const [position, entry] of server.calendars.entries()) {
            rows.push({
                table:  'calendar_entries',
                values: { scope, server_position: serverPosition, position, calendar_path: entry.calendarPath, label: entry.label },
            });
        }
    }
    return { rows };
}
