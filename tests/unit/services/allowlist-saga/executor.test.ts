import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeAll, beforeEach, afterAll, afterEach, jest } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import type { AllowlistSagaBackend } from '@/services/allowlist-saga/backend';
import { AllowlistSagaExecutor } from '@/services/allowlist-saga/executor';
import {
    allowlistSagaSchema,
    type AllowlistSaga,
    type AllowlistSagaLookup,
    type PendingNameAllowlistSaga,
    type PendingReviewAllowlistSaga
} from '@/services/allowlist-saga/types';
import type { ContactBackend } from '@/storage/contacts/backend';
import type { Contact, PersonId } from '@/storage/contacts/types';
import { contactFingerprint } from '@/storage/contacts/utils';
import type { PersonAllowlist } from '@/storage/person-allowlist';

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

const SAGA_UUID = 'aaaaaaaa-1111-4222-8333-444444444444';
const ALICE_ID  = 'alice-smith' as PersonId;
/** What every saga here links. */
const ADDRESS = { platform: 'email', value: 'alice@example.com' } as const;

function makeContact(personId: PersonId, displayName: string): Contact {
    return {
        personId,
        displayName,
        identifiers: [{ platform: 'email', value: 'alice@example.com' }],
        createdAt:   '2026-01-01T00:00:00.000Z',
        updatedAt:   '2026-01-01T00:00:00.000Z',
    };
}

/** What a button carries under the card of this contact; by default the contact that the store mock has. */
function shown(personId: string, displayName = 'Stored Name'): string {
    return contactFingerprint(personId as PersonId, makeContact(personId as PersonId, displayName));
}

const SAGA_BASE = {
    id:              SAGA_UUID,
    platform:        'email',
    identifierValue: 'alice@example.com',
    addedBy:         'outbound-approval',
    createdAt:       '2026-01-01T00:00:00.000Z',
    updatedAt:       '2026-01-01T00:00:00.000Z',
} as const;

function makePendingName(overrides: { displayNameHint?: string } = {}): PendingNameAllowlistSaga {
    return { ...SAGA_BASE, state: 'pending_name', ...overrides };
}

/** Built through the schema so fuzzyMatches carry the PersonId brand, as get() returns them. */
function makeReview(fields: {
    fuzzyMatches:      string[]
    matchIndex?:       number
    adminDisplayName?: string
    displayNameHint?:  string
}): PendingReviewAllowlistSaga {
    return allowlistSagaSchema.parse({ ...SAGA_BASE, state: 'pending_review', matchIndex: 0, ...fields }) as PendingReviewAllowlistSaga;
}

function makeCompleted(resultPersonId: string): AllowlistSaga {
    return allowlistSagaSchema.parse({ ...SAGA_BASE, state: 'completed', resultPersonId });
}

function found(saga: AllowlistSaga): AllowlistSagaLookup {
    return { status: 'found', saga };
}

function controlledPromise(): { promise: Promise<void>, start: () => void, started: Promise<void>, resolve: () => void } {
    const gate = Promise.withResolvers<void>();
    const signal = Promise.withResolvers<void>();
    return { promise: gate.promise, start: () => signal.resolve(), started: signal.promise, resolve: () => gate.resolve() };
}

