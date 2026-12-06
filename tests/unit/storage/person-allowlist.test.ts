import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { mockLogger } from '../../setup';
import { ContactNotFoundError, InvariantViolationError } from '@/errors';
import { ContactBackend } from '@/storage/contacts/backend';
import { type Contact, type PersonId, contactIdentifierKey, createPersonId } from '@/storage/contacts/types';
import { PersonAllowlist } from '@/storage/person-allowlist';

/** The private cache of the allowlist, for assertions about what it retains. */
interface AllowlistInternals {
    personIds:  Set<string>
    reverseMap: Map<string, Set<string>>
}

function internals(allowlist: PersonAllowlist): AllowlistInternals {
    // Test-only peek at private fields: TypeScript hides them, so the cast goes through unknown.
    return allowlist as unknown as AllowlistInternals;
}

const ALICE_ID   = createPersonId('alice-smith');
const BOB_ID     = createPersonId('bob-jones');
const CHARLIE_ID = createPersonId('charlie-brown');

function makeContact(personId: PersonId, identifiers: Contact['identifiers'], internal?: Contact['_internal']): Contact {
    return {
        personId,
        displayName: personId,
        identifiers,
        ...(internal === undefined ? {} : { _internal: internal }),
        createdAt:   '2025-01-01T00:00:00.000Z',
        updatedAt:   '2025-01-01T00:00:00.000Z',
    };
}

const ALICE = makeContact(ALICE_ID, [
    { platform: 'email', value: 'alice@example.com' },
    { platform: 'bsky', value: '@alice.bsky.social' },
]);
const BOB     = makeContact(BOB_ID, [{ platform: 'email', value: 'bob@example.com' }]);
const CHARLIE = makeContact(CHARLIE_ID, [{ platform: 'email', value: 'charlie@example.com' }]);

