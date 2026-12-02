import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { buildDatabase } from '../../../../tools/migrate/builder/build';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { allowlisted, contact, LATER, live, NOW, rows } from './build-fixtures';

describe('contacts and allowlist build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    it('writes every contact column, keeps the identifier order as positions and normalizes each value', () => {
        const result = buildDatabase(db, live([contact('ada-lovelace', {
            displayName: 'Ada Lovelace',
            notes:       'met at the salon',
            _internal:   { discordUserId: '42', bskyDid: 'did:plc:ada' },
            identifiers: [
                { platform: 'name', value: '  Ada LOVELACE ' },
                { platform: 'email', value: 'Ada@Example.COM' },
                { platform: 'name', value: 'ada' },
            ],
        })]));
        expect(rows(db, 'contacts')).toEqual([{
            person_id:    'ada-lovelace',
            display_name: 'Ada Lovelace',
            notes:        'met at the salon',
            internal:     '{"discordUserId":"42","bskyDid":"did:plc:ada"}',
            created_at:   NOW,
            updated_at:   LATER,
        }]);
        expect(rows(db, 'contact_identifiers')).toEqual([
            { person_id: 'ada-lovelace', position: 0, platform: 'name', value: '  Ada LOVELACE ', normalized_value: 'ada lovelace' },
            { person_id: 'ada-lovelace', position: 1, platform: 'email', value: 'Ada@Example.COM', normalized_value: 'ada@example.com' },
            { person_id: 'ada-lovelace', position: 2, platform: 'name', value: 'ada', normalized_value: 'ada' },
        ]);
        expect([result.rows.contacts, result.rows.contact_identifiers]).toEqual([1, 3]);
    });

    it('keeps an absent _internal apart from an empty one, and absent notes as NULL', () => {
        buildDatabase(db, live([contact('absent'), contact('empty', { _internal: {} })]));
        expect(db.query('SELECT person_id, notes, internal FROM contacts ORDER BY person_id').all()).toEqual([
            { person_id: 'absent', notes: null, internal: null },
            { person_id: 'empty', notes: null, internal: '{}' },
        ]);
    });

    it('writes allowlist rows after every contact, whatever the input order', () => {
        const result = buildDatabase(db, live([
            allowlisted('sam', { notes: 'trusted' }),
            allowlisted('bob'),
            contact('bob'),
            contact('sam'),
        ]));
        expect(rows(db, 'allowlist')).toEqual([
            { person_id: 'bob', added_at: NOW, added_by: 'operator', notes: null },
            { person_id: 'sam', added_at: NOW, added_by: 'operator', notes: 'trusted' },
        ]);
        expect(result.rows.allowlist).toBe(2);
    });

    it('stops on an allowlist row without a contact, naming it, and keeps nothing', () => {
        expect(() => buildDatabase(db, live([contact('bob'), allowlisted('sam')])))
            .toThrow('Cannot build allowlistPerson {"PK":"PERSON#ALLOWLIST","SK":"PERSON#sam"}: insert into allowlist failed: SQLiteError: FOREIGN KEY constraint failed');
        expect(rows(db, 'contacts')).toEqual([]);
        expect(rows(db, 'contact_identifiers')).toEqual([]);
    });
});
