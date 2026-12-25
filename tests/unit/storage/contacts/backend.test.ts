import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { ContactLastIdentifierError, ContactNoIdentifiersError, ContactNotFoundError, InvariantViolationError } from '@/errors';
import { ContactBackend } from '@/storage/contacts/backend';
import { type Contact, type PersonId, createPersonId } from '@/storage/contacts/types';
import { contactFingerprint } from '@/storage/contacts/utils';
import { immediateTransaction } from '@/storage/sqlite/transaction';

const ALICE_ID = createPersonId('alice-smith');
const BOB_ID   = createPersonId('bob-jones');

const ALICE: Contact = {
    personId:    ALICE_ID,
    displayName: 'Alice Smith',
    identifiers: [
        { platform: 'email', value: 'alice@example.com' },
        { platform: 'discord', value: 'alice#1234' },
        { platform: 'name', value: 'Alice' },
    ],
    notes:     'first notes',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-15T00:00:00.000Z',
};

const BOB: Contact = {
    personId:    BOB_ID,
    displayName: 'Bob Jones',
    identifiers: [{ platform: 'email', value: 'bob@example.com' }],
    createdAt:   '2026-01-02T00:00:00.000Z',
    updatedAt:   '2026-01-16T00:00:00.000Z',
};

function contact(personId: string, displayName: string, identifiers: Contact['identifiers']): Contact {
    return {
        personId:  createPersonId(personId),
        displayName,
        identifiers,
        createdAt: '2026-02-01T00:00:00.000Z',
        updatedAt: '2026-02-01T00:00:00.000Z',
    };
}

