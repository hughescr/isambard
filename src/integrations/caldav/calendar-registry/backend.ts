import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { passwordCell } from './password-encryption';
import {
    type CalendarRegistryRecord,
    type CalendarServerEntry,
    calendarRegistryRecordSchema,
    calendarRegistryScopeSchema,
    calendarServerEntrySchema,
    withoutUrlCredentials
} from './types';
import { InvariantViolationError, ValidationError } from '@/errors';
import { immediateTransaction, type ColumnCipher } from '@/storage';

const SHARED_SCOPE = 'SHARED';

function personalScope(userId: string): string {
    calendarRegistryScopeSchema.parse({ kind: 'personal', userId });
    if(userId === SHARED_SCOPE) {
        throw new InvariantViolationError('CalendarRegistryBackend.personalScope', 'Personal user ID SHARED collides with the shared registry key');
    }
    return userId;
}

interface RegistrationRow {
    createdAt:      string
    updatedAt:      string
    serverPosition: number | null
    serverId:       string | null
    description:    string | null
    serverUrl:      string | null
    username:       string | null
    password:       string | null
    calendarPath:   string | null
    label:          string | null
}

type JoinedServer = Pick<RegistrationRow, 'serverId' | 'description' | 'serverUrl' | 'username' | 'password'> & {
    calendars: Pick<RegistrationRow, 'calendarPath' | 'label'>[]
};

/**
 * Stores CalDAV credentials and ordered calendar registrations in SQLite. Passwords are encrypted
 * on write and decrypted on read (#218); every other column is plain text. A stored password that
 * does not decrypt makes the read or the edit throw ColumnDecryptionError, and an edit then changes
 * nothing. A user name or password that an older build stored inside a URL is left out of every
 * read (#262), so the next edit of the registration removes it. `openCalendarRegistry` builds the application's registry, after it checked the key.
 */
export class CalendarRegistryBackend {
    constructor(
        private readonly db:     Database,
        private readonly cipher: ColumnCipher,
        private readonly now:    () => Date = () => new Date()
    ) {}

    async getAllCalendars(userId: string): Promise<CalendarServerEntry[]> {
        const user = this.#getRecord(personalScope(userId));
        const shared = this.#getRecord(SHARED_SCOPE);
        return [...(user?.servers ?? []), ...(shared?.servers ?? [])];
    }

    async getUserRecord(userId: string): Promise<CalendarRegistryRecord | null> {
        return this.#getRecord(personalScope(userId));
    }

    async getSharedRecord(): Promise<CalendarRegistryRecord | null> {
        return this.#getRecord(SHARED_SCOPE);
    }

    async addServer(userId: string, server: CalendarServerEntry): Promise<void> {
        this.#addServer(personalScope(userId), server);
    }

    async addSharedServer(server: CalendarServerEntry): Promise<void> {
        this.#addServer(SHARED_SCOPE, server);
    }

    async removeServer(userId: string, serverId: string): Promise<boolean> {
        return this.#removeServer(personalScope(userId), serverId);
    }

    async removeSharedServer(serverId: string): Promise<boolean> {
        return this.#removeServer(SHARED_SCOPE, serverId);
    }

    async removeCalendar(userId: string, serverId: string, calendarPath: string): Promise<boolean> {
        return this.#removeCalendar(personalScope(userId), serverId, calendarPath);
    }

    async removeSharedCalendar(serverId: string, calendarPath: string): Promise<boolean> {
        return this.#removeCalendar(SHARED_SCOPE, serverId, calendarPath);
    }

