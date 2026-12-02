import { describe, expect, it } from 'bun:test';
import { ZodError } from 'zod';
import { peopleReaders } from '../../../../tools/migrate/legacy/people';
import { LegacyRowError, type LegacyKeys } from '../../../../tools/migrate/legacy/shared';

type Kind = (typeof peopleReaders)[number]['kind'];

function reader<K extends Kind>(kind: K): Extract<(typeof peopleReaders)[number], { kind: K }> {
    const found = peopleReaders.find(candidate => candidate.kind === kind);
    if(found === undefined) {
        throw new Error(`no ${kind} reader`);
    }
    return found as Extract<(typeof peopleReaders)[number], { kind: K }>;
}

const contact = reader('contact');
const contactLookup = reader('contactLookup');
const allowlistPerson = reader('allowlistPerson');
const allowlistIndex = reader('allowlistIndex');

const NOW = '2026-11-01T10:00:00.000Z';
const LATER = '2026-11-02T11:30:00.000Z';

function failure(run: () => unknown): unknown {
    try {
        run();
    } catch (error) {
        return error;
    }
    return undefined;
}

describe('people reader list', () => {
    it('lists the four readers in order', () => {
        expect(peopleReaders.map(r => r.kind)).toEqual(['contact', 'contactLookup', 'allowlistPerson', 'allowlistIndex']);
    });

    it('recognizes every key shape by exactly one reader', () => {
        const shapes: [LegacyKeys, Kind][] = [
            [{ PK: 'CONTACT#alice-smith', SK: 'PROFILE' }, 'contact'],
            [{ PK: 'CONTACT_LOOKUP#email#alice@example.com', SK: 'CONTACT#alice-smith' }, 'contactLookup'],
            [{ PK: 'PERSON#ALLOWLIST', SK: 'PERSON#alice-smith' }, 'allowlistPerson'],
            [{ PK: 'PERSON#ALLOWLIST', SK: 'INDEX' }, 'allowlistIndex'],
        ];
        for(const [keys, expected] of shapes) {
            expect(peopleReaders.filter(r => r.matches(keys)).map(r => r.kind)).toEqual([expected]);
        }
    });

    it('recognizes nothing outside those shapes', () => {
        const others: LegacyKeys[] = [
            { PK: 'CONTACT#alice-smith', SK: 'OTHER' },
            { PK: 'CONTACT#alice-smith', SK: 'profile' },
            { PK: 'CONTACT_LOOKUP#email#a', SK: 'PROFILE' },
            { PK: 'CONTACT_LOOKUP#email#a', SK: 'INDEX' },
            { PK: 'CONTACTS#alice', SK: 'PROFILE' },
            { PK: 'PERSON#OTHER', SK: 'PERSON#alice-smith' },
            { PK: 'PERSON#ALLOWLIST', SK: 'OTHER' },
            { PK: 'PERSON#ALLOWLIST', SK: 'PERSONS#alice' },
            { PK: 'PERSON#ALLOWLIST', SK: 'index' },
            { PK: 'TAG#x', SK: 'META_COUNT' },
            { PK: '', SK: '' },
        ];
        for(const keys of others) {
            expect(peopleReaders.filter(r => r.matches(keys))).toEqual([]);
        }
    });
});