describe('ContactBackend', () => {
    let db: Database;
    let backend: ContactBackend;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ContactBackend(db);
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        db.close();
    });

    function count(table: string): number {
        return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? -1;
    }

    /** Runs findOrCreate as its callers do, in a transaction. */
    async function findOrCreate(...args: Parameters<ContactBackend['findOrCreate']>): Promise<PersonId> {
        return immediateTransaction(db, () => backend.findOrCreate(...args)).personId;
    }

    describe('putContact / getContact', () => {
        test('round-trips every field and keeps the identifier order', async () => {
            await backend.putContact(ALICE);
            expect(await backend.getContact(ALICE_ID)).toEqual(ALICE);
        });

        test('stores the normalized value and the position of each identifier', async () => {
            await backend.putContact({ ...ALICE, identifiers: [
                { platform: 'email', value: '  Alice@Example.COM ' },
                { platform: 'name', value: 'Alice' },
            ] });
            const rows = db.query<Record<string, unknown>, []>(
                'SELECT person_id, position, platform, value, normalized_value FROM contact_identifiers ORDER BY position'
            ).all();
            expect(rows).toEqual([
                { person_id: 'alice-smith', position: 0, platform: 'email', value: '  Alice@Example.COM ', normalized_value: 'alice@example.com' },
                { person_id: 'alice-smith', position: 1, platform: 'name', value: 'Alice', normalized_value: 'alice' },
            ]);
        });

        test('stores each contact column exactly', async () => {
            await backend.putContact({ ...ALICE, _internal: { discordUserId: '42' } });
            const row = db.query<Record<string, unknown>, []>('SELECT * FROM contacts').get();
            expect(row).toEqual({
                person_id:    'alice-smith',
                display_name: 'Alice Smith',
                notes:        'first notes',
                internal:     '{"discordUserId":"42"}',
                created_at:   '2026-01-01T00:00:00.000Z',
                updated_at:   '2026-01-15T00:00:00.000Z',
            });
        });

        test('returns undefined for an unknown person', async () => {
            expect(await backend.getContact(ALICE_ID)).toBeUndefined();
        });

        test('reads only the asked-for contact', async () => {
            await backend.putContact(ALICE);
            await backend.putContact(BOB);
            expect(await backend.getContact(BOB_ID)).toEqual(BOB);
        });

        test('round-trips an absent, an empty and a populated _internal distinctly', async () => {
            await backend.putContact(contact('absent-one', 'Absent', [{ platform: 'name', value: 'absent' }]));
            await backend.putContact({ ...contact('empty-one', 'Empty', [{ platform: 'name', value: 'empty' }]), _internal: {} });
            await backend.putContact({
                ...contact('full-one', 'Full', [{ platform: 'name', value: 'full' }]),
                _internal: { discordUserId: '1', bskyDid: 'did:plc:x' },
            });

            const absent = await backend.getContact(createPersonId('absent-one'));
            const empty  = await backend.getContact(createPersonId('empty-one'));
            const full   = await backend.getContact(createPersonId('full-one'));
            expect(absent).toBeDefined();
            expect(absent && '_internal' in absent).toBe(false);
            expect(empty?._internal).toEqual({});
            expect(full?._internal).toEqual({ discordUserId: '1', bskyDid: 'did:plc:x' });
            const stored = db.query<{ person_id: string, internal: string | null }, []>('SELECT person_id, internal FROM contacts ORDER BY person_id').all();
            expect(stored).toEqual([
                { person_id: 'absent-one', internal: null },
                { person_id: 'empty-one', internal: '{}' },
                { person_id: 'full-one', internal: '{"discordUserId":"1","bskyDid":"did:plc:x"}' },
            ]);
        });

        test('round-trips an empty-string note distinctly from an absent one', async () => {
            await backend.putContact({ ...BOB, notes: '' });
            const withEmptyNote = await backend.getContact(BOB_ID);
            expect(withEmptyNote?.notes).toBe('');
            await backend.putContact(BOB);
            const reread = await backend.getContact(BOB_ID);
            expect(reread && 'notes' in reread).toBe(false);
            expect(db.query<{ notes: string | null }, []>('SELECT notes FROM contacts').get()?.notes).toBeNull();
        });

        test('replaces every column and the identifiers of an existing contact, in the new order', async () => {
            await backend.putContact({ ...ALICE, _internal: { discordUserId: '42' } });
            const replacement: Contact = {
                personId:    ALICE_ID,
                displayName: 'Alice Renamed',
                identifiers: [
                    { platform: 'name', value: 'Alice' },
                    { platform: 'bsky', value: 'alice.bsky.social' },
                ],
                createdAt: '2026-03-01T00:00:00.000Z',
                updatedAt: '2026-03-02T00:00:00.000Z',
            };
            await backend.putContact(replacement);

            const reread = await backend.getContact(ALICE_ID);
            expect(reread).toEqual(replacement);
            expect(reread && '_internal' in reread).toBe(false);
            expect(count('contacts')).toBe(1);
            expect(count('contact_identifiers')).toBe(2);
        });

        test('keeps the allowlist row of a contact that is put again', async () => {
            await backend.putContact(ALICE);
            db.run("INSERT INTO allowlist (person_id, added_at, added_by, notes) VALUES ('alice-smith', '2026-01-20T00:00:00.000Z', 'tester', 'keep me')");

            await backend.putContact({ ...ALICE, displayName: 'Alice Again' });

            expect(db.query<Record<string, unknown>, []>('SELECT * FROM allowlist').all()).toEqual([
                { person_id: 'alice-smith', added_at: '2026-01-20T00:00:00.000Z', added_by: 'tester', notes: 'keep me' },
            ]);
        });

        test('rejects a contact with no identifiers and writes nothing', async () => {
            const bad = { ...ALICE, identifiers: [] };
            await expect(backend.putContact(bad)).rejects.toBeInstanceOf(ContactNoIdentifiersError);
            expect(count('contacts')).toBe(0);
        });

        test('accepts a contact with exactly one identifier', async () => {
            await backend.putContact(BOB);
            expect(count('contact_identifiers')).toBe(1);
        });

        test('rolls the contact row back when an identifier insert fails', async () => {
            db.run("CREATE TRIGGER no_identifiers BEFORE INSERT ON contact_identifiers BEGIN SELECT RAISE(ABORT, 'identifier refused'); END");
            await expect(backend.putContact(ALICE)).rejects.toThrow('identifier refused');
            expect(count('contacts')).toBe(0);
            expect(db.inTransaction).toBe(false);
        });

        test('keeps the old contact and identifiers when a replacement fails part-way', async () => {
            await backend.putContact(ALICE);
            db.run("CREATE TRIGGER no_identifiers BEFORE INSERT ON contact_identifiers BEGIN SELECT RAISE(ABORT, 'identifier refused'); END");
            await expect(backend.putContact({ ...ALICE, displayName: 'Changed' })).rejects.toThrow('identifier refused');
            db.run('DROP TRIGGER no_identifiers');
            expect(await backend.getContact(ALICE_ID)).toEqual(ALICE);
        });

        test('throws a ZodError for a stored contact that has become invalid', async () => {
            await backend.putContact(ALICE);
            db.run("UPDATE contacts SET created_at = 'not a date'");
            await expect(backend.getContact(ALICE_ID)).rejects.toBeInstanceOf(ZodError);
        });
    });

    describe('deleteContact', () => {
        test('removes the contact and its identifiers', async () => {
            await backend.putContact(ALICE);
            await backend.putContact(BOB);
            await backend.deleteContact(ALICE_ID);
            expect(await backend.getContact(ALICE_ID)).toBeUndefined();
            expect(await backend.getContact(BOB_ID)).toEqual(BOB);
            expect(count('contact_identifiers')).toBe(1);
        });

        test('removes the allowlist membership by cascade', async () => {
            await backend.putContact(ALICE);
            await backend.putContact(BOB);
            db.run("INSERT INTO allowlist (person_id, added_at, added_by) VALUES ('alice-smith', 'x', 'a'), ('bob-jones', 'x', 'a')");
            await backend.deleteContact(ALICE_ID);
            expect(db.query<{ person_id: string }, []>('SELECT person_id FROM allowlist').all()).toEqual([{ person_id: 'bob-jones' }]);
        });

        test('is refused inside an open transaction and deletes nothing', async () => {
            await backend.putContact(ALICE);
            db.run('BEGIN');

            await expect(backend.deleteContact(ALICE_ID)).rejects.toBeInstanceOf(InvariantViolationError);

            expect(db.inTransaction).toBe(true);
            db.run('ROLLBACK');
            expect(await backend.getContact(ALICE_ID)).toEqual(ALICE);
        });

        test('throws ContactNotFoundError for an unknown person', async () => {
            const error = await backend.deleteContact(ALICE_ID).catch((error_: unknown) => error_);
            expect(error).toBeInstanceOf(ContactNotFoundError);
            expect((error as ContactNotFoundError).context).toEqual({ personId: 'alice-smith' });
        });

        test('deletes a contact that was chosen earlier only as it was then', async () => {
            const shown = contactFingerprint(ALICE_ID, ALICE);
            await backend.putContact({ ...ALICE, notes: 'edited' });
            await expect(backend.deleteContact(ALICE_ID, shown)).rejects.toMatchObject({ name: 'ContactNotFoundError', context: { personId: 'alice-smith' } });
            expect(await backend.getContact(ALICE_ID)).toEqual({ ...ALICE, notes: 'edited' });

            await backend.putContact(ALICE);
            await backend.deleteContact(ALICE_ID, shown);
            expect(await backend.getContact(ALICE_ID)).toBeUndefined();
            await expect(backend.deleteContact(ALICE_ID, contactFingerprint(ALICE_ID, undefined))).rejects.toBeInstanceOf(ContactNotFoundError);
        });
    });

    describe('resolveIdentifier', () => {
        test('returns no contact when nothing matches', async () => {
            await backend.putContact(ALICE);
            expect(await backend.resolveIdentifier('email', 'nobody@example.com')).toEqual([]);
        });

        test('matches the platform as well as the value', async () => {
            await backend.putContact(ALICE);
            expect(await backend.resolveIdentifier('bsky', 'alice@example.com')).toEqual([]);
        });

        test('matches regardless of case and surrounding whitespace', async () => {
            await backend.putContact({ ...ALICE, identifiers: [{ platform: 'email', value: ' Alice@Example.com' }] });
            const found = await backend.resolveIdentifier('email', '  ALICE@example.COM ');
            expect(found.map(c => String(c.personId))).toEqual([ALICE_ID]);
        });

        test('returns the full contact, with every identifier in order', async () => {
            await backend.putContact(ALICE);
            expect(await backend.resolveIdentifier('discord', 'alice#1234')).toEqual([ALICE]);
        });

        test('returns each of several people sharing an identifier once, ordered by person id', async () => {
            await backend.putContact(contact('zed-smith', 'Zed Smith', [{ platform: 'name', value: 'Sam' }, { platform: 'nickname', value: 'sam' }]));
            await backend.putContact(contact('amy-smith', 'Amy Smith', [{ platform: 'name', value: ' SAM ' }]));
            await backend.putContact(contact('other-one', 'Other', [{ platform: 'name', value: 'Samuel' }]));
            const found = await backend.resolveIdentifier('name', 'sam');
            expect(found.map(c => String(c.personId))).toEqual(['amy-smith', 'zed-smith']);
            expect(found[1]?.identifiers).toHaveLength(2);
        });

        test('returns a person once even when two of its identifiers are case and space variants on the same platform', async () => {
            await backend.putContact(contact('zed-smith', 'Zed Smith', [{ platform: 'name', value: 'Sam' }, { platform: 'name', value: ' SAM ' }]));
            const found = await backend.resolveIdentifier('name', 'sam');
            expect(found).toHaveLength(1);
            expect(found[0]?.identifiers).toEqual([{ platform: 'name', value: 'Sam' }, { platform: 'name', value: ' SAM ' }]);
        });

        test('does not resolve an internal-only Discord user id', async () => {
            await backend.putContact({
                ...contact('dora-one', 'Dora', [{ platform: 'discord', value: 'dora#1' }]),
                _internal: { discordUserId: '4812' },
            });
            expect(await backend.resolveIdentifier('discord', '4812')).toEqual([]);
        });

        test('does not match a person whose identifier was replaced', async () => {
            await backend.putContact(ALICE);
            await backend.putContact({ ...ALICE, identifiers: [{ platform: 'name', value: 'Alice' }] });
            expect(await backend.resolveIdentifier('email', 'alice@example.com')).toEqual([]);
        });
    });

    describe('addIdentifier', () => {
        test('appends the identifier last and stamps updatedAt', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-05-05T05:05:05.000Z'));
            await backend.putContact(BOB);
            await backend.addIdentifier(BOB_ID, { platform: 'bsky', value: 'bob.bsky.social' });
            expect(await backend.getContact(BOB_ID)).toEqual({
                ...BOB,
                identifiers: [...BOB.identifiers, { platform: 'bsky', value: 'bob.bsky.social' }],
                updatedAt:   '2026-05-05T05:05:05.000Z',
            });
        });

        test('skips an identifier that exists in another case, leaving the contact untouched', async () => {
            await backend.putContact(BOB);
            await backend.addIdentifier(BOB_ID, { platform: 'email', value: ' BOB@example.com ' });
            expect(await backend.getContact(BOB_ID)).toEqual(BOB);
        });

        test('skips a duplicate of any one identifier of a contact that has several', async () => {
            const multi = contact('multi-person', 'Multi', [
                { platform: 'email', value: 'multi@example.com' },
                { platform: 'name', value: 'Multi' },
            ]);
            await backend.putContact(multi);
            await backend.addIdentifier(multi.personId, { platform: 'email', value: 'MULTI@example.com' });
            await backend.addIdentifier(multi.personId, { platform: 'name', value: 'multi' });
            expect(await backend.getContact(multi.personId)).toEqual(multi);
        });

        test('adds the same value on another platform', async () => {
            await backend.putContact(BOB);
            await backend.addIdentifier(BOB_ID, { platform: 'name', value: 'bob@example.com' });
            const updated = await backend.getContact(BOB_ID);
            expect(updated?.identifiers).toHaveLength(2);
        });

        test('throws ContactNotFoundError for an unknown person', async () => {
            await expect(backend.addIdentifier(BOB_ID, { platform: 'name', value: 'x' })).rejects.toBeInstanceOf(ContactNotFoundError);
        });

        test('keeps the allowlist row', async () => {
            await backend.putContact(BOB);
            db.run("INSERT INTO allowlist (person_id, added_at, added_by) VALUES ('bob-jones', 'x', 'a')");
            await backend.addIdentifier(BOB_ID, { platform: 'name', value: 'Bob' });
            expect(count('allowlist')).toBe(1);
        });
    });

    describe('removeIdentifier', () => {
        test('removes a matching identifier case-insensitively and stamps updatedAt', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-06-06T06:06:06.000Z'));
            await backend.putContact(ALICE);
            await backend.removeIdentifier(ALICE_ID, 'email', ' ALICE@example.com ');
            expect(await backend.getContact(ALICE_ID)).toEqual({
                ...ALICE,
                identifiers: [ALICE.identifiers[1], ALICE.identifiers[2]],
                updatedAt:   '2026-06-06T06:06:06.000Z',
            });
        });

        test('removes a stored name with surrounding whitespace using its normalized value', async () => {
            const email = { platform: 'email', value: 'alice@example.com' } as const;
            const name = { platform: 'name', value: '  Alice Smith  ' } as const;
            await backend.putContact({ ...ALICE, identifiers: [email, name] });
            const before = await backend.getContact(ALICE_ID);
            expect(before?.identifiers).toEqual([email, name]);

            await backend.removeIdentifier(ALICE_ID, 'name', 'alice smith');

            const after = await backend.getContact(ALICE_ID);
            expect(after?.identifiers).toEqual([email]);
        });

        test('leaves the other platforms with the same value alone', async () => {
            await backend.putContact({ ...ALICE, identifiers: [{ platform: 'name', value: 'x' }, { platform: 'nickname', value: 'x' }] });
            await backend.removeIdentifier(ALICE_ID, 'name', 'x');
            const updated = await backend.getContact(ALICE_ID);
            expect(updated?.identifiers).toEqual([{ platform: 'nickname', value: 'x' }]);
        });

        test('throws ContactLastIdentifierError for the last identifier and changes nothing', async () => {
            await backend.putContact(BOB);
            await expect(backend.removeIdentifier(BOB_ID, 'email', 'bob@example.com')).rejects.toBeInstanceOf(ContactLastIdentifierError);
            expect(await backend.getContact(BOB_ID)).toEqual(BOB);
        });

        test('succeeds when the value matches nothing, rewriting the contact with a fresh updatedAt', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-08-08T08:08:08.000Z'));
            await backend.putContact(ALICE);
            await backend.removeIdentifier(ALICE_ID, 'email', 'unknown@example.com');
            expect(await backend.getContact(ALICE_ID)).toEqual({ ...ALICE, updatedAt: '2026-08-08T08:08:08.000Z' });
        });

        test('throws ContactNotFoundError for an unknown person', async () => {
            await expect(backend.removeIdentifier(BOB_ID, 'email', 'x')).rejects.toBeInstanceOf(ContactNotFoundError);
        });
    });

    describe('updateContact', () => {
        test('adds, removes and replaces the notes in one write', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-07-07T07:07:07.000Z'));
            await backend.putContact(ALICE);
            await backend.updateContact(ALICE_ID, {
                addIdentifiers:    [{ platform: 'bsky', value: 'alice.bsky.social' }, { platform: 'email', value: 'alice@new.example' }],
                removeIdentifiers: [{ platform: 'email', value: ' ALICE@example.com ' }, { platform: 'name', value: 'Alice' }],
                notes:             'second notes',
            });
            expect(await backend.getContact(ALICE_ID)).toEqual({
                ...ALICE,
                identifiers: [ALICE.identifiers[1], { platform: 'bsky', value: 'alice.bsky.social' }, { platform: 'email', value: 'alice@new.example' }],
                notes:       'second notes',
                updatedAt:   '2026-07-07T07:07:07.000Z',
            });
        });

        test('replaces the only identifier, and adds the same new one only once', async () => {
            await backend.putContact(BOB);
            await backend.updateContact(BOB_ID, {
                addIdentifiers:    [{ platform: 'email', value: 'bob@new.example' }, { platform: 'email', value: ' BOB@new.example' }],
                removeIdentifiers: BOB.identifiers,
            });
            const updated = await backend.getContact(BOB_ID);
            expect(updated?.identifiers).toEqual([{ platform: 'email', value: 'bob@new.example' }]);
        });

        test('keeps the notes when the change names none, and clears them with an empty text', async () => {
            await backend.putContact(ALICE);
            await backend.updateContact(ALICE_ID, { removeIdentifiers: [{ platform: 'name', value: 'Alice' }] });
            const kept = await backend.getContact(ALICE_ID);
            expect(kept?.notes).toBe('first notes');

            await backend.updateContact(ALICE_ID, { notes: '' });
            const cleared = await backend.getContact(ALICE_ID);
            expect(cleared?.notes).toBe('');
        });

        test('leaves the contact untouched when the change names nothing new', async () => {
            await backend.putContact(BOB);
            await backend.updateContact(BOB_ID, {});
            await backend.updateContact(BOB_ID, { addIdentifiers: [{ platform: 'email', value: 'BOB@example.com' }] });
            expect(await backend.getContact(BOB_ID)).toEqual(BOB);
        });

        test('saves the notes next to an identifier that exists already', async () => {
            await backend.putContact(BOB);
            await backend.updateContact(BOB_ID, { addIdentifiers: BOB.identifiers, notes: 'new' });
            const updated = await backend.getContact(BOB_ID);
            expect(updated?.notes).toBe('new');
            expect(updated?.identifiers).toEqual(BOB.identifiers);
        });

        test('removes an identifier that the same change adds', async () => {
            await backend.putContact(BOB);
            const both = [{ platform: 'name' as const, value: 'Bob' }];
            await backend.updateContact(BOB_ID, { addIdentifiers: both, removeIdentifiers: both });
            const updated = await backend.getContact(BOB_ID);
            expect(updated?.identifiers).toEqual(BOB.identifiers);
        });

        test('saves nothing of a change that would leave no identifier', async () => {
            await backend.putContact(ALICE);
            await expect(backend.updateContact(ALICE_ID, { removeIdentifiers: ALICE.identifiers, notes: 'gone' })).rejects.toBeInstanceOf(ContactLastIdentifierError);
            expect(await backend.getContact(ALICE_ID)).toEqual(ALICE);
        });

        test('saves nothing of a change that would make the contact invalid', async () => {
            await backend.putContact(BOB);
            await expect(backend.updateContact(BOB_ID, { addIdentifiers: [{ platform: 'name', value: 'x'.repeat(501) }], notes: 'new' })).rejects.toBeInstanceOf(ZodError);
            expect(await backend.getContact(BOB_ID)).toEqual(BOB);
        });

        test('throws ContactNotFoundError for an unknown person, also for notes alone', async () => {
            await expect(backend.updateContact(BOB_ID, { notes: 'new' })).rejects.toBeInstanceOf(ContactNotFoundError);
        });

        test('changes a contact that was chosen earlier also after an edit, but not another one under its id', async () => {
            await backend.putContact({ ...BOB, displayName: 'Bob edited', updatedAt: '2026-07-07T07:07:07.000Z' });
            await backend.updateContact(BOB_ID, { notes: 'new' }, BOB.createdAt);
            expect(await backend.getContact(BOB_ID)).toMatchObject({ displayName: 'Bob edited', notes: 'new' });

            const other = { ...BOB, createdAt: '2026-07-07T07:07:07.000Z' };
            await backend.putContact(other);
            await expect(backend.updateContact(BOB_ID, { notes: 'new' }, BOB.createdAt)).rejects.toMatchObject({ name: 'ContactNotFoundError', context: { personId: 'bob-jones' } });
            expect(await backend.getContact(BOB_ID)).toEqual(other);
        });

        test('finds no contact that was chosen earlier and is gone', async () => {
            await expect(backend.updateContact(BOB_ID, { notes: 'new' }, BOB.createdAt)).rejects.toBeInstanceOf(ContactNotFoundError);
        });
    });

    describe('a contact that could not be read back', () => {
        const damaged = { ...BOB, displayName: 'x'.repeat(201) };

        test('is not stored by putContact, which keeps the present one', async () => {
            await backend.putContact(BOB);
            await expect(backend.putContact(damaged)).rejects.toBeInstanceOf(ZodError);
            expect(await backend.getContact(BOB_ID)).toEqual(BOB);
        });

        test('is not stored by createWithFreeId', () => {
            expect(() => backend.createWithFreeId('bob', damaged)).toThrow(ZodError);
            expect(count('contacts')).toBe(0);
        });
    });

    describe('listContacts', () => {
        test('returns an empty list when there are no contacts', async () => {
            expect(await backend.listContacts()).toEqual([]);
        });

        test('returns every contact in person-id order with identifiers in stored order', async () => {
            await backend.putContact(BOB);
            await backend.putContact(ALICE);
            expect(await backend.listContacts()).toEqual([ALICE, BOB]);
        });
    });

    describe('fuzzyLookup', () => {
        beforeEach(async () => {
            await backend.putContact(contact('aaa-sub', 'Xx Alice Yy', [{ platform: 'name', value: 'one' }]));
            await backend.putContact(contact('bbb-prefix', 'Alice Prefix', [{ platform: 'name', value: 'two' }]));
            await backend.putContact(contact('ccc-exact', 'Somebody', [{ platform: 'nickname', value: 'ALICE' }]));
            await backend.putContact(contact('ddd-none', 'Nobody', [{ platform: 'name', value: 'zzz' }]));
            await backend.putContact(contact('eee-sub2', 'Another', [{ platform: 'email', value: 'malice@example.com' }]));
        });

        test('ranks exact, then prefix, then substring, ties in person-id order', async () => {
            const results = await backend.fuzzyLookup('  alice ');
            expect(results.map(c => String(c.personId))).toEqual(['ccc-exact', 'bbb-prefix', 'aaa-sub', 'eee-sub2']);
        });

        test('returns nothing when nothing matches', async () => {
            expect(await backend.fuzzyLookup('qqq')).toEqual([]);
        });

        test('matches an identifier value as well as the display name', async () => {
            const results = await backend.fuzzyLookup('zzz');
            expect(results.map(c => String(c.personId))).toEqual(['ddd-none']);
        });

        test('scores a contact by its best candidate, whatever the order of the candidates', async () => {
            await backend.putContact(contact('fff-mixed', 'Alice Mixed', [{ platform: 'name', value: 'x alice x' }, { platform: 'nickname', value: 'alice' }]));
            const results = await backend.fuzzyLookup('alice');
            expect(results.slice(0, 2).map(c => String(c.personId))).toEqual(['ccc-exact', 'fff-mixed']);
        });
    });

    describe('findOrCreate', () => {
        test('returns the existing contact without writing', async () => {
            await backend.putContact(ALICE);
            const before = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n;
            const personId = await findOrCreate('email', ' ALICE@example.com', 'Someone Else');
            expect(personId).toBe(ALICE_ID);
            expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n).toBe(before);
        });

        test('returns the first of several matches by person id', async () => {
            await backend.putContact(contact('zed-sam', 'Zed', [{ platform: 'name', value: 'sam' }]));
            await backend.putContact(contact('amy-sam', 'Amy', [{ platform: 'name', value: 'sam' }]));
            expect(await findOrCreate('name', 'Sam', 'New Sam')).toBe(createPersonId('amy-sam'));
            expect(count('contacts')).toBe(2);
        });

        test('creates a contact with a free id derived from the display name', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-07-07T07:07:07.000Z'));
            const personId = await findOrCreate('bsky', 'carol.bsky.social', 'Carol  Danvers!', { notes: 'from saga' });
            expect(personId).toBe(createPersonId('carol-danvers'));
            expect(await backend.getContact(personId)).toEqual({
                personId,
                displayName: 'Carol  Danvers!',
                identifiers: [{ platform: 'bsky', value: 'carol.bsky.social' }],
                notes:       'from saga',
                createdAt:   '2026-07-07T07:07:07.000Z',
                updatedAt:   '2026-07-07T07:07:07.000Z',
            });
        });

        test('returns the contact as it is stored, both a new and an existing one', () => {
            const created = immediateTransaction(db, () => backend.findOrCreate('email', 'dave@example.com', 'Dave'));
            expect(created).toEqual({ personId: createPersonId('dave'), displayName: 'Dave', identifiers: [{ platform: 'email', value: 'dave@example.com' }], createdAt: created.createdAt, updatedAt: created.createdAt });
            expect(backend.readContact(created.personId)).toEqual(created);
            expect(immediateTransaction(db, () => backend.findOrCreate('email', 'dave@example.com', 'Someone Else'))).toEqual(created);
        });

        test('creates a contact without notes when none are given', async () => {
            const personId = await findOrCreate('email', 'dave@example.com', 'Dave');
            const created = await backend.getContact(personId);
            expect(created && 'notes' in created).toBe(false);
        });

        test('appends -2, -3 until the id is free', async () => {
            await backend.putContact(contact('erin', 'Erin', [{ platform: 'name', value: 'erin one' }]));
            await backend.putContact(contact('erin-2', 'Erin', [{ platform: 'name', value: 'erin two' }]));
            const personId: PersonId = await findOrCreate('email', 'erin@example.com', 'Erin');
            expect(personId).toBe(createPersonId('erin-3'));
            expect(count('contacts')).toBe(3);
        });

        test('does not overwrite a contact with no identifier rows when allocating a person id', async () => {
            db.run("INSERT INTO contacts(person_id, display_name, created_at, updated_at) VALUES ('erin', 'Keep me', 'original', 'original')");
            await expect(findOrCreate('email', 'erin@example.com', 'Erin')).resolves.toBe(createPersonId('erin-2'));
            expect(db.query('SELECT display_name, updated_at FROM contacts WHERE person_id = ?').values('erin')).toEqual([['Keep me', 'original']]);
            expect(db.query('SELECT person_id, value FROM contact_identifiers').values()).toEqual([['erin-2', 'erin@example.com']]);
        });

        test('rejects an empty identifier before looking it up and changes neither table', async () => {
            await backend.putContact(ALICE);
            const contacts = db.query('SELECT * FROM contacts').values();
            const identifiers = db.query('SELECT * FROM contact_identifiers').values();
            const query = spyOn(db, 'query');
            const finding = findOrCreate('email', '', 'Alice');
            await expect(finding).rejects.toBeInstanceOf(ZodError);
            await expect(finding).rejects.toMatchObject({ issues: [{ path: ['value'], message: 'Too small: expected string to have >=1 characters' }] });
            expect(query).not.toHaveBeenCalled();
            expect(db.query('SELECT * FROM contacts').values()).toEqual(contacts);
            expect(db.query('SELECT * FROM contact_identifiers').values()).toEqual(identifiers);
            expect(db.inTransaction).toBe(false);
        });

        test('uses the base id itself when it is free', async () => {
            await backend.putContact(contact('erin-2', 'Erin', [{ platform: 'name', value: 'erin two' }]));
            expect(await findOrCreate('email', 'erin@example.com', 'Erin')).toBe(createPersonId('erin'));
        });

        test('is atomic: a failing identifier insert leaves no contact row behind', async () => {
            db.run("CREATE TRIGGER no_identifiers BEFORE INSERT ON contact_identifiers BEGIN SELECT RAISE(ABORT, 'identifier refused'); END");
            await expect(findOrCreate('email', 'frank@example.com', 'Frank')).rejects.toThrow('identifier refused');
            expect(count('contacts')).toBe(0);
            expect(db.inTransaction).toBe(false);
        });

        test('fails with a ZodError, writing nothing, when the display name yields no valid id', async () => {
            await expect(findOrCreate('email', 'x@example.com', '!!!')).rejects.toBeInstanceOf(ZodError);
            expect(count('contacts')).toBe(0);
        });

        test('keeps the allowlist row of an existing contact', async () => {
            await backend.putContact(ALICE);
            db.run("INSERT INTO allowlist (person_id, added_at, added_by) VALUES ('alice-smith', 'x', 'a')");
            await findOrCreate('email', 'alice@example.com', 'Alice');
            expect(count('allowlist')).toBe(1);
        });

        test('rejects with a ZodError, writing nothing, when the matched contact is malformed', async () => {
            await backend.putContact(ALICE);
            db.run("UPDATE contacts SET created_at = 'not a date'");
            const before = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n;
            await expect(findOrCreate('email', 'alice@example.com', 'Alice')).rejects.toBeInstanceOf(ZodError);
            expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n).toBe(before);
            expect(db.inTransaction).toBe(false);
        });

        test('rejects with a ZodError when any matched contact is malformed, not just the first', async () => {
            await backend.putContact(contact('amy-sam', 'Amy', [{ platform: 'name', value: 'sam' }]));
            await backend.putContact(contact('zed-sam', 'Zed', [{ platform: 'name', value: 'sam' }]));
            db.run("UPDATE contacts SET created_at = 'not a date' WHERE person_id = 'zed-sam'");
            await expect(findOrCreate('name', 'sam', 'Sam')).rejects.toBeInstanceOf(ZodError);
        });

        test('rejects with a ZodError, writing nothing, when the contact at the base candidate id is malformed', async () => {
            await backend.putContact(contact('erin', 'Erin', [{ platform: 'name', value: 'erin one' }]));
            db.run("UPDATE contacts SET created_at = 'not a date'");
            const before = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n;
            await expect(findOrCreate('email', 'erin@example.com', 'Erin')).rejects.toBeInstanceOf(ZodError);
            expect(count('contacts')).toBe(1);
            expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n).toBe(before);
        });

        test('rejects with a ZodError when the contact at a later candidate id is malformed', async () => {
            await backend.putContact(contact('erin', 'Erin', [{ platform: 'name', value: 'erin one' }]));
            await backend.putContact(contact('erin-2', 'Erin', [{ platform: 'name', value: 'erin two' }]));
            db.run("UPDATE contacts SET created_at = 'not a date' WHERE person_id = 'erin-2'");
            await expect(findOrCreate('email', 'erin@example.com', 'Erin')).rejects.toBeInstanceOf(ZodError);
            expect(count('contacts')).toBe(2);
        });

        test('does the lookup, the free-id choice and the write inside the transaction', async () => {
            await backend.putContact(contact('erin', 'Erin', [{ platform: 'name', value: 'erin one' }]));
            const originalQuery = db.query.bind(db);
            const observed: { sql: string, inTransaction: boolean }[] = [];
            // Records whether each statement is prepared inside a transaction; every statement still runs through the real method.
            spyOn(db, 'query').mockImplementation((sql: string) => {
                observed.push({ sql, inTransaction: db.inTransaction });
                return originalQuery(sql);
            });

            await findOrCreate('email', 'erin@example.com', 'Erin');

            const sqls = observed.map(({ sql }) => sql);
            expect(sqls.some(sql => sql.includes('WHERE c.person_id IN (SELECT person_id FROM contact_identifiers'))).toBe(true);
            expect(sqls).toContain('SELECT 1 FROM contacts WHERE person_id = $personId');
            const insert = sqls.find(sql => sql.startsWith('INSERT INTO contacts'));
            expect(insert).toBeDefined();
            expect(insert).not.toContain('ON CONFLICT');
            expect(sqls).not.toContain('DELETE FROM contact_identifiers WHERE person_id = $personId');
            expect(observed.filter(({ inTransaction }) => !inTransaction)).toEqual([]);
        });
    });

    describe('createWithFreeId', () => {
        const FIELDS: Omit<Contact, 'personId'> = {
            displayName: 'Erin Example',
            identifiers: [
                { platform: 'email', value: 'erin@example.com' },
                { platform: 'nickname', value: 'E' },
            ],
            notes:     'met at the conference',
            _internal: { discordUserId: '123' },
            createdAt: '2026-03-03T03:03:03.000Z',
            updatedAt: '2026-03-03T03:03:03.000Z',
        };

        test('stores the whole contact at the base id when it is free and returns that id', async () => {
            const personId: PersonId = backend.createWithFreeId('erin', FIELDS);
            expect(personId).toBe(createPersonId('erin'));
            expect(await backend.getContact(personId)).toEqual({ ...FIELDS, personId });
        });

        test.each([
            [['erin'], 'erin-2'],
            [['erin', 'erin-2'], 'erin-3'],
            [['erin', 'erin-2', 'erin-3', 'erin-4'], 'erin-5'],
            [['erin', 'erin-3'], 'erin-2'],
        ] as const)('chooses the first free suffix with occupied ids %j', async (taken, expected) => {
            await Promise.all(taken.map(id => backend.putContact(contact(id, 'Erin', [{ platform: 'name', value: id }]))));

            const personId = backend.createWithFreeId('erin', FIELDS);

            expect(personId).toBe(createPersonId(expected));
            expect(await backend.getContact(personId)).toEqual({ ...FIELDS, personId });
            expect(count('contacts')).toBe(taken.length + 1);
            expect(await backend.getContact(createPersonId('erin'))).toEqual(contact('erin', 'Erin', [{ platform: 'name', value: 'erin' }]));
        });

        test('does not look the identifiers up: a contact holding the same identifier still gets a new id', async () => {
            await backend.putContact(contact('someone', 'Someone', [{ platform: 'email', value: 'erin@example.com' }]));
            expect(backend.createWithFreeId('erin', FIELDS)).toBe(createPersonId('erin'));
            expect(count('contacts')).toBe(2);
        });

        test('fails closed when the contact insert conflicts instead of replacing the conflicting row', () => {
            db.run(`CREATE TRIGGER occupy_free_id BEFORE INSERT ON contacts WHEN NEW.display_name = 'Erin Example'
                    BEGIN INSERT INTO contacts(person_id, display_name, created_at, updated_at)
                    VALUES (NEW.person_id, 'Colliding row', NEW.created_at, NEW.updated_at); END`);
            expect(() => backend.createWithFreeId('erin', FIELDS)).toThrow('UNIQUE constraint failed: contacts.person_id');
            expect(count('contacts')).toBe(0);
            expect(count('contact_identifiers')).toBe(0);
            expect(db.inTransaction).toBe(false);
        });

        test('stores a contact without notes as having none', async () => {
            const { notes: _notes, _internal: _hidden, ...bare } = FIELDS;
            const personId = backend.createWithFreeId('erin', bare);
            const created = await backend.getContact(personId);
            expect(created && 'notes' in created).toBe(false);
            expect(created && '_internal' in created).toBe(false);
        });

        test('refuses a contact with no identifiers, writing nothing', () => {
            expect(() => backend.createWithFreeId('erin', { ...FIELDS, identifiers: [] })).toThrow(ContactNoIdentifiersError);
            expect(count('contacts')).toBe(0);
            expect(count('contact_identifiers')).toBe(0);
            expect(db.inTransaction).toBe(false);
        });

        test('fails with a ZodError, writing nothing, when the base id is not a valid person id', () => {
            expect(() => backend.createWithFreeId('', FIELDS)).toThrow(ZodError);
            expect(count('contacts')).toBe(0);
            expect(db.inTransaction).toBe(false);
        });

        test('fails with a ZodError, writing nothing, when the contact at a candidate id is malformed', async () => {
            await backend.putContact(contact('erin', 'Erin', [{ platform: 'name', value: 'erin one' }]));
            db.run("UPDATE contacts SET created_at = 'not a date'");
            expect(() => backend.createWithFreeId('erin', FIELDS)).toThrow(ZodError);
            expect(count('contacts')).toBe(1);
            expect(db.inTransaction).toBe(false);
        });

        test('is atomic: a failing identifier insert leaves no contact row behind', () => {
            db.run("CREATE TRIGGER no_identifiers BEFORE INSERT ON contact_identifiers BEGIN SELECT RAISE(ABORT, 'identifier refused'); END");
            expect(() => backend.createWithFreeId('erin', FIELDS)).toThrow('identifier refused');
            expect(count('contacts')).toBe(0);
            expect(db.inTransaction).toBe(false);
        });

        test('chooses the free id and writes the contact inside one transaction', async () => {
            await backend.putContact(contact('erin', 'Erin', [{ platform: 'name', value: 'erin one' }]));
            const originalQuery = db.query.bind(db);
            const observed: { sql: string, inTransaction: boolean }[] = [];
            // Records whether each statement is prepared inside a transaction; every statement still runs through the real method.
            spyOn(db, 'query').mockImplementation((sql: string) => {
                observed.push({ sql, inTransaction: db.inTransaction });
                return originalQuery(sql);
            });

            backend.createWithFreeId('erin', FIELDS);

            const sqls = observed.map(({ sql }) => sql);
            expect(sqls).toContain('SELECT 1 FROM contacts WHERE person_id = $personId');
            const insert = sqls.find(sql => sql.startsWith('INSERT INTO contacts'));
            expect(insert).toBeDefined();
            expect(insert).not.toContain('ON CONFLICT');
            expect(sqls).not.toContain('DELETE FROM contact_identifiers WHERE person_id = $personId');
            expect(sqls.some(sql => sql.startsWith('INSERT INTO contact_identifiers'))).toBe(true);
            expect(observed.filter(({ inTransaction }) => !inTransaction)).toEqual([]);
        });
    });
});
