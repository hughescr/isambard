/**
 * The calendar registry (#155, design §5.3, §8.2 step 4).
 *
 * One legacy item per scope becomes one registration, its servers and their calendars, parents
 * first. The scope is taken from the item's key (`CALCAL#<user id>` or `CALCAL#SHARED`).
 * `position` is the index in the stored array, from 0, so positions are dense and keep the stored
 * order; a server id that appears twice is kept twice, in order (nothing made it unique).
 *
 * @module tools/migrate/builder/calendar
 */
import type { LiveRows } from '../cutoff';
import { insert, type BuildContext } from './insert';

const CALENDAR_KEY_PREFIX = 'CALCAL#';

export function writeCalendars(context: BuildContext, rows: LiveRows['calendar']): void {
    for(const row of rows) {
        const scope = row.keys.PK.slice(CALENDAR_KEY_PREFIX.length);
        const { servers, createdAt, updatedAt } = row.value;
        insert(context, 'calendar_registrations', row, { scope, created_at: createdAt, updated_at: updatedAt });
        for(const [serverPosition, server] of servers.entries()) {
            insert(context, 'calendar_servers', row, {
                scope,
                position:    serverPosition,
                server_id:   server.serverId,
                description: server.description,
                server_url:  server.serverUrl,
                username:    server.username,
                password:    server.password,
            });
            for(const [position, calendar] of server.calendars.entries()) {
                insert(context, 'calendar_entries', row, {
                    scope,
                    server_position: serverPosition,
                    position,
                    calendar_path:   calendar.calendarPath,
                    label:           calendar.label,
                });
            }
        }
    }
}