describe('contact reader', () => {
    const keys: LegacyKeys = { PK: 'CONTACT#alice-smith', SK: 'PROFILE' };

    function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            personId:    'alice-smith',
            displayName: 'Alice Smith',
            identifiers: [{ platform: 'email', value: 'Alice@Example.com' }, { platform: 'name', value: 'Alice' }],
            notes:       'Met at the fair',
            _internal:   { discordUserId: '123456789012345678', bskyDid: 'did:plc:abc' },
            createdAt:   NOW,
            updatedAt:   LATER,
            GSI2PK:      'CONTACTS',
            GSI2SK:      'CONTACT#alice-smith',
            ...overrides,
        };
    }

    it('decodes a full contact, keeping identifier order and case and dropping the index keys', () => {
        expect<unknown>(contact.read(keys, body())).toEqual({
            personId:    'alice-smith',
            displayName: 'Alice Smith',
            identifiers: [{ platform: 'email', value: 'Alice@Example.com' }, { platform: 'name', value: 'Alice' }],
            notes:       'Met at the fair',
            _internal:   { discordUserId: '123456789012345678', bskyDid: 'did:plc:abc' },
            createdAt:   NOW,
            updatedAt:   LATER,
        });
    });

    it('leaves optional fields absent when the row has none', () => {
        const { notes: _notes, _internal: _internalRemoved, ...minimal } = body();
        const decoded = contact.read(keys, minimal);
        expect(decoded.notes).toBeUndefined();
        expect(decoded._internal).toBeUndefined();
        expect('notes' in decoded).toBe(false);
        expect('_internal' in decoded).toBe(false);
    });

    it('keeps an empty hidden-identifier object as it is', () => {
        expect(contact.read(keys, body({ _internal: {} }))._internal).toEqual({});
    });

    it('accepts a row written before the collection index keys existed', () => {
        const { GSI2PK: _pk, GSI2SK: _sk, ...legacy } = body();
        expect<string>(contact.read(keys, legacy).personId).toBe('alice-smith');
    });

    it('rejects a missing or invalid field', () => {
        for(const field of ['personId', 'displayName', 'identifiers', 'createdAt', 'updatedAt']) {
            const row = body();
            Reflect.deleteProperty(row, field);
            expect(failure(() => contact.read(keys, row))).toBeInstanceOf(ZodError);
        }
        const invalid: Record<string, unknown>[] = [
            { displayName: '' },
            { displayName: 'x'.repeat(201) },
            { identifiers: [] },
            { identifiers: [{ platform: 'fax', value: 'x' }] },
            { identifiers: [{ platform: 'email', value: '' }] },
            { notes: 5 },
            { _internal: { discordUserId: 5 } },
            { createdAt: 'then' },
            { updatedAt: 5 },
        ];
        for(const overrides of invalid) {
            expect(failure(() => contact.read(keys, body(overrides)))).toBeInstanceOf(ZodError);
        }
    });

    it('accepts the largest allowed field lengths', () => {
        const decoded = contact.read(keys, body({ displayName: 'x'.repeat(200), identifiers: [{ platform: 'name', value: 'y'.repeat(500) }] }));
        expect(decoded.displayName).toHaveLength(200);
        expect(decoded.identifiers[0]?.value).toHaveLength(500);
    });

    it('throws a row error when the body person differs from the key', () => {
        expect(failure(() => contact.read(keys, body({ personId: 'bob-jones' })))).toBeInstanceOf(LegacyRowError);
    });

    it('throws a row error for a key that is not a person id', () => {
        for(const pk of ['CONTACT#', 'CONTACT#Alice', 'CONTACT#a--b', 'CONTACT#-a']) {
            expect(failure(() => contact.read({ PK: pk, SK: 'PROFILE' }, body({ personId: pk.slice(8) })))).toBeInstanceOf(LegacyRowError);
        }
    });

    it('throws a row error when an index key disagrees with the person', () => {
        expect(failure(() => contact.read(keys, body({ GSI2PK: 'OTHER' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => contact.read(keys, body({ GSI2SK: 'CONTACT#bob-jones' })))).toBeInstanceOf(LegacyRowError);
    });

    it('rejects index keys of the wrong type', () => {
        expect(failure(() => contact.read(keys, body({ GSI2PK: 3 })))).toBeInstanceOf(ZodError);
        expect(failure(() => contact.read(keys, body({ GSI2SK: 3 })))).toBeInstanceOf(ZodError);
    });
});

describe('contact lookup reader', () => {
    const keys: LegacyKeys = { PK: 'CONTACT_LOOKUP#email#alice@example.com', SK: 'CONTACT#alice-smith' };

    function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            personId:  'alice-smith',
            createdAt: NOW,
            GSI2PK:    'CONTACT_LOOKUPS',
            GSI2SK:    'CONTACT#alice-smith#email#alice@example.com',
            ...overrides,
        };
    }

    it('validates the row and carries nothing forward', () => {
        expect(contactLookup.read(keys, body())).toBeUndefined();
    });

    it('accepts a row with no creation time or index keys', () => {
        expect(contactLookup.read(keys, { personId: 'alice-smith' })).toBeUndefined();
    });

    it('accepts values containing a hash, and every platform', () => {
        expect(contactLookup.read(
            { PK: 'CONTACT_LOOKUP#nickname#a#b', SK: 'CONTACT#alice-smith' },
            body({ GSI2SK: 'CONTACT#alice-smith#nickname#a#b' })
        )).toBeUndefined();
        for(const platform of ['name', 'nickname', 'discord', 'email', 'bsky']) {
            expect(contactLookup.read(
                { PK: `CONTACT_LOOKUP#${platform}#x`, SK: 'CONTACT#alice-smith' },
                body({ GSI2SK: `CONTACT#alice-smith#${platform}#x` })
            )).toBeUndefined();
        }
    });

    it('accepts an empty normalized value', () => {
        expect(contactLookup.read({ PK: 'CONTACT_LOOKUP#name#', SK: 'CONTACT#alice-smith' }, body({ GSI2SK: 'CONTACT#alice-smith#name#' }))).toBeUndefined();
    });

    it('rejects missing or invalid written payload', () => {
        expect(failure(() => contactLookup.read(keys, {}))).toBeInstanceOf(ZodError);
        expect(failure(() => contactLookup.read(keys, body({ personId: 5 })))).toBeInstanceOf(ZodError);
        expect(failure(() => contactLookup.read(keys, body({ createdAt: 'then' })))).toBeInstanceOf(ZodError);
        expect(failure(() => contactLookup.read(keys, body({ GSI2PK: 5 })))).toBeInstanceOf(ZodError);
        expect(failure(() => contactLookup.read(keys, body({ GSI2SK: 5 })))).toBeInstanceOf(ZodError);
    });

    it('throws a row error when the body person differs from the key', () => {
        expect(failure(() => contactLookup.read(keys, body({ personId: 'bob-jones' })))).toBeInstanceOf(LegacyRowError);
    });

    it('throws a row error for a malformed key', () => {
        const bad: LegacyKeys[] = [
            { PK: 'CONTACT_LOOKUP#', SK: 'CONTACT#alice-smith' },
            { PK: 'CONTACT_LOOKUP#email', SK: 'CONTACT#alice-smith' },
            { PK: 'CONTACT_LOOKUP#fax#x', SK: 'CONTACT#alice-smith' },
            { PK: 'CONTACT_LOOKUP#email#Alice@Example.com', SK: 'CONTACT#alice-smith' },
            { PK: 'CONTACT_LOOKUP#email# alice', SK: 'CONTACT#alice-smith' },
            { PK: keys.PK, SK: 'CONTACT#' },
            { PK: keys.PK, SK: 'CONTACT#Alice' },
        ];
        for(const bad_keys of bad) {
            expect(failure(() => contactLookup.read(bad_keys, body({ personId: bad_keys.SK.slice(8) })))).toBeInstanceOf(LegacyRowError);
        }
    });

    it('throws a row error when an index key disagrees with the row', () => {
        expect(failure(() => contactLookup.read(keys, body({ GSI2PK: 'CONTACTS' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => contactLookup.read(keys, body({ GSI2SK: 'CONTACT#alice-smith#email#other@example.com' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => contactLookup.read(keys, body({ GSI2SK: 'CONTACT#bob-jones#email#alice@example.com' })))).toBeInstanceOf(LegacyRowError);
    });
});

describe('allowlist person reader', () => {
    const keys: LegacyKeys = { PK: 'PERSON#ALLOWLIST', SK: 'PERSON#alice-smith' };

    function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return { personId: 'alice-smith', addedAt: NOW, addedBy: 'discord-command', notes: 'trusted', ...overrides };
    }

    it('decodes the entry', () => {
        expect<unknown>(allowlistPerson.read(keys, body())).toEqual({ personId: 'alice-smith', addedAt: NOW, addedBy: 'discord-command', notes: 'trusted' });
    });

    it('leaves notes absent when the row has none', () => {
        const { notes: _notes, ...row } = body();
        const decoded = allowlistPerson.read(keys, row);
        expect('notes' in decoded).toBe(false);
    });

    it('keeps an empty note and an empty adder', () => {
        const decoded = allowlistPerson.read(keys, body({ notes: '', addedBy: '' }));
        expect(decoded.notes).toBe('');
        expect(decoded.addedBy).toBe('');
    });

    it('rejects a missing or invalid field', () => {
        for(const field of ['personId', 'addedAt', 'addedBy']) {
            const row = body();
            Reflect.deleteProperty(row, field);
            expect(failure(() => allowlistPerson.read(keys, row))).toBeInstanceOf(ZodError);
        }
        for(const overrides of [{ addedAt: '' }, { addedAt: 5 }, { addedBy: 5 }, { notes: 5 }, { notes: null }]) {
            expect(failure(() => allowlistPerson.read(keys, body(overrides)))).toBeInstanceOf(ZodError);
        }
    });

    it('throws a row error when the body person differs from the key or the key is not a person id', () => {
        expect(failure(() => allowlistPerson.read(keys, body({ personId: 'bob-jones' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => allowlistPerson.read({ PK: keys.PK, SK: 'PERSON#' }, body({ personId: '' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => allowlistPerson.read({ PK: keys.PK, SK: 'PERSON#Alice' }, body({ personId: 'Alice' })))).toBeInstanceOf(LegacyRowError);
    });
});

describe('allowlist index reader', () => {
    const keys: LegacyKeys = { PK: 'PERSON#ALLOWLIST', SK: 'INDEX' };

    it('keeps the member ids, sorted', () => {
        expect(allowlistIndex.read(keys, { personIds: new Set(['bob-jones', 'alice-smith']) })).toEqual(['alice-smith', 'bob-jones']);
    });

    it('reads an index whose last member was removed, which leaves no set at all, as no members', () => {
        expect(allowlistIndex.read(keys, {})).toEqual([]);
    });

    it('accepts members that are not valid person ids, as the loader only skips them', () => {
        expect(allowlistIndex.read(keys, { personIds: new Set(['Not A Person']) })).toEqual(['Not A Person']);
    });

    it('rejects a member set that is not a set of strings', () => {
        for(const personIds of [['alice-smith'], 'alice-smith', new Set([1]), null]) {
            expect(failure(() => allowlistIndex.read(keys, { personIds }))).toBeInstanceOf(ZodError);
        }
    });
});

describe('people reader failure reasons', () => {
    const contactKeys: LegacyKeys = { PK: 'CONTACT#alice-smith', SK: 'PROFILE' };
    const lookupKeys: LegacyKeys = { PK: 'CONTACT_LOOKUP#email#alice@example.com', SK: 'CONTACT#alice-smith' };
    const contactBody = { personId: 'alice-smith', displayName: 'Alice', identifiers: [{ platform: 'name', value: 'Alice' }], createdAt: NOW, updatedAt: NOW };
    const lookupBody = { personId: 'alice-smith', GSI2PK: 'CONTACT_LOOKUPS', GSI2SK: 'CONTACT#alice-smith#email#alice@example.com' };

    function reasonOf(run: () => unknown): { name: unknown, message: unknown } {
        const error = failure(run);
        expect(error).toBeInstanceOf(LegacyRowError);
        return { name: (error as LegacyRowError).name, message: (error as LegacyRowError).message };
    }

    it('names its row error', () => {
        expect(new LegacyRowError('x').name).toBe('LegacyRowError');
    });

    const cases: [string, () => unknown, string][] = [
        ['a contact key that is not a person id', () => contact.read({ PK: 'CONTACT#Alice', SK: 'PROFILE' }, { ...contactBody, personId: 'Alice' }), 'person key does not hold a person id'],
        ['a contact whose body person differs', () => contact.read(contactKeys, { ...contactBody, personId: 'bob-jones' }), 'contact person differs from its key'],
        ['a contact with the wrong collection partition', () => contact.read(contactKeys, { ...contactBody, GSI2PK: 'OTHER' }), 'contact collection index key differs from its person'],
        ['a contact with the wrong collection key', () => contact.read(contactKeys, { ...contactBody, GSI2SK: 'CONTACT#bob-jones' }), 'contact collection index key differs from its person'],
        ['a lookup without a separator', () => contactLookup.read({ PK: 'CONTACT_LOOKUP#email', SK: lookupKeys.SK }, lookupBody), 'contact lookup key does not hold a platform and a value'],
        ['a lookup whose text without a separator starts with a platform', () => contactLookup.read({ PK: 'CONTACT_LOOKUP#names', SK: lookupKeys.SK }, lookupBody), 'contact lookup key does not hold a platform and a value'],
        ['a lookup with an empty platform', () => contactLookup.read({ PK: 'CONTACT_LOOKUP##x', SK: lookupKeys.SK }, lookupBody), 'contact lookup key does not hold a platform and a value'],
        ['a lookup with an unknown platform', () => contactLookup.read({ PK: 'CONTACT_LOOKUP#fax#x', SK: lookupKeys.SK }, lookupBody), 'contact lookup key does not hold a platform and a value'],
        ['a lookup value that is not normalized', () => contactLookup.read({ PK: 'CONTACT_LOOKUP#email#Alice@Example.com', SK: lookupKeys.SK }, lookupBody), 'contact lookup value is not normalized'],
        ['a lookup whose key is not a person id', () => contactLookup.read({ PK: lookupKeys.PK, SK: 'CONTACT#Alice' }, { personId: 'Alice' }), 'person key does not hold a person id'],
        ['a lookup whose body person differs', () => contactLookup.read(lookupKeys, { ...lookupBody, personId: 'bob-jones' }), 'contact lookup person differs from its key'],
        ['a lookup with the wrong index partition', () => contactLookup.read(lookupKeys, { ...lookupBody, GSI2PK: 'CONTACTS' }), 'contact lookup index partition is not the lookup partition'],
        ['a lookup with the wrong index key', () => contactLookup.read(lookupKeys, { ...lookupBody, GSI2SK: 'CONTACT#alice-smith#email#other@example.com' }), 'contact lookup index key differs from its row'],
        ['an allowlist entry whose key is not a person id', () => allowlistPerson.read({ PK: 'PERSON#ALLOWLIST', SK: 'PERSON#Alice' }, { personId: 'Alice', addedAt: NOW, addedBy: 'x' }), 'person key does not hold a person id'],
        ['an allowlist entry whose body person differs', () => allowlistPerson.read({ PK: 'PERSON#ALLOWLIST', SK: 'PERSON#alice-smith' }, { personId: 'bob-jones', addedAt: NOW, addedBy: 'x' }), 'allowlist person differs from its key'],
    ];

    it.each(cases)('reports %s with its fixed reason', (_label, run, message) => {
        expect(reasonOf(run)).toEqual({ name: 'LegacyRowError', message });
    });

    it('accepts a one-character addedAt, as the stored schema does', () => {
        expect<unknown>(allowlistPerson.read({ PK: 'PERSON#ALLOWLIST', SK: 'PERSON#alice-smith' }, { personId: 'alice-smith', addedAt: 'x', addedBy: 'y' })).toEqual({ personId: 'alice-smith', addedAt: 'x', addedBy: 'y' });
    });
});