describe('AllowlistSagaExecutor', () => {
    /** Holds the transactions; the stores are mocks. */
    let db:                   Database;
    let contactBackend:       ContactBackend;
    let personAllowlist:      PersonAllowlist;
    let allowlistSagaBackend: AllowlistSagaBackend;
    let executor:             AllowlistSagaExecutor;

    beforeAll(() => {
        db = createTestDatabase();
    });

    beforeEach(() => {
        mockLogger.info.mockClear();
        contactBackend = {
            resolveIdentifier: jest.fn(async (): Promise<Contact[]> => []),
            resolveContacts:   jest.fn((): Contact[] => []),
            fuzzyLookup:       jest.fn(async (): Promise<Contact[]> => []),
            changeContact:     jest.fn(() => undefined),
            readContact:       jest.fn((personId: PersonId): Contact | undefined => makeContact(personId, 'Stored Name')),
            findOrCreate:      jest.fn((_platform: string, _value: string, displayName: string): Contact => makeContact(ALICE_ID, displayName)),
        } as unknown as ContactBackend;

        personAllowlist = {
            addPerson: jest.fn(async () => undefined),
            addMember: jest.fn(() => undefined),
        } as unknown as PersonAllowlist;

        allowlistSagaBackend = {
            create:        jest.fn(async () => undefined),
            get:           jest.fn((): AllowlistSagaLookup => ({ status: 'not_found' })),
            enterReview:   jest.fn(() => undefined),
            advanceCursor: jest.fn(() => undefined),
            complete:      jest.fn(() => undefined),
        } as unknown as AllowlistSagaBackend;

        executor = new AllowlistSagaExecutor({
            db,
            contactBackend,
            personAllowlist,
            allowlistSagaBackend,
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(() => {
        db.close();
    });

    describe('start()', () => {
        test('returns completed immediately when identifier resolves to existing contact', async () => {
            const alice = makeContact(ALICE_ID, 'Alice Smith');
            jest.spyOn(contactBackend, 'resolveIdentifier').mockResolvedValue([alice]);

            const result = await executor.start('email', 'alice@example.com');

            expect(result).toEqual({ action: 'completed', personId: ALICE_ID, displayName: 'Alice Smith' });
        });

        test('calls addPerson when identifier resolves to existing contact', async () => {
            const alice = makeContact(ALICE_ID, 'Alice Smith');
            jest.spyOn(contactBackend, 'resolveIdentifier').mockResolvedValue([alice]);

            await executor.start('email', 'alice@example.com', undefined, 'my-trigger');

            expect(personAllowlist.addPerson).toHaveBeenCalledWith(ALICE_ID, { addedBy: 'my-trigger' });
        });

        test('uses outbound-approval as default addedBy when not provided', async () => {
            const alice = makeContact(ALICE_ID, 'Alice Smith');
            jest.spyOn(contactBackend, 'resolveIdentifier').mockResolvedValue([alice]);

            await executor.start('email', 'alice@example.com');

            expect(personAllowlist.addPerson).toHaveBeenCalledWith(ALICE_ID, { addedBy: 'outbound-approval' });
        });

        test('creates saga with pending_name state when no contact found', async () => {
            jest.spyOn(contactBackend, 'resolveIdentifier').mockResolvedValue([]);

            await executor.start('email', 'alice@example.com', 'Alice');

            expect(allowlistSagaBackend.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    state:           'pending_name',
                    platform:        'email',
                    identifierValue: 'alice@example.com',
                    displayNameHint: 'Alice',
                    addedBy:         'outbound-approval',
                })
            );
            const created = (allowlistSagaBackend.create as ReturnType<typeof jest.fn>).mock.calls[0]?.[0] as AllowlistSaga;
            expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            expect(created.updatedAt).toBe(created.createdAt);
        });

        test('returns need_name with sagaId and hint when no contact found', async () => {
            jest.spyOn(contactBackend, 'resolveIdentifier').mockResolvedValue([]);

            const result = await executor.start('email', 'alice@example.com', 'Alice');

            expect(result.action).toBe('need_name');
            if(result.action === 'need_name') {
                expect(result.hint).toBe('Alice');
                expect(result.sagaId).toMatch(/^[0-9a-f-]{36}$/);
            }
        });

        test('rejects a sparse identifier match array with the persisted-data invariant', async () => {
            const sparseMatches: Contact[] = [];
            sparseMatches.length = 1;
            jest.spyOn(contactBackend, 'resolveIdentifier').mockResolvedValue(sparseMatches);

            await expect(executor.start('email', 'alice@example.com')).rejects.toMatchObject({
                context: {
                    location:  'start',
                    invariant: 'matches[0] undefined despite matches.length > 0',
                },
            });
        });
    });

    describe('unavailable interactions', () => {
        const steps = {
            submitName:   (e: AllowlistSagaExecutor) => e.submitName(SAGA_UUID, 'Alice'),
            confirmMatch: (e: AllowlistSagaExecutor) => e.confirmMatch(SAGA_UUID, shown('alice-a')),
            skipMatch:    (e: AllowlistSagaExecutor) => e.skipMatch(SAGA_UUID, shown('alice-a')),
            createNew:    (e: AllowlistSagaExecutor) => e.createNew(SAGA_UUID),
        } as const;
        const allSteps = Object.keys(steps) as (keyof typeof steps)[];

        function expectNoStepEffects(): void {
            expect(allowlistSagaBackend.enterReview).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.advanceCursor).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.complete).not.toHaveBeenCalled();
            expect(contactBackend.fuzzyLookup).not.toHaveBeenCalled();
            expect(contactBackend.changeContact).not.toHaveBeenCalled();
            expect(contactBackend.findOrCreate).not.toHaveBeenCalled();
            expect(personAllowlist.addMember).not.toHaveBeenCalled();
        }

        test.each(allSteps)('%s reports a missing saga as not_found', async (step) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue({ status: 'not_found' });

            expect(await steps[step](executor)).toEqual({ action: 'unavailable', reason: 'not_found' });
            expect(allowlistSagaBackend.get).toHaveBeenCalledWith(SAGA_UUID);
            expectNoStepEffects();
        });

        test.each(allSteps)('%s reports an unparseable saga row as invalid_step_data', async (step) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue({ status: 'invalid' });

            expect(await steps[step](executor)).toEqual({ action: 'unavailable', reason: 'invalid_step_data' });
            expectNoStepEffects();
        });

        test.each(allSteps)('%s reports a completed saga as already_completed with the contact display name', async (step) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makeCompleted('bob-jones')));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(makeContact('bob-jones' as PersonId, 'Bob Jones'));

            expect(await steps[step](executor)).toEqual({
                action:      'unavailable',
                reason:      'already_completed',
                personId:    'bob-jones' as PersonId,
                displayName: 'Bob Jones',
            });
            expect(contactBackend.readContact).toHaveBeenCalledWith('bob-jones');
            expectNoStepEffects();
        });

        test.each(allSteps)('%s falls back to the personId for an already_completed saga whose contact is gone', async (step) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makeCompleted('bob-jones')));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(undefined);

            expect(await steps[step](executor)).toEqual({
                action:      'unavailable',
                reason:      'already_completed',
                personId:    'bob-jones' as PersonId,
                displayName: 'bob-jones',
            });
        });

        test.each(allSteps)('%s reports an already_completed saga whose contact has an empty display name with that empty name', async (step) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makeCompleted('bob-jones')));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(makeContact('bob-jones' as PersonId, ''));

            expect(await steps[step](executor)).toEqual({
                action:      'unavailable',
                reason:      'already_completed',
                personId:    'bob-jones' as PersonId,
                displayName: '',
            });
        });

        test.each([
            ['confirmMatch', makePendingName()],
            ['skipMatch', makePendingName()],
        ] as const)('%s reports a saga in another open state as wrong_state', async (step, saga) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            expect(await steps[step](executor)).toEqual({ action: 'unavailable', reason: 'wrong_state' });
            expectNoStepEffects();
        });
    });

    describe('submitName()', () => {
        test('creates contact and completes when no fuzzy matches', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makePendingName()));
            jest.spyOn(contactBackend, 'fuzzyLookup').mockResolvedValue([]);

            expect(await executor.submitName(SAGA_UUID, 'Alice Smith')).toEqual({ action: 'completed', personId: ALICE_ID, displayName: 'Alice Smith' });

            expect(contactBackend.findOrCreate).toHaveBeenCalledWith('email', 'alice@example.com', 'Alice Smith');
            expect(allowlistSagaBackend.enterReview).not.toHaveBeenCalled();
        });

        test('returns the current match of a review that has already started, and does not apply the name again', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makeReview({ fuzzyMatches: ['alice-a', 'alice-b', 'alice-c'], matchIndex: 1 })));

            expect(await executor.submitName(SAGA_UUID, 'Bob')).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'alice-b' as PersonId });

            expect(contactBackend.fuzzyLookup).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.enterReview).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.complete).not.toHaveBeenCalled();
        });

        test('reports a started review whose cursor is outside the candidate list as invalid_step_data', async () => {
            // Bypasses the schema, which rejects this cursor on read and write.
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found({ ...makeReview({ fuzzyMatches: ['alice-a'] }), matchIndex: 1 }));

            expect(await executor.submitName(SAGA_UUID, 'Bob')).toEqual({ action: 'unavailable', reason: 'invalid_step_data' });
        });

        test('enters pending_review with every fuzzy match when fuzzy matches found', async () => {
            const saga = makePendingName();
            const bob = makeContact('bob-jones' as PersonId, 'Bob Jones');
            const bobby = makeContact('bobby-jones' as PersonId, 'Bobby Jones');
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(contactBackend, 'fuzzyLookup').mockResolvedValue([bob, bobby]);

            await executor.submitName(SAGA_UUID, 'Bob');

            expect(contactBackend.fuzzyLookup).toHaveBeenCalledWith('Bob');
            expect(allowlistSagaBackend.enterReview).toHaveBeenCalledWith(saga, {
                adminDisplayName: 'Bob',
                fuzzyMatches:     ['bob-jones', 'bobby-jones'],
            });
        });

        test('looks up and records the name exactly as given, without trimming it', async () => {
            const saga = makePendingName();
            const bob = makeContact('bob-jones' as PersonId, 'Bob Jones');
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(contactBackend, 'fuzzyLookup').mockResolvedValue([bob]);

            await executor.submitName(SAGA_UUID, '  Bob  ');

            expect(contactBackend.fuzzyLookup).toHaveBeenCalledWith('  Bob  ');
            expect(allowlistSagaBackend.enterReview).toHaveBeenCalledWith(saga, {
                adminDisplayName: '  Bob  ',
                fuzzyMatches:     ['bob-jones'],
            });
        });

        test('offers the first of several fuzzy matches for review, not the last', async () => {
            const bob = makeContact('bob-jones' as PersonId, 'Bob Jones');
            const bobby = makeContact('bobby-jones' as PersonId, 'Bobby Jones');
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makePendingName()));
            jest.spyOn(contactBackend, 'fuzzyLookup').mockResolvedValue([bob, bobby]);

            expect(await executor.submitName(SAGA_UUID, 'Bob')).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'bob-jones' as PersonId });
        });

        test('returns review_match with first match when fuzzy matches found', async () => {
            const bob = makeContact('bob-jones' as PersonId, 'Bob Jones');
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makePendingName()));
            jest.spyOn(contactBackend, 'fuzzyLookup').mockResolvedValue([bob]);

            const result = await executor.submitName(SAGA_UUID, 'Bob');

            expect(result).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'bob-jones' as PersonId });
        });

        test('rejects a sparse fuzzy-match result array with the persisted-data invariant', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(makePendingName()));
            const sparseMatches: Contact[] = [];
            sparseMatches.length = 1;
            jest.spyOn(contactBackend, 'fuzzyLookup').mockResolvedValue(sparseMatches);

            await expect(executor.submitName(SAGA_UUID, 'Bob')).rejects.toMatchObject({
                context: {
                    location:  'submitName',
                    invariant: 'fuzzyMatches[0] undefined despite matches.length > 0',
                },
            });
            expect(allowlistSagaBackend.enterReview).not.toHaveBeenCalled();
        });
    });

    describe('confirmMatch()', () => {
        const reviewSaga = makeReview({ adminDisplayName: 'Bob', fuzzyMatches: ['bob-jones'] });

        test('adds identifier to matched contact', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(reviewSaga));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(makeContact('bob-jones' as PersonId, 'Bob Jones'));

            await executor.confirmMatch(SAGA_UUID, shown('bob-jones', 'Bob Jones'));

            expect(contactBackend.readContact).toHaveBeenCalledWith('bob-jones');
            expect(contactBackend.changeContact).toHaveBeenCalledWith('bob-jones', { addIdentifiers: [{ platform: 'email', value: 'alice@example.com' }] });
        });

        test('adds person to allowlist', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(reviewSaga));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(makeContact('bob-jones' as PersonId, 'Bob Jones'));

            await executor.confirmMatch(SAGA_UUID, shown('bob-jones', 'Bob Jones'));

            expect(personAllowlist.addMember).toHaveBeenCalledWith('bob-jones', { addedBy: 'outbound-approval' });
        });

        test('confirms the candidate under the persisted review cursor', async () => {
            const saga = makeReview({ fuzzyMatches: ['bob-jones', 'bobby-jones'], matchIndex: 1 });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(makeContact('bobby-jones' as PersonId, 'Bobby Jones'));

            const result = await executor.confirmMatch(SAGA_UUID, shown('bobby-jones', 'Bobby Jones'));

            expect(result).toEqual({ action: 'completed', personId: 'bobby-jones' as PersonId, displayName: 'Bobby Jones' });
            expect(allowlistSagaBackend.complete).toHaveBeenCalledWith(saga, 'bobby-jones');
        });

        test('returns completed with correct personId and displayName', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(reviewSaga));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(makeContact('bob-jones' as PersonId, 'Bob Jones'));

            const result = await executor.confirmMatch(SAGA_UUID, shown('bob-jones', 'Bob Jones'));

            expect(result).toEqual({
                action:      'completed',
                personId:    'bob-jones' as PersonId,
                displayName: 'Bob Jones',
            });
        });

        test('reports a review cursor outside the candidate list as invalid_step_data without side effects', async () => {
            // Bypasses the schema, which rejects this cursor on read and write.
            const saga: PendingReviewAllowlistSaga = { ...reviewSaga, matchIndex: 4 };
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.confirmMatch(SAGA_UUID, shown('bob-jones'));

            expect(result).toEqual({ action: 'unavailable', reason: 'invalid_step_data' });
            expect(contactBackend.changeContact).not.toHaveBeenCalled();
            expect(personAllowlist.addMember).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.complete).not.toHaveBeenCalled();
        });

        test('persists resultPersonId through the complete transition', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(reviewSaga));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(makeContact('bob-jones' as PersonId, 'Bob Jones'));

            await executor.confirmMatch(SAGA_UUID, shown('bob-jones', 'Bob Jones'));

            expect(allowlistSagaBackend.complete).toHaveBeenCalledWith(reviewSaga, 'bob-jones');
        });
    });

    describe('skipMatch()', () => {
        test('shows next match when more available', async () => {
            const saga = makeReview({ adminDisplayName: 'Alice', fuzzyMatches: ['alice-a', 'alice-b'] });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.skipMatch(SAGA_UUID, shown('alice-a'));

            expect(allowlistSagaBackend.advanceCursor).toHaveBeenCalledWith(saga, 1);
            expect(result).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'alice-b' as PersonId });
        });

        test('creates new contact when no more matches', async () => {
            const saga = makeReview({ adminDisplayName: 'Alice Smith', fuzzyMatches: ['alice-a'] });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.skipMatch(SAGA_UUID, shown('alice-a'));

            expect(result.action).toBe('completed');
            expect(allowlistSagaBackend.advanceCursor).not.toHaveBeenCalled();
        });

        test.each([
            ['display-name hint', { displayNameHint: 'Alice Hint' }, 'Alice Hint'],
            ['identifier value', {}, 'alice@example.com'],
        ] as const)('uses the %s for an accepted review row without an admin display name', async (_label, optionalNames, expectedName) => {
            const persisted = makeReview({
                fuzzyMatches: ['alice-a'],
                matchIndex:   0,
                ...optionalNames,
            });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(persisted));

            const result = await executor.skipMatch(SAGA_UUID, shown('alice-a'));

            expect(contactBackend.findOrCreate).toHaveBeenCalledWith('email', 'alice@example.com', expectedName);
            expect(result).toEqual(expect.objectContaining({ action: 'completed', displayName: expectedName }));
            expect(allowlistSagaBackend.complete).toHaveBeenCalledWith(persisted, ALICE_ID);
        });

        test('prefers the admin display name over the caller-supplied hint when no more matches', async () => {
            const saga = makeReview({
                adminDisplayName: 'Alice Smith',
                displayNameHint:  'Alice Hint',
                fuzzyMatches:     ['alice-a'],
                matchIndex:       0,
            });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.skipMatch(SAGA_UUID, shown('alice-a'));

            expect(contactBackend.findOrCreate).toHaveBeenCalledWith('email', 'alice@example.com', 'Alice Smith');
            expect(result).toEqual(expect.objectContaining({ action: 'completed', displayName: 'Alice Smith' }));
        });
    });

    describe('a click on a card that did not show the current contact', () => {
        const saga = makeReview({ adminDisplayName: 'Alice', fuzzyMatches: ['alice-a', 'alice-b', 'alice-c'], matchIndex: 1 });

        function expectNothingChanged(): void {
            expect(contactBackend.changeContact).not.toHaveBeenCalled();
            expect(contactBackend.findOrCreate).not.toHaveBeenCalled();
            expect(personAllowlist.addMember).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.advanceCursor).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.complete).not.toHaveBeenCalled();
        }

        test.each([
            ['confirmMatch', 'an earlier person', shown('alice-a')],
            ['confirmMatch', 'a later person', shown('alice-c')],
            ['confirmMatch', 'the person before a change', shown('alice-b', 'Old Name')],
            ['confirmMatch', 'a person who was not found then', contactFingerprint('alice-b' as PersonId, undefined)],
            ['confirmMatch', 'nobody that the button names', undefined],
            ['skipMatch', 'an earlier person', shown('alice-a')],
            ['skipMatch', 'a later person', shown('alice-c')],
            ['skipMatch', 'the person before a change', shown('alice-b', 'Old Name')],
            ['skipMatch', 'a person who was not found then', contactFingerprint('alice-b' as PersonId, undefined)],
            ['skipMatch', 'nobody that the button names', undefined],
        ] as const)('%s for %s is refused with the person now under review', async (step, _shown, fingerprint) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            expect(await executor[step](SAGA_UUID, fingerprint)).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'alice-b' as PersonId, refused: 'moved_on' });
            expectNothingChanged();
        });

        test('a contact that is gone can be skipped but not confirmed', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(contactBackend, 'readContact').mockReturnValue(undefined);
            const notFound = contactFingerprint('alice-b' as PersonId, undefined);

            expect(await executor.confirmMatch(SAGA_UUID, notFound)).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'alice-b' as PersonId, refused: 'moved_on' });
            expectNothingChanged();

            expect(await executor.skipMatch(SAGA_UUID, notFound)).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'alice-c' as PersonId });
        });

        test('skipMatch for the person under review goes on to the next one', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            expect(await executor.skipMatch(SAGA_UUID, shown('alice-b'))).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'alice-c' as PersonId });
            expect(allowlistSagaBackend.advanceCursor).toHaveBeenCalledWith(saga, 2);
        });

        test('skipMatch reports a review cursor outside the candidate list as invalid_step_data without side effects', async () => {
            // Bypasses the schema, which rejects this cursor on read and write.
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found({ ...saga, matchIndex: 3 }));

            expect(await executor.skipMatch(SAGA_UUID, shown('alice-b'))).toEqual({ action: 'unavailable', reason: 'invalid_step_data' });
            expectNothingChanged();
        });
    });

    // The integration test allowlist-to-send shows on the real store what the admin gets to see.
    describe('an address that belongs to other people by now', () => {
        const review = makeReview({ adminDisplayName: 'Alice', displayNameHint: 'Hint', fuzzyMatches: ['alice-a'] });
        const decisions = [
            ['submitName', makePendingName({ displayNameHint: 'Hint' }), 'Typed', (e: AllowlistSagaExecutor) => e.submitName(SAGA_UUID, 'Typed')],
            ['confirmMatch', review, 'Alice', (e: AllowlistSagaExecutor) => e.confirmMatch(SAGA_UUID, shown('alice-a'))],
            ['skipMatch', review, 'Alice', (e: AllowlistSagaExecutor) => e.skipMatch(SAGA_UUID, shown('alice-a'))],
            ['createNew', review, 'Alice', (e: AllowlistSagaExecutor) => e.createNew(SAGA_UUID)],
            ['createNew', makePendingName({ displayNameHint: 'Hint' }), 'Hint', (e: AllowlistSagaExecutor) => e.createNew(SAGA_UUID)],
        ] as const;

        test.each(decisions)('%s of %p adds nobody and asks about them, keeping the name', async (_step, saga, adminDisplayName, decide) => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(contactBackend, 'resolveContacts').mockImplementation(() => {
                expect(db.inTransaction).toBe(true);
                return [makeContact('bob' as PersonId, 'Bob'), makeContact('carol' as PersonId, 'Carol')];
            });

            expect(await decide(executor)).toEqual({ action: 'review_match', sagaId: SAGA_UUID, address: ADDRESS, matchPersonId: 'bob' as PersonId, refused: 'address_taken' });

            expect(contactBackend.resolveContacts).toHaveBeenCalledWith('email', 'alice@example.com');
            expect(allowlistSagaBackend.enterReview).toHaveBeenCalledWith(saga, { adminDisplayName, fuzzyMatches: ['bob', 'carol'] });
            expect(contactBackend.changeContact).not.toHaveBeenCalled();
            expect(contactBackend.findOrCreate).not.toHaveBeenCalled();
            expect(personAllowlist.addMember).not.toHaveBeenCalled();
            expect(allowlistSagaBackend.complete).not.toHaveBeenCalled();
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        test('confirmMatch of any of them completes', async () => {
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(review));
            jest.spyOn(contactBackend, 'resolveContacts').mockReturnValue([makeContact('aaron' as PersonId, 'Aaron'), makeContact('alice-a' as PersonId, 'Alice')]);

            expect(await executor.confirmMatch(SAGA_UUID, shown('alice-a'))).toMatchObject({ action: 'completed', personId: 'alice-a' as PersonId });
            expect(allowlistSagaBackend.enterReview).not.toHaveBeenCalled();
        });
    });

    // The integration test allowlist-to-send shows on the real store that a failure changes nothing.
    describe('a decision is one transaction', () => {
        const review = makeReview({ fuzzyMatches: ['alice-a'] });
        const decisions = [
            ['submitName', makePendingName(), (e: AllowlistSagaExecutor) => e.submitName(SAGA_UUID, 'Alice')],
            ['confirmMatch', review, (e: AllowlistSagaExecutor) => e.confirmMatch(SAGA_UUID, shown('alice-a'))],
            ['skipMatch', review, (e: AllowlistSagaExecutor) => e.skipMatch(SAGA_UUID, shown('alice-a'))],
            ['createNew', review, (e: AllowlistSagaExecutor) => e.createNew(SAGA_UUID)],
        ] as const;

        test.each(decisions)('%s writes everything inside it, and logs the new member after it', async (step, saga, decide) => {
            const writes: [string, boolean][] = [];
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(contactBackend, 'changeContact').mockImplementation(() => void writes.push(['contact', db.inTransaction]));
            jest.spyOn(contactBackend, 'findOrCreate').mockImplementation(() => {
                writes.push(['contact', db.inTransaction]);
                return makeContact('alice-a' as PersonId, 'Alice');
            });
            jest.spyOn(personAllowlist, 'addMember').mockImplementation(() => void writes.push(['member', db.inTransaction]));
            jest.spyOn(allowlistSagaBackend, 'complete').mockImplementation(() => void writes.push(['saga', db.inTransaction]));
            mockLogger.info.mockImplementationOnce(() => {
                writes.push(['log', db.inTransaction]);
                return mockLogger;
            });

            expect(await decide(executor)).toEqual({ action: 'completed', personId: 'alice-a' as PersonId, displayName: step === 'confirmMatch' ? 'Stored Name' : 'Alice' });

            expect(writes).toEqual([['contact', true], ['member', true], ['saga', true], ['log', false]]);
        });

        test.each(decisions)('%s logs no new member when it fails', async (_step, saga, decide) => {
            const failure = new Error('database is locked');
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(allowlistSagaBackend, 'complete').mockImplementation(() => {
                throw failure;
            });

            await expect(decide(executor)).rejects.toBe(failure);

            expect(db.inTransaction).toBe(false);
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        test('the log names the new member, and only a completed decision writes one', async () => {
            const saga = makeReview({ fuzzyMatches: ['alice-a', 'alice-b'] });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            await executor.skipMatch(SAGA_UUID, shown('alice-a'));
            expect(mockLogger.info).not.toHaveBeenCalled();

            await executor.confirmMatch(SAGA_UUID, shown('alice-a'));
            expect(mockLogger.info.mock.calls).toEqual([[{ personId: 'alice-a', msg: 'Allowlist saga: person added to the allowlist' }]]);
        });

        test('reads the review inside it, so no other click can move it on in between', async () => {
            const reads: boolean[] = [];
            jest.spyOn(allowlistSagaBackend, 'get').mockImplementation(() => {
                reads.push(db.inTransaction);
                return found(review);
            });

            await executor.confirmMatch(SAGA_UUID, shown('alice-a'));
            await executor.skipMatch(SAGA_UUID, shown('alice-a'));
            await executor.createNew(SAGA_UUID);

            expect(reads).toEqual([true, true, true]);
        });
    });

    describe('createNew()', () => {
        test('creates new contact and completes', async () => {
            const saga = makeReview({ adminDisplayName: 'Alice Smith', fuzzyMatches: ['some-match'] });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.createNew(SAGA_UUID);

            expect(result.action).toBe('completed');
            expect(contactBackend.findOrCreate).toHaveBeenCalledTimes(1);
            expect(personAllowlist.addMember).toHaveBeenCalledWith(ALICE_ID, { addedBy: 'outbound-approval' });
            expect(allowlistSagaBackend.complete).toHaveBeenCalledWith(saga, ALICE_ID);
        });

        test('uses the person id and the name of the contact that findOrCreate settled on', async () => {
            const saga = makePendingName({ displayNameHint: 'Alice Smith' });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));
            jest.spyOn(contactBackend, 'findOrCreate').mockReturnValue(makeContact('alice-smith-2' as PersonId, 'Alice S.'));

            const result = await executor.createNew(SAGA_UUID);

            expect(result).toEqual({ action: 'completed', personId: 'alice-smith-2' as PersonId, displayName: 'Alice S.' });
            expect(personAllowlist.addMember).toHaveBeenCalledWith('alice-smith-2', { addedBy: 'outbound-approval' });
            expect(allowlistSagaBackend.complete).toHaveBeenCalledWith(saga, 'alice-smith-2');
        });

        test('uses adminDisplayName when available', async () => {
            const saga = makeReview({
                adminDisplayName: 'Alice Smith',
                displayNameHint:  'A. Smith',
                fuzzyMatches:     ['x'],
            });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            await executor.createNew(SAGA_UUID);

            // saga completes successfully with admin-provided display name
            expect(contactBackend.findOrCreate).toHaveBeenCalledWith('email', 'alice@example.com', 'Alice Smith');
            expect(allowlistSagaBackend.complete).toHaveBeenCalledWith(saga, ALICE_ID);
        });

        test('falls back to identifierValue when no name available', async () => {
            const saga = makeReview({ fuzzyMatches: ['x'] });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.createNew(SAGA_UUID);

            expect(result).toEqual({ action: 'completed', personId: ALICE_ID, displayName: 'alice@example.com' });
            expect(contactBackend.findOrCreate).toHaveBeenCalledWith('email', 'alice@example.com', 'alice@example.com');
        });

        test('creates contact and completes when in pending_name state', async () => {
            const saga = makePendingName({ displayNameHint: 'Alice Smith' });
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.createNew(SAGA_UUID);

            expect(result.action).toBe('completed');
            expect(allowlistSagaBackend.complete).toHaveBeenCalledWith(saga, ALICE_ID);
        });

        test('ignores a stray admin display name on a pending_name saga', async () => {
            // Bypasses the schema: only a pending_review saga may carry adminDisplayName.
            const saga = { ...makePendingName({ displayNameHint: 'Alice Smith' }), adminDisplayName: 'Stray' } as PendingNameAllowlistSaga;
            jest.spyOn(allowlistSagaBackend, 'get').mockReturnValue(found(saga));

            const result = await executor.createNew(SAGA_UUID);

            expect(contactBackend.findOrCreate).toHaveBeenCalledWith('email', 'alice@example.com', 'Alice Smith');
            expect(result).toEqual({ action: 'completed', personId: ALICE_ID, displayName: 'Alice Smith' });
        });
    });

    describe('public completion boundaries', () => {
        test.each([
            ['the allowlist write for an existing contact', [makeContact(ALICE_ID, 'Alice Smith')]],
            ['the new saga', []],
        ])('start waits for %s', async (_name, matches) => {
            const gate = controlledPromise();
            jest.spyOn(contactBackend, 'resolveIdentifier').mockResolvedValue(matches);
            const write = matches.length > 0 ? personAllowlist.addPerson : allowlistSagaBackend.create;
            (write as ReturnType<typeof jest.fn>).mockImplementation(() => {
                gate.start();
                return gate.promise;
            });

            const completion = executor.start('email', 'alice@example.com');
            let completed = false;
            const observed = completion.finally(() => {
                completed = true;
            });
            try {
                await gate.started;
                await drainMicrotasks();
                expect(completed).toBe(false);
            } finally {
                gate.resolve();
                await observed;
            }
        });
    });
});