describe('PersonAllowlist', () => {
    let db: Database;
    let contacts: ContactBackend;
    let allowlist: PersonAllowlist;

    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
        db = createTestDatabase();
        contacts = new ContactBackend(db);
        allowlist = new PersonAllowlist(db);
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        db.close();
    });

    function addRow(personId: PersonId, addedBy = 'tester', notes: string | null = null): void {
        db.query('INSERT INTO allowlist (person_id, added_at, added_by, notes) VALUES ($personId, $addedAt, $addedBy, $notes)')
            .run({ personId, addedAt: '2026-01-01T00:00:00.000Z', addedBy, notes });
    }

    function rows(): unknown[] {
        return db.query<unknown, []>('SELECT * FROM allowlist ORDER BY person_id').all();
    }

    describe('load()', () => {
        test('is empty before load and for an empty allowlist', async () => {
            await contacts.putContact(ALICE);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            await allowlist.load();
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
        });

        test('loads members and indexes every identifier of each, but not non-members', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            await contacts.putContact(CHARLIE);
            addRow(ALICE_ID);
            addRow(CHARLIE_ID);
            await allowlist.load();

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isPersonAllowed(CHARLIE_ID)).toBe(true);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(true);
            expect(allowlist.isAllowed('email', 'charlie@example.com')).toBe(true);
            expect(allowlist.isAllowed('email', 'bob@example.com')).toBe(false);
            expect(allowlist.isAllowed('email', 'unknown@example.com')).toBe(false);
        });

        test('logs the number of members loaded', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();
            expect(mockLogger.info).toHaveBeenCalledWith({ count: 2, msg: 'PersonAllowlist loaded' });
        });

        test('matches the platform as well as the value', async () => {
            await contacts.putContact(ALICE);
            addRow(ALICE_ID);
            await allowlist.load();
            expect(allowlist.isAllowed('bsky', 'alice@example.com')).toBe(false);
        });

        test('normalizes case and whitespace without collapsing distinct German sharp-s spellings', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'email', value: ' Straße@Example.com ' }]));
            addRow(ALICE_ID);
            await allowlist.load();
            expect(allowlist.isAllowed('email', 'straße@example.com')).toBe(true);
            expect(allowlist.isAllowed('email', '  STRAßE@EXAMPLE.COM')).toBe(true);
            expect(allowlist.isAllowed('email', 'STRASSE@example.com')).toBe(false);
        });

        test('indexes a Discord snowflake from _internal.discordUserId next to the username', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: ' 481231231231231234 ' }));
            addRow(ALICE_ID);
            await allowlist.load();
            expect(allowlist.isAllowed('discord', '481231231231231234')).toBe(true);
            expect(allowlist.isAllowed('discord', 'alice#1')).toBe(true);
        });

        test('allows an internal-only Discord snowflake that resolveIdentifier does not resolve', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: '4812' }));
            addRow(ALICE_ID);
            await allowlist.load();
            expect(allowlist.isAllowed('discord', '4812')).toBe(true);
            expect(await contacts.resolveIdentifier('discord', '4812')).toEqual([]);
            expect(await contacts.resolveIdentifier('discord', 'alice#1')).toHaveLength(1);
        });

        test('does not index a Discord snowflake when _internal.discordUserId is absent or empty', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { bskyDid: 'did:plc:x' }));
            await contacts.putContact(makeContact(BOB_ID, [{ platform: 'discord', value: 'bob#2' }], { discordUserId: '' }));
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();
            expect(allowlist.isAllowed('discord', 'did:plc:x')).toBe(false);
            expect(allowlist.isAllowed('discord', '')).toBe(false);
        });

        test('keeps every owner of an identifier shared by two members', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'name', value: 'sam' }]));
            await contacts.putContact(makeContact(BOB_ID, [{ platform: 'name', value: 'Sam' }]));
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();
            expect(allowlist.isAllowed('name', 'sam')).toBe(true);
            expect([...internals(allowlist).reverseMap.get(contactIdentifierKey('name', 'sam')) ?? []].toSorted((a, b) => a.localeCompare(b))).toEqual([ALICE_ID, BOB_ID]);
        });

        test('an identifier shared by two members stays allowed until the last owner is removed, whichever is removed first', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'name', value: 'sam' }]));
            await contacts.putContact(makeContact(BOB_ID, [{ platform: 'name', value: 'Sam' }]));
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();

            await allowlist.removePerson(BOB_ID);
            expect(allowlist.isAllowed('name', 'sam')).toBe(true);
            expect([...internals(allowlist).reverseMap.get(contactIdentifierKey('name', 'sam')) ?? []]).toEqual([ALICE_ID]);
            await allowlist.removePerson(ALICE_ID);
            expect(allowlist.isAllowed('name', 'sam')).toBe(false);

            await allowlist.load();
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.addPerson(BOB_ID, { addedBy: 'x' });
            await allowlist.removePerson(ALICE_ID);
            expect(allowlist.isAllowed('name', 'sam')).toBe(true);
        });

        test('drops the entry of an identifier once no owner is left, and keeps the entries of other identifiers', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();
            expect(internals(allowlist).reverseMap.size).toBe(3);

            await allowlist.removePerson(ALICE_ID);

            expect([...internals(allowlist).reverseMap.keys()]).toEqual([contactIdentifierKey('email', 'bob@example.com')]);
        });

        test('refreshing one owner of a shared identifier that no longer holds it leaves the other owner allowed', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'name', value: 'sam' }, { platform: 'email', value: 'alice@example.com' }]));
            await contacts.putContact(makeContact(BOB_ID, [{ platform: 'name', value: 'sam' }]));
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();

            await contacts.removeIdentifier(ALICE_ID, 'name', 'sam');
            await allowlist.refreshPerson(ALICE_ID);
            expect(allowlist.isAllowed('name', 'sam')).toBe(true);
            expect([...internals(allowlist).reverseMap.get(contactIdentifierKey('name', 'sam')) ?? []]).toEqual([BOB_ID]);

            await allowlist.removePerson(BOB_ID);
            expect(allowlist.isAllowed('name', 'sam')).toBe(false);
        });

        test('an identifier is allowed only while one of its owners is a member', async () => {
            await contacts.putContact(ALICE);
            addRow(ALICE_ID);
            await allowlist.load();
            // Simulates a cache that disagrees with itself: the identifier still has an owner, but the owner is not a member.
            internals(allowlist).personIds.delete(ALICE_ID);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);

            internals(allowlist).personIds.add(ALICE_ID);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
        });

        test('an identifier whose owners include a non-member is allowed through the member', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'name', value: 'sam' }]));
            await contacts.putContact(makeContact(BOB_ID, [{ platform: 'name', value: 'sam' }]));
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();
            internals(allowlist).personIds.delete(ALICE_ID);
            expect(allowlist.isAllowed('name', 'sam')).toBe(true);
            internals(allowlist).personIds.delete(BOB_ID);
            expect(allowlist.isAllowed('name', 'sam')).toBe(false);
        });

        test('replaces the previous state: removed members and changed identifiers are gone after a reload', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();

            db.run("DELETE FROM allowlist WHERE person_id = 'bob-jones'");
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'email', value: 'alice2@example.com' }]));
            await allowlist.load();

            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'bob@example.com')).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isAllowed('email', 'alice2@example.com')).toBe(true);
        });

        test('after a contact is deleted, a reload drops its membership', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();

            await contacts.deleteContact(ALICE_ID);
            await allowlist.load();

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(true);
            const entries = await allowlist.list();
            expect(entries.map(entry => entry.personId)).toEqual([BOB_ID]);
        });

        test('leaves the previous state untouched when a member contact cannot be read', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            addRow(ALICE_ID);
            await allowlist.load();

            addRow(BOB_ID);
            db.run("UPDATE contacts SET created_at = 'not a date' WHERE person_id = 'bob-jones'");
            await expect(allowlist.load()).rejects.toBeInstanceOf(ZodError);

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
        });
    });

    describe('isAllowed() / isPersonAllowed()', () => {
        test('is case-insensitive on the value', async () => {
            await contacts.putContact(ALICE);
            addRow(ALICE_ID);
            await allowlist.load();
            expect(allowlist.isAllowed('email', 'ALICE@Example.COM')).toBe(true);
        });
    });

    describe('addPerson()', () => {
        test('writes the membership row with every column and updates the in-memory state', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-04-04T04:04:04.000Z'));
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'discord-command', notes: 'a note' });

            expect(rows()).toEqual([
                { person_id: 'alice-smith', added_at: '2026-04-04T04:04:04.000Z', added_by: 'discord-command', notes: 'a note' },
            ]);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(true);
        });

        test('logs the addition', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            expect(mockLogger.info).toHaveBeenCalledWith({ personId: ALICE_ID, msg: 'PersonAllowlist: person added' });
        });

        test('stores no notes as NULL and an empty-string note as an empty string', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.addPerson(BOB_ID, { addedBy: 'x', notes: '' });
            expect(db.query<{ person_id: string, notes: string | null }, []>('SELECT person_id, notes FROM allowlist ORDER BY person_id').all())
                .toEqual([{ person_id: 'alice-smith', notes: null }, { person_id: 'bob-jones', notes: '' }]);
        });

        test('indexes the Discord snowflake from _internal.discordUserId', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: '999' }));
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            expect(allowlist.isAllowed('discord', '999')).toBe(true);
        });

        test('fails for an unknown person with ContactNotFoundError, writing and changing nothing', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            mockLogger.info.mockClear();

            const error = await allowlist.addPerson(BOB_ID, { addedBy: 'x' }).catch((error_: unknown) => error_);

            expect(error).toBeInstanceOf(ContactNotFoundError);
            expect((error as ContactNotFoundError).context).toEqual({ personId: 'bob-jones' });
            expect(rows()).toHaveLength(1);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(false);
            expect(mockLogger.info).not.toHaveBeenCalled();
            expect(db.inTransaction).toBe(false);
        });

        test('is refused inside an open transaction, writing nothing and leaving the cache and log untouched', async () => {
            await contacts.putContact(ALICE);
            mockLogger.info.mockClear();
            db.run('BEGIN');

            await expect(allowlist.addPerson(ALICE_ID, { addedBy: 'x' })).rejects.toBeInstanceOf(InvariantViolationError);

            expect(db.inTransaction).toBe(true);
            db.run('ROLLBACK');
            expect(rows()).toEqual([]);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        test('adding a member again replaces its row and keeps one row', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-04-04T04:04:04.000Z'));
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'first', notes: 'old note' });
            jest.setSystemTime(new Date('2026-05-05T05:05:05.000Z'));
            await allowlist.addPerson(ALICE_ID, { addedBy: 'second' });

            expect(rows()).toEqual([
                { person_id: 'alice-smith', added_at: '2026-05-05T05:05:05.000Z', added_by: 'second', notes: null },
            ]);
        });

        test('keeps the membership row but allows nothing when the contact is malformed', async () => {
            await contacts.putContact(ALICE);
            db.run("UPDATE contacts SET created_at = 'not a date'");
            await expect(allowlist.addPerson(ALICE_ID, { addedBy: 'x' })).rejects.toBeInstanceOf(ZodError);
            expect(rows()).toHaveLength(1);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
        });

        test('adding a member again replaces the identifiers it had indexed', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await contacts.removeIdentifier(ALICE_ID, 'bsky', '@alice.bsky.social');
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
        });

        test('indexes an identifier shared with a member that was added first', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'name', value: 'sam' }]));
            await contacts.putContact(makeContact(BOB_ID, [{ platform: 'name', value: 'sam' }]));
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.addPerson(BOB_ID, { addedBy: 'x' });
            expect([...internals(allowlist).reverseMap.get(contactIdentifierKey('name', 'sam')) ?? []].toSorted((a, b) => a.localeCompare(b))).toEqual([ALICE_ID, BOB_ID]);
        });
    });

    describe('overlapping calls', () => {
        test('an add that overlaps a remove cannot leave the removed person allowed', async () => {
            await contacts.putContact(ALICE);
            const adding = allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.removePerson(ALICE_ID);
            await adding;

            expect(rows()).toEqual([]);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(false);
            expect(internals(allowlist).reverseMap.size).toBe(0);
        });

        test('a refresh that overlaps a remove cannot leave the removed person allowed', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            const refreshing = allowlist.refreshPerson(ALICE_ID);
            await allowlist.removePerson(ALICE_ID);
            await refreshing;

            expect(rows()).toEqual([]);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(internals(allowlist).reverseMap.size).toBe(0);
        });

        test('a remove followed by an overlapping re-add leaves the person allowed, with its row', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'first' });
            const removing = allowlist.removePerson(ALICE_ID);
            const adding = allowlist.addPerson(ALICE_ID, { addedBy: 'second' });
            await Promise.all([removing, adding]);

            expect(rows()).toHaveLength(1);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(true);
        });

        test('an add followed at once by a remove leaves the person denied, with no row', async () => {
            await contacts.putContact(ALICE);
            const adding = allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            const removing = allowlist.removePerson(ALICE_ID);
            await Promise.all([adding, removing]);

            expect(rows()).toEqual([]);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
        });

        test('addPerson publishes the cache in the same turn as the write', async () => {
            await contacts.putContact(ALICE);
            const adding = allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            // Checked before the promise is awaited: a publication after an async gap would not be visible yet.
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
            await adding;
        });

        test('refreshPerson publishes the cache in the same turn as its read', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await contacts.addIdentifier(ALICE_ID, { platform: 'name', value: 'Ally' });
            const refreshing = allowlist.refreshPerson(ALICE_ID);
            expect(allowlist.isAllowed('name', 'ally')).toBe(true);
            await refreshing;
        });
    });

    describe('removePerson()', () => {
        test('deletes the row and purges only that person from the in-memory state', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            addRow(ALICE_ID);
            addRow(BOB_ID);
            await allowlist.load();

            await allowlist.removePerson(ALICE_ID);

            expect(rows()).toEqual([
                { person_id: 'bob-jones', added_at: '2026-01-01T00:00:00.000Z', added_by: 'tester', notes: null },
            ]);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(false);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'bob@example.com')).toBe(true);
        });

        test('purges the Discord snowflake entry too', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: '999' }));
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.removePerson(ALICE_ID);
            expect(allowlist.isAllowed('discord', '999')).toBe(false);
        });

        test('is refused inside an open transaction, deleting nothing and leaving the cache and log untouched', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            mockLogger.info.mockClear();
            db.run('BEGIN');

            await expect(allowlist.removePerson(ALICE_ID)).rejects.toBeInstanceOf(InvariantViolationError);

            expect(db.inTransaction).toBe(true);
            db.run('ROLLBACK');
            expect(rows()).toHaveLength(1);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        test('logs the removal and does not fail for a person that is not a member', async () => {
            await contacts.putContact(BOB);
            addRow(BOB_ID);
            await allowlist.removePerson(ALICE_ID);
            expect(mockLogger.info).toHaveBeenCalledWith({ personId: ALICE_ID, msg: 'PersonAllowlist: person removed' });
            expect(rows()).toHaveLength(1);
        });

        test('does not retain removed identifiers when the person is added again', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.removePerson(ALICE_ID);
            await contacts.removeIdentifier(ALICE_ID, 'bsky', '@alice.bsky.social');
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
        });
    });

    describe('refreshPerson()', () => {
        test('rebuilds the reverse map of a member after its identifiers changed', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await contacts.addIdentifier(ALICE_ID, { platform: 'name', value: 'Ally' });
            await contacts.removeIdentifier(ALICE_ID, 'bsky', '@alice.bsky.social');

            await allowlist.refreshPerson(ALICE_ID);

            expect(allowlist.isAllowed('name', 'ally')).toBe(true);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
        });

        test('leaves other members alone', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.addPerson(BOB_ID, { addedBy: 'x' });
            await allowlist.refreshPerson(ALICE_ID);
            expect(allowlist.isAllowed('email', 'bob@example.com')).toBe(true);
        });

        test('picks up a newly added _internal.discordUserId', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }]));
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            expect(allowlist.isAllowed('discord', '777')).toBe(false);

            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: '777' }));
            await allowlist.refreshPerson(ALICE_ID);

            expect(allowlist.isAllowed('discord', '777')).toBe(true);
        });

        test('indexes nothing for a person that is not a member', async () => {
            await contacts.putContact(ALICE);
            await allowlist.refreshPerson(ALICE_ID);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(internals(allowlist).reverseMap.size).toBe(0);
        });

        test('evicts a person whose membership row is gone: out of the id set, with every entry purged', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            db.run("DELETE FROM allowlist WHERE person_id = 'alice-smith'");

            await allowlist.refreshPerson(ALICE_ID);

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(internals(allowlist).personIds.size).toBe(0);
            expect(internals(allowlist).reverseMap.size).toBe(0);
        });

        test('evicts only the refreshed person from the id set, leaving every other member allowed', async () => {
            await contacts.putContact(ALICE);
            await contacts.putContact(BOB);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await allowlist.addPerson(BOB_ID, { addedBy: 'x' });
            db.run("DELETE FROM allowlist WHERE person_id = 'alice-smith'");

            await allowlist.refreshPerson(ALICE_ID);

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'bob@example.com')).toBe(true);
            expect([...internals(allowlist).personIds]).toEqual([BOB_ID]);
        });

        test('evicts a member whose contact no longer exists', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await contacts.deleteContact(ALICE_ID);

            await allowlist.refreshPerson(ALICE_ID);

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
        });

        test('does not authorize a contact recreated under the same id without a membership row', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            await contacts.deleteContact(ALICE_ID);
            // The cache is stale until the caller cleans up, as it always was.
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'email', value: 'impostor@example.com' }]));

            await allowlist.refreshPerson(ALICE_ID);

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isAllowed('email', 'impostor@example.com')).toBe(false);
            expect(rows()).toEqual([]);
        });

        test('indexes a stored member that the cache did not know', async () => {
            await contacts.putContact(ALICE);
            addRow(ALICE_ID);
            await allowlist.refreshPerson(ALICE_ID);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
        });

        test('purges the identifiers and rejects with a ZodError when the member contact is malformed', async () => {
            await contacts.putContact(ALICE);
            await allowlist.addPerson(ALICE_ID, { addedBy: 'x' });
            db.run("UPDATE contacts SET created_at = 'not a date'");

            await expect(allowlist.refreshPerson(ALICE_ID)).rejects.toBeInstanceOf(ZodError);

            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(false);
        });
    });

    describe('list()', () => {
        test('returns no entries for an empty allowlist', async () => {
            expect(await allowlist.list()).toEqual([]);
        });

        test('returns every entry ordered by person id, with notes only where stored', async () => {
            await contacts.putContact(BOB);
            await contacts.putContact(ALICE);
            await contacts.putContact(CHARLIE);
            addRow(CHARLIE_ID, 'migration', 'c note');
            addRow(BOB_ID, 'outbound-approval', '');
            addRow(ALICE_ID);

            const entries = await allowlist.list();

            expect(entries).toEqual([
                { personId: ALICE_ID, addedAt: '2026-01-01T00:00:00.000Z', addedBy: 'tester' },
                { personId: BOB_ID, addedAt: '2026-01-01T00:00:00.000Z', addedBy: 'outbound-approval', notes: '' },
                { personId: CHARLIE_ID, addedAt: '2026-01-01T00:00:00.000Z', addedBy: 'migration', notes: 'c note' },
            ]);
            expect('notes' in (entries[0] ?? {})).toBe(false);
        });
    });
});
