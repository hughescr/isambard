import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { mockLogger } from '../../setup';
import { ContactNotFoundError, InvariantViolationError } from '@/errors';
import { ContactBackend } from '@/storage/contacts/backend';
import { type Contact, type PersonId, createPersonId } from '@/storage/contacts/types';
import { PersonAllowlist } from '@/storage/person-allowlist';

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
        mockLogger.error.mockClear();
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

    /** Stores each contact and puts it on the allowlist. */
    async function allow(...members: Contact[]): Promise<void> {
        for(const member of members) {
            // eslint-disable-next-line no-await-in-loop -- one write after another, on one connection
            await contacts.putContact(member);
            addRow(member.personId);
        }
    }

    function rows(): unknown[] {
        return db.query<unknown, []>('SELECT * FROM allowlist ORDER BY person_id').all();
    }

    describe('load()', () => {
        test('returns every allowlisted contact by person id, and no other contact', async () => {
            await allow(CHARLIE, ALICE);
            await contacts.putContact(BOB);
            expect(allowlist.load()).toEqual([ALICE, CHARLIE]);
        });

        test('returns nothing for an empty allowlist', async () => {
            await contacts.putContact(ALICE);
            expect(allowlist.load()).toEqual([]);
        });

        test('throws a ZodError for a damaged allowlisted contact, but not for another damaged contact', async () => {
            await allow(ALICE);
            await contacts.putContact(BOB);
            db.run("UPDATE contacts SET created_at = 'not a date' WHERE person_id = 'bob-jones'");
            expect(allowlist.load()).toEqual([ALICE]);

            addRow(BOB_ID);
            expect(() => allowlist.load()).toThrow(ZodError);
        });
    });

    describe('isAllowed() / isPersonAllowed()', () => {
        test('allows nobody while the allowlist is empty', async () => {
            await contacts.putContact(ALICE);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
        });

        test('allows every identifier of each member, but not of a contact that is no member', async () => {
            await allow(ALICE, CHARLIE);
            await contacts.putContact(BOB);

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            expect(allowlist.isPersonAllowed(CHARLIE_ID)).toBe(true);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(true);
            expect(allowlist.isAllowed('email', 'charlie@example.com')).toBe(true);
            expect(allowlist.isAllowed('email', 'bob@example.com')).toBe(false);
            expect(allowlist.isAllowed('email', 'unknown@example.com')).toBe(false);
        });

        test('matches the platform as well as the value', async () => {
            await allow(ALICE);
            expect(allowlist.isAllowed('bsky', 'alice@example.com')).toBe(false);
        });

        test('normalizes case and whitespace without collapsing distinct German sharp-s spellings', async () => {
            await allow(makeContact(ALICE_ID, [{ platform: 'email', value: ' Straße@Example.com ' }]));
            expect(allowlist.isAllowed('email', 'straße@example.com')).toBe(true);
            expect(allowlist.isAllowed('email', '  STRAßE@EXAMPLE.COM')).toBe(true);
            expect(allowlist.isAllowed('email', 'STRASSE@example.com')).toBe(false);
        });

        test('allows several values only when each belongs to a member, whoever that is', async () => {
            await allow(ALICE, BOB);
            await contacts.putContact(CHARLIE);
            expect(allowlist.isAllowed('email', 'alice@example.com', 'bob@example.com')).toBe(true);
            expect(allowlist.isAllowed('email', 'alice@example.com', 'charlie@example.com')).toBe(false);
            expect(allowlist.isAllowed('email', 'charlie@example.com', 'alice@example.com')).toBe(false);
        });

        test('allows nothing when it is asked about no value', async () => {
            await allow(ALICE);
            expect(allowlist.isAllowed('email')).toBe(false);
        });

        test('allows a Discord snowflake from _internal.discordUserId next to the username', async () => {
            await allow(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: ' 481231231231231234 ' }));
            expect(allowlist.isAllowed('discord', '481231231231231234')).toBe(true);
            expect(allowlist.isAllowed('discord', 'alice#1')).toBe(true);
            expect(allowlist.isAllowed('bsky', '481231231231231234')).toBe(false);
        });

        test('allows an internal-only Discord snowflake that resolveIdentifier does not resolve', async () => {
            await allow(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: '4812' }));
            expect(allowlist.isAllowed('discord', '4812')).toBe(true);
            expect(await contacts.resolveIdentifier('discord', '4812')).toEqual([]);
            expect(await contacts.resolveIdentifier('discord', 'alice#1')).toHaveLength(1);
        });

        test('allows no Discord snowflake when _internal.discordUserId is absent or empty', async () => {
            await allow(
                makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { bskyDid: 'did:plc:x' }),
                makeContact(BOB_ID, [{ platform: 'discord', value: 'bob#2' }], { discordUserId: '' })
            );
            expect(allowlist.isAllowed('discord', 'did:plc:x')).toBe(false);
            expect(allowlist.isAllowed('discord', '')).toBe(false);
        });

        test.each([
            [ALICE_ID, BOB_ID],
            [BOB_ID, ALICE_ID],
        ])('an identifier shared by two members stays allowed until the last of them is removed (%s first)', async (first, last) => {
            await allow(makeContact(ALICE_ID, [{ platform: 'name', value: 'sam' }]), makeContact(BOB_ID, [{ platform: 'name', value: 'Sam' }]));

            await allowlist.removePerson(first);
            expect(allowlist.isAllowed('name', 'sam')).toBe(true);
            await allowlist.removePerson(last);
            expect(allowlist.isAllowed('name', 'sam')).toBe(false);
        });

        test('an identifier shared with a contact that is no member is allowed through the member', async () => {
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'name', value: 'sam' }]));
            await allow(makeContact(BOB_ID, [{ platform: 'name', value: 'sam' }]));
            expect(allowlist.isAllowed('name', 'sam')).toBe(true);
        });

        test('allows nobody, and says so in the log, when any member contact is damaged', async () => {
            await allow(ALICE, BOB);
            db.run("UPDATE contacts SET created_at = 'not a date' WHERE person_id = 'bob-jones'");

            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(mockLogger.error.mock.calls).toEqual([[{ err: expect.any(ZodError), platform: 'email', msg: 'PersonAllowlist cannot be read; nobody counts as allowed' }]]);
        });

        test('isPersonAllowed still knows a member whose contact is damaged, so that they can be removed', async () => {
            await allow(ALICE);
            db.run("UPDATE contacts SET created_at = 'not a date'");
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(true);
            await allowlist.removePerson(ALICE_ID);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
        });

        test('isPersonAllowed throws when the database cannot be read, rather than say that a member is none', async () => {
            await allow(ALICE);
            spyOn(db, 'query').mockImplementation(() => {
                throw new Error('disk I/O error');
            });
            expect(() => allowlist.isPersonAllowed(ALICE_ID)).toThrow('disk I/O error');
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
        });
    });

    describe('after a change by another writer', () => {
        test('an added or removed identifier counts at once', async () => {
            await allow(ALICE);
            await contacts.addIdentifier(ALICE_ID, { platform: 'name', value: 'Ally' });
            await contacts.removeIdentifier(ALICE_ID, 'bsky', '@alice.bsky.social');

            expect(allowlist.isAllowed('name', 'ally')).toBe(true);
            expect(allowlist.isAllowed('bsky', '@alice.bsky.social')).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(true);
        });

        test('an added Discord user id counts at once', async () => {
            await allow(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }]));
            expect(allowlist.isAllowed('discord', '777')).toBe(false);
            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'discord', value: 'alice#1' }], { discordUserId: '777' }));
            expect(allowlist.isAllowed('discord', '777')).toBe(true);
        });

        test('a deleted membership row counts at once, for that person only', async () => {
            await allow(ALICE, BOB);
            db.run("DELETE FROM allowlist WHERE person_id = 'alice-smith'");

            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);
            expect(allowlist.isPersonAllowed(BOB_ID)).toBe(true);
            expect(allowlist.isAllowed('email', 'bob@example.com')).toBe(true);
        });

        test('a deleted contact is no member, nor is one recreated under the same id', async () => {
            await allow(ALICE);
            await contacts.deleteContact(ALICE_ID);
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'alice@example.com')).toBe(false);

            await contacts.putContact(makeContact(ALICE_ID, [{ platform: 'email', value: 'impostor@example.com' }]));
            expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
            expect(allowlist.isAllowed('email', 'impostor@example.com')).toBe(false);
            expect(rows()).toEqual([]);
        });
    });

    describe('addPerson()', () => {
        test('writes the membership row with every column, and the person is allowed', async () => {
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

        test('is refused inside an open transaction, writing and logging nothing', async () => {
            await contacts.putContact(ALICE);
            mockLogger.info.mockClear();
            db.run('BEGIN');

            await expect(allowlist.addPerson(ALICE_ID, { addedBy: 'x' })).rejects.toBeInstanceOf(InvariantViolationError);

            expect(db.inTransaction).toBe(true);
            db.run('ROLLBACK');
            expect(rows()).toEqual([]);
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
    });

    describe('removePerson()', () => {
        test('deletes the row of only that person, who is then not allowed', async () => {
            await allow(ALICE, BOB);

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

        test('is refused inside an open transaction, deleting and logging nothing', async () => {
            await allow(ALICE);
            mockLogger.info.mockClear();
            db.run('BEGIN');

            await expect(allowlist.removePerson(ALICE_ID)).rejects.toBeInstanceOf(InvariantViolationError);

            expect(db.inTransaction).toBe(true);
            db.run('ROLLBACK');
            expect(rows()).toHaveLength(1);
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        test('logs the removal and does not fail for a person that is not a member', async () => {
            await allow(BOB);
            await allowlist.removePerson(ALICE_ID);
            expect(mockLogger.info).toHaveBeenCalledWith({ personId: ALICE_ID, msg: 'PersonAllowlist: person removed' });
            expect(rows()).toHaveLength(1);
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