    /** Every stored server once: the personal ones in ascending user-id order, then the shared ones. */
    async listAllServers(): Promise<CalendarServerEntry[]> {
        const scopes = this.db.query<{ scope: string }, []>(`
            SELECT scope FROM calendar_registrations ORDER BY scope = 'SHARED', scope
        `).all();
        return scopes.flatMap(({ scope }) => this.#getRecord(scope)?.servers ?? []);
    }

    #getRecord(scope: string, rejectInvalid = false): CalendarRegistryRecord | null {
        // One statement keeps the registration and both child lists on the same read snapshot.
        const rows = this.db.query<RegistrationRow, { scope: string }>(`
            SELECT r.created_at AS createdAt, r.updated_at AS updatedAt,
                   s.position AS serverPosition, s.server_id AS serverId, s.description,
                   s.server_url AS serverUrl, s.username, s.password,
                   e.calendar_path AS calendarPath, e.label
            FROM calendar_registrations r
            LEFT JOIN calendar_servers s ON s.scope = r.scope
            LEFT JOIN calendar_entries e ON e.scope = s.scope AND e.server_position = s.position
            WHERE r.scope = $scope
            ORDER BY s.position, e.position
        `).all({ scope });
        const registration = rows[0];
        if(registration === undefined) {
            return null;
        }

        const servers = new Map<number, JoinedServer>();
        for(const row of rows) {
            if(row.serverPosition === null) {
                continue;
            }
            let server = servers.get(row.serverPosition);
            if(!server) {
                server = {
                    serverId:    row.serverId,
                    description: row.description,
                    // A joined server row has every one of its columns: they are all NOT NULL.
                    serverUrl:   withoutUrlCredentials(row.serverUrl!),
                    username:    row.username,
                    password:    this.cipher.decrypt(row.password!, passwordCell(scope, row.serverId!)),
                    calendars:   [],
                };
                servers.set(row.serverPosition, server);
            }
            if(row.calendarPath !== null) {
                server.calendars.push({ calendarPath: withoutUrlCredentials(row.calendarPath), label: row.label });
            }
        }

        const parsed = calendarRegistryRecordSchema.safeParse({
            scope:     scope === SHARED_SCOPE ? { kind: 'shared' } : { kind: 'personal', userId: scope },
            servers:   [...servers.values()],
            createdAt: registration.createdAt,
            updatedAt: registration.updatedAt,
        });
        if(!parsed.success) {
            logger.warn({ scope, issues: parsed.error.issues }, 'CalendarRegistryBackend.getRecord: stored row failed validation');
            if(rejectInvalid) {
                throw new ValidationError(parsed.error.issues);
            }
            return null;
        }
        return parsed.data;
    }

    #addServer(scope: string, server: CalendarServerEntry): void {
        const parsed = calendarServerEntrySchema.safeParse(server);
        if(!parsed.success) {
            throw new ValidationError(parsed.error.issues);
        }
        immediateTransaction(this.db, () => {
            // An unreadable registration is not empty: replacing it could discard healthy siblings.
            const existing = this.#getRecord(scope, true);
            this.#replaceServers(scope, [...(existing?.servers ?? []), parsed.data]);
        });
    }

    #removeServer(scope: string, serverId: string): boolean {
        return immediateTransaction(this.db, () => {
            const existing = this.#getRecord(scope);
            if(!existing) {
                return false;
            }
            const servers = existing.servers.filter(server => server.serverId !== serverId);
            if(servers.length === existing.servers.length) {
                return false;
            }
            this.#replaceServers(scope, servers);
            return true;
        });
    }

    #removeCalendar(scope: string, serverId: string, calendarPath: string): boolean {
        return immediateTransaction(this.db, () => {
            const existing = this.#getRecord(scope);
            if(!existing) {
                return false;
            }
            // Keep legacy matching: edit the first server with this ID, but when its
            // last calendar is removed, drop every server with the same ID.
            const server = existing.servers.find(entry => entry.serverId === serverId);
            if(!server) {
                return false;
            }
            const calendars = server.calendars.filter(calendar => calendar.calendarPath !== calendarPath);
            if(calendars.length === server.calendars.length) {
                return false;
            }
            const servers = calendars.length === 0
                ? existing.servers.filter(entry => entry.serverId !== serverId)
                : existing.servers.map(entry => (entry === server ? { ...server, calendars } : entry));
            this.#replaceServers(scope, servers);
            return true;
        });
    }

    #replaceServers(scope: string, servers: CalendarServerEntry[]): void {
        const now = this.now().toISOString();
        this.db.query(`
            INSERT INTO calendar_registrations (scope, created_at, updated_at)
            VALUES ($scope, $now, $now)
            ON CONFLICT (scope) DO UPDATE SET updated_at = excluded.updated_at
        `).run({ scope, now });
        // Entries cascade from their server, so this also removes the scope's old calendar rows.
        this.db.query('DELETE FROM calendar_servers WHERE scope = $scope').run({ scope });
        const insertServer = this.db.query(`
            INSERT INTO calendar_servers (scope, position, server_id, description, server_url, username, password)
            VALUES ($scope, $position, $serverId, $description, $serverUrl, $username, $password)
        `);
        const insertCalendar = this.db.query(`
            INSERT INTO calendar_entries (scope, server_position, position, calendar_path, label)
            VALUES ($scope, $serverPosition, $position, $calendarPath, $label)
        `);
        for(const [serverPosition, server] of servers.entries()) {
            const { serverId, description, serverUrl, username } = server;
            const password = this.cipher.encrypt(server.password, passwordCell(scope, serverId));
            insertServer.run({ scope, position: serverPosition, serverId, description, serverUrl, username, password });
            for(const [position, { calendarPath, label }] of server.calendars.entries()) {
                insertCalendar.run({ scope, serverPosition, position, calendarPath, label });
            }
        }
    }
}
