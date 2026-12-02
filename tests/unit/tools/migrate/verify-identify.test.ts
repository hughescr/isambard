import { describe, expect, it } from 'bun:test';
import { identify } from '../../../../tools/migrate/verify/identify';
import type { Store } from '../../../../tools/migrate/verify/tables';

// store, PK, SK, whether the SK pattern is bound to the start of the key
const known: readonly [Store, string, string, boolean][] = [
    ['memory', 'DIR#/a/b', 'FILE#note.md', true],
    ['tagIndex', 'TAG#tag', 'PATH#/a/b', true],
    ['tagCounter', 'TAG#tag', 'META_COUNT', true],
    ['contact', 'CONTACT#c-1', 'PROFILE', true],
    ['contactLookup', 'CONTACT_LOOKUP#email#a@b.c', 'CONTACT#c-1', true],
    ['allowlistIndex', 'PERSON#ALLOWLIST', 'INDEX', true],
    ['allowlistPerson', 'PERSON#ALLOWLIST', 'PERSON#p-1', true],
    ['calendar', 'CALCAL#cal', 'CALENDARS', true],
    ['discordChannel', 'CHANNEL#123456', 'METADATA', true],
    ['segment', 'CHANNEL#123456', 'SEGMENT#10#20', true],
    ['sessionJournal', 'SESSION_JOURNAL#s', 'anything', false],
    ['sessionResume', 'TASK_SESSION#t', 'TASK_SESSION#t', true],
    ['operationalState', 'OPERATIONAL_STATE#o', 'anything', false],
    ['outbox', 'OUTBOX#', 'anything', false],
    ['allowlistSaga', 'ALLOWLIST#SAGA', 'SAGA#s', true],
    ['approvedAction', 'APPROVAL#SAGA', 'SAGA#s', true],
    ['adminPing', 'APPROVAL#ADMIN_PING', 'SAGA#s', true],
    ['bskyRejection', 'BSKY#REJECTED', 'REJECTION#r', true],
];

const unknown: readonly [string, string][] = [
    // a pattern found in the middle of a key, not at its start
    ...known.map(([, PK, SK]): [string, string] => [`X${PK}`, SK]),
    ...known.filter(entry => entry[3]).map(([, PK, SK]): [string, string] => [PK, `X${SK}`]),
    // a pattern with text after a key that must end there
    ['PERSON#ALLOWLISTX', 'INDEX'],
    ['PERSON#ALLOWLIST', 'INDEXX'],
    ['PERSON#ALLOWLISTX', 'PERSON#p-1'],
    ['TAG#tag', 'META_COUNTX'],
    ['CONTACT#c-1', 'PROFILEX'],
    ['CALCAL#cal', 'CALENDARSX'],
    ['CHANNEL#123456', 'METADATAX'],
    ['ALLOWLIST#SAGAX', 'SAGA#s'],
    ['APPROVAL#SAGAX', 'SAGA#s'],
    ['APPROVAL#ADMIN_PINGX', 'SAGA#s'],
    ['BSKY#REJECTEDX', 'REJECTION#r'],
    ['CHANNEL#123456x', 'SEGMENT#10#20'],
    ['CHANNEL#12x34', 'SEGMENT#10#20'],
    ['CHANNEL#xyz', 'SEGMENT#10#20'],
    ['CHANNEL#', 'SEGMENT#10#20'],
    ['CHANNEL#123456', 'SEGMENT#10#20x'],
    ['CHANNEL#123456', 'SEGMENT#10x#20'],
    ['CHANNEL#123456', 'SEGMENT#10#'],
    ['CHANNEL#123456', 'SEGMENT##20'],
    ['CHANNEL#123456', 'SEGMENT#10'],
    // a key that needs text after its prefix
    ['DIR#', 'FILE#note.md'],
    ['DIR#a', 'FILE#note.md'],
    ['DIR#/a', 'FILE#'],
    ['TAG#', 'PATH#/a'],
    ['TAG#tag', 'PATH#/'],
    ['TAG#tag', 'PATH#a'],
    ['TAG#', 'META_COUNT'],
    ['CONTACT#', 'PROFILE'],
    ['CONTACT_LOOKUP#email#', 'CONTACT#c-1'],
    ['CONTACT_LOOKUP##a', 'CONTACT#c-1'],
    ['CONTACT_LOOKUP#email', 'CONTACT#c-1'],
    ['CONTACT_LOOKUP#email#a', 'CONTACT#'],
    ['PERSON#ALLOWLIST', 'PERSON#'],
    ['CALCAL#', 'CALENDARS'],
    ['CHANNEL#', 'METADATA'],
    ['SESSION_JOURNAL#', 'anything'],
    ['SESSION_JOURNAL#s', ''],
    ['TASK_SESSION#', 'TASK_SESSION#t'],
    ['TASK_SESSION#t', 'TASK_SESSION#'],
    ['OPERATIONAL_STATE#', 'anything'],
    ['OPERATIONAL_STATE#o', ''],
    ['OUTBOX#', ''],
    ['ALLOWLIST#SAGA', 'SAGA#'],
    ['APPROVAL#SAGA', 'SAGA#'],
    ['APPROVAL#ADMIN_PING', 'SAGA#'],
    ['BSKY#REJECTED', 'REJECTION#'],
    // pairs whose keys belong to different stores
    ['TAG#tag', 'FILE#note.md'],
    ['CONTACT#c-1', 'SAGA#s'],
    ['', ''],
];

describe('legacy key identification', () => {
    it.each(known)('names %s from its key pair', (store, PK, SK) => {
        expect(identify({ PK, SK })).toBe(store);
    });
    it('lets a sort key span lines wherever the pattern ends in a wildcard', () => {
        expect(identify({ PK: 'TAG#a\nb', SK: 'PATH#/c\nd' })).toBe('tagIndex');
        expect(identify({ PK: 'SESSION_JOURNAL#a', SK: '\n' })).toBe('sessionJournal');
        expect(identify({ PK: 'OPERATIONAL_STATE#a', SK: '\n' })).toBe('operationalState');
        expect(identify({ PK: 'OUTBOX#', SK: '\n' })).toBe('outbox');
    });
    it.each(unknown)('does not recognise %j / %j', (PK, SK) => {
        expect(identify({ PK, SK })).toBe('unknown');
    });
});
