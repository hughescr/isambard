import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { buildDatabase } from '../../../../tools/migrate/builder/build';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { calendar, channel, ID_A, ID_B, LATER, live, NOW, rows, server, SNOWFLAKE, SNOWFLAKE_B } from './build-fixtures';

describe('calendar registry build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    it('takes the scope from the key and keeps servers and calendars in stored order with dense positions, duplicate server ids included', () => {
        const result = buildDatabase(db, live([
            calendar('user-1', [
                server(ID_B, [{ calendarPath: '/cal/home/', label: 'Home' }, { calendarPath: '/cal/work/', label: 'Work' }], 'Personal'),
                server(ID_A, [{ calendarPath: '/cal/a/', label: 'A' }], 'Second'),
                server(ID_B, [{ calendarPath: '/cal/b/', label: 'B' }], 'Duplicate'),
            ]),
            calendar('SHARED', [server(ID_A, [{ calendarPath: '/cal/holidays/', label: 'Holidays' }])]),
            calendar('user-2', []),
        ]));
        expect(rows(db, 'calendar_registrations')).toEqual([
            { scope: 'SHARED', created_at: NOW, updated_at: LATER },
            { scope: 'user-1', created_at: NOW, updated_at: LATER },
            { scope: 'user-2', created_at: NOW, updated_at: LATER },
        ]);
        const credentials = { server_url: 'https://caldav.example.com/', username: 'ada', password: 'app-password' };
        expect(rows(db, 'calendar_servers')).toEqual([
            { scope: 'SHARED', position: 0, server_id: ID_A, description: 'iCloud', ...credentials },
            { scope: 'user-1', position: 0, server_id: ID_B, description: 'Personal', ...credentials },
            { scope: 'user-1', position: 1, server_id: ID_A, description: 'Second', ...credentials },
            { scope: 'user-1', position: 2, server_id: ID_B, description: 'Duplicate', ...credentials },
        ]);
        expect(rows(db, 'calendar_entries')).toEqual([
            { scope: 'SHARED', server_position: 0, position: 0, calendar_path: '/cal/holidays/', label: 'Holidays' },
            { scope: 'user-1', server_position: 0, position: 0, calendar_path: '/cal/home/', label: 'Home' },
            { scope: 'user-1', server_position: 0, position: 1, calendar_path: '/cal/work/', label: 'Work' },
            { scope: 'user-1', server_position: 1, position: 0, calendar_path: '/cal/a/', label: 'A' },
            { scope: 'user-1', server_position: 2, position: 0, calendar_path: '/cal/b/', label: 'B' },
        ]);
        expect([result.rows.calendar_registrations, result.rows.calendar_servers, result.rows.calendar_entries]).toEqual([3, 4, 5]);
    });
});

describe('Discord channel build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    it('writes scope, the mute flag as 0 or 1 and the role or NULL', () => {
        const result = buildDatabase(db, live([
            channel(SNOWFLAKE, { scope: SNOWFLAKE_B, isMuted: true, wellKnown: 'perch-time' }),
            channel(SNOWFLAKE_B),
        ]));
        expect(rows(db, 'discord_channels')).toEqual([
            { channel_id: SNOWFLAKE, scope: SNOWFLAKE_B, is_muted: 1, well_known: 'perch-time', created_at: NOW, updated_at: LATER },
            { channel_id: SNOWFLAKE_B, scope: 'DM', is_muted: 0, well_known: null, created_at: NOW, updated_at: LATER },
        ]);
        expect(result.rows.discord_channels).toBe(2);
    });

    it('stops on two channels with one role, naming the second, and keeps nothing', () => {
        expect(() => buildDatabase(db, live([channel(SNOWFLAKE, { wellKnown: 'general' }), channel(SNOWFLAKE_B, { wellKnown: 'general' })])))
            .toThrow(`Cannot build discordChannel {"PK":"CHANNEL#${SNOWFLAKE_B}","SK":"METADATA"}: insert into discord_channels failed: SQLiteError: UNIQUE constraint failed: discord_channels.well_known`);
        expect(rows(db, 'discord_channels')).toEqual([]);
    });
});
