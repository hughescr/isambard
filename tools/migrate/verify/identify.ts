import { adminPing } from './admin-ping';
import { allowlistPerson } from './allowlist-person';
import { allowlistSaga } from './allowlist-saga';
import { approvedAction } from './approved-action';
import { bskyRejection } from './bsky-rejection';
import { calendar } from './calendar';
import { contact } from './contact';
import { discordChannel } from './discord-channel';
import { memory } from './memory';
import type { Expectation, Keys, Source } from './model';
import { operationalState } from './operational-state';
import { sessionJournal } from './session-journal';
import { sessionResume } from './session-resume';
import type { Store } from './tables';

export const projections = { memory, contact, allowlistPerson, calendar, discordChannel, sessionJournal, sessionResume, operationalState, allowlistSaga, approvedAction, adminPing, bskyRejection } satisfies Partial<Record<Store, (row: Source) => Expectation>>;

// Match both physical keys except for outbox partitions, which must be empty at cutover.
// An unfamiliar item in any other known partition is not a derived row.
const identities: readonly [Store, RegExp, RegExp][] = [
    ['memory', /^DIR#\//u, /^FILE#./su],
    ['tagIndex', /^TAG#./su, /^PATH#\/./su],
    ['tagCounter', /^TAG#./su, /^META_COUNT$/u],
    ['contact', /^CONTACT#./su, /^PROFILE$/u],
    ['contactLookup', /^CONTACT_LOOKUP#[^#]+#./su, /^CONTACT#./su],
    ['allowlistIndex', /^PERSON#ALLOWLIST$/u, /^INDEX$/u],
    ['allowlistPerson', /^PERSON#ALLOWLIST$/u, /^PERSON#./su],
    ['calendar', /^CALCAL#./su, /^CALENDARS$/u],
    ['discordChannel', /^CHANNEL#./su, /^METADATA$/u],
    ['segment', /^CHANNEL#\d+$/u, /^SEGMENT#\d+#\d+$/u],
    ['sessionJournal', /^SESSION_JOURNAL#./su, /./su],
    ['sessionResume', /^TASK_SESSION#./su, /^TASK_SESSION#./su],
    ['operationalState', /^OPERATIONAL_STATE#./su, /./su],
    ['outbox', /^OUTBOX#/u, /./su],
    ['allowlistSaga', /^ALLOWLIST#SAGA$/u, /^SAGA#./su],
    ['approvedAction', /^APPROVAL#SAGA$/u, /^SAGA#./su],
    ['adminPing', /^APPROVAL#ADMIN_PING$/u, /^SAGA#./su],
    ['bskyRejection', /^BSKY#REJECTED$/u, /^REJECTION#./su],
];

export function identify({ PK, SK }: Keys): Store {
    return identities.find(([, pk, sk]) => pk.test(PK) && sk.test(SK))?.[0] ?? 'unknown';
}
