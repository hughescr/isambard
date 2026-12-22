import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import type { CalendarService } from '@/agent';
import { TransactionRollbackFailedError } from '@/errors';
import { CalDAVClient, databaseErrorForLog, openCalendarRegistry, type CalendarRegistryOutcome } from '@/integrations/caldav';
import { CalendarCommandHandler, UnavailableCalendarCommandHandler } from '@/integrations/discord';
import type { ServiceHealthRegistry } from '@/services';

/** What the calendar feature gives the rest of the application. */
export interface CalendarIntegration {
    /** The CalDAV client and the registry; undefined when calendars are off, which leaves out the calendar context and tools. */
    calendarService: CalendarService | undefined
    /** Handles /calendar; when calendars are off it answers with the reason. */
    calendarHandler: Pick<CalendarCommandHandler, 'handle'>
}

/** The feature switched off, with one error log line. `reason` is shown to users; `details` only go to the log. */
function calendarsOff(reason: string, details: { error?: ReturnType<typeof databaseErrorForLog> } = {}): CalendarIntegration {
    logger.error({ ...details, msg: `Calendars are off: ${reason}. See "The database encryption key" in docs/storage-operations.md` });
    return { calendarService: undefined, calendarHandler: new UnavailableCalendarCommandHandler(reason) };
}

/**
 * Builds the calendar feature. It is off when the key that encrypts the stored passwords is
 * missing, malformed or wrong (see `openCalendarRegistry`), or when a database error stops the
 * check, such as a lock that another program holds; everything else then runs, and the CalDAV
 * service stays unconfigured in the health registry.
 *
 * @throws TransactionRollbackFailedError since the connection is then unsafe for every other store too
 */
export function createCalendarIntegration(db: Database, encryptionKey: string | undefined, healthRegistry: ServiceHealthRegistry, adminDiscordUserId: string): CalendarIntegration {
    let outcome: CalendarRegistryOutcome;
    try {
        outcome = openCalendarRegistry(db, encryptionKey);
    } catch (error) {
        if(error instanceof TransactionRollbackFailedError) {
            throw error;
        }
        return calendarsOff('a database error stopped the check of the stored calendar passwords', { error: databaseErrorForLog(error) });
    }
    if(outcome.registry === undefined) {
        return calendarsOff(outcome.unavailable);
    }
    const { registry } = outcome;
    const client = new CalDAVClient({ healthRegistry });
    healthRegistry.sendEvent('caldav', { type: 'CONFIGURE' });
    healthRegistry.sendEvent('caldav', { type: 'CONNECT_SUCCESS' });
    return { calendarService: { client, registry }, calendarHandler: new CalendarCommandHandler(client, registry, adminDiscordUserId) };
}
