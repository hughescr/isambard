import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import type { AllowlistSagaBackend } from './backend';
import type {
    AllowlistSaga,
    AllowlistSagaPlatform,
    OpenAllowlistSaga,
    PendingNameAllowlistSaga
} from './types';
import { InvariantViolationError } from '@/errors';
import {
    contactFingerprint,
    immediateTransaction,
    type Contact,
    type ContactBackend,
    type ContactIdentifier,
    type PersonId,
    type PersonAllowlist
} from '@/storage';

interface AllowlistSagaExecutorDeps {
    /** The open database that holds the three stores below. */
    db:                   Database
    contactBackend:       ContactBackend
    personAllowlist:      PersonAllowlist
    allowlistSagaBackend: AllowlistSagaBackend
}

/**
 * A step was invoked on a saga it can no longer advance: the row is gone, unparseable,
 * in a state the step does not accept, or already completed (carrying the person whom the
 * saga added, who may be off the allowlist again by now).
 */
export type SagaUnavailableResult
    = | { action: 'unavailable', reason: 'not_found' | 'wrong_state' | 'invalid_step_data' }
      | { action: 'unavailable', reason: 'already_completed', personId: PersonId, displayName: string };

/**
 * A person to show to the admin, with the address that a "yes" links to them. The buttons under them
 * carry the {@link contactFingerprint} of the contact that is shown.
 */
interface SagaReviewResult {
    action:        'review_match'
    sagaId:        string
    address:       ContactIdentifier
    matchPersonId: PersonId
    /**
     * Why the decision was refused; it changed no contact and allowlisted nobody. `moved_on`: the
     * click was made on a card that showed another person, or this person before a change.
     * `address_taken`: the address belongs to this person, whom the card did not show, or whom the
     * admin just declined.
     */
    refused?:      'moved_on' | 'address_taken'
}

/** Result of a saga step — tells the caller what UI action to take */
export type SagaStepResult
    = | { action: 'completed', personId: PersonId, displayName: string }
      | { action: 'need_name', sagaId: string, hint?: string }
      | SagaReviewResult
      | SagaUnavailableResult;

/** Results returned after the initial saga start, suitable for rendering in an existing interaction. */
export type SagaInteractionResult = Exclude<SagaStepResult, { action: 'need_name' }>;

type OpenSagaState = OpenAllowlistSaga['state'];
type SagaInState<S extends AllowlistSaga['state']> = Extract<AllowlistSaga, { state: S }>;
type LoadedSaga<S extends OpenSagaState> = { saga: SagaInState<S> } | { unavailable: SagaUnavailableResult };

/** The question whether the address of `saga` belongs to this person. */
function askAbout(saga: OpenAllowlistSaga, matchPersonId: PersonId): SagaReviewResult {
    return { action: 'review_match', sagaId: saga.id, address: { platform: saga.platform, value: saga.identifierValue }, matchPersonId };
}

/** The name for a new contact: the one that the admin gave, else the best one known. */
function newContactName(saga: OpenAllowlistSaga): string {
    const adminDisplayName = saga.state === 'pending_review' ? saga.adminDisplayName : undefined;
    return adminDisplayName ?? saga.displayNameHint ?? saga.identifierValue;
}

function isInState<S extends AllowlistSaga['state']>(saga: AllowlistSaga, states: readonly S[]): saga is SagaInState<S> {
    return (states as readonly AllowlistSaga['state'][]).includes(saga.state);
}

export class AllowlistSagaExecutor {
    constructor(private readonly deps: AllowlistSagaExecutorDeps) {}

    /**
     * Start a new allowlist saga for a given identifier.
     * If the identifier already belongs to a known contact, immediately completes.
     * Otherwise, creates a saga in 'pending_name' state.
     */
    async start(
        platform: AllowlistSagaPlatform,
        identifierValue: string,
        displayNameHint?: string,
        addedBy?: string
    ): Promise<SagaStepResult> {
        // Step 1: Check if identifier already resolves to a contact
        const matches = await this.deps.contactBackend.resolveIdentifier(platform, identifierValue);
        if(matches.length > 0) {
            const firstMatch = matches[0];
            if(firstMatch === undefined) {
                throw new InvariantViolationError('start', 'matches[0] undefined despite matches.length > 0');
            }
            const { personId, displayName } = firstMatch;
            await this.deps.personAllowlist.addPerson(personId, { addedBy: addedBy ?? 'outbound-approval' });
            return { action: 'completed', personId, displayName };
        }

        // Step 2: Create saga in pending_name state
        const now = new Date().toISOString();
        const saga: PendingNameAllowlistSaga = {
            id:        crypto.randomUUID(),
            state:     'pending_name',
            platform,
            identifierValue,
            displayNameHint,
            addedBy:   addedBy ?? 'outbound-approval',
            createdAt: now,
            updatedAt: now,
        };
        await this.deps.allowlistSagaBackend.create(saga);
        return { action: 'need_name', sagaId: saga.id, hint: displayNameHint };
    }

    /**
     * Handle admin providing a display name.
     * Performs fuzzy match against existing contacts. When a review has already started (its first
     * card may never have been shown), the name given then stands and the current match is returned.
     */
    async submitName(sagaId: string, displayName: string): Promise<SagaInteractionResult> {
        const loaded = this.loadOpen(sagaId, ['pending_name', 'pending_review']);
        if('unavailable' in loaded) {
            return loaded.unavailable;
        }
        const { saga } = loaded;
        if(saga.state === 'pending_review') {
            return this.currentMatch(saga);
        }

        // Fuzzy match
        const matches = await this.deps.contactBackend.fuzzyLookup(displayName);

        if(matches.length === 0) {
            // No matches — create contact and complete
            return this.decide(() => this.createAndComplete(saga, displayName));
        }

        // Has matches — enter review state
        const firstMatch = matches[0];
        if(firstMatch === undefined) {
            throw new InvariantViolationError('submitName', 'fuzzyMatches[0] undefined despite matches.length > 0');
        }
        this.deps.allowlistSagaBackend.enterReview(saga, {
            adminDisplayName: displayName,
            fuzzyMatches:     matches.map(c => c.personId),
        });
        return askAbout(saga, firstMatch.personId);
    }

    /**
     * Admin confirms a fuzzy match — link identifier to existing contact and complete, unless the
     * identifier belongs to somebody else by now.
     *
     * @param shown the {@link contactFingerprint} on the clicked button
     */
    async confirmMatch(sagaId: string, shown: string | undefined): Promise<SagaInteractionResult> {
        return this.decide(() => {
            const review = this.loadReview(sagaId, shown);
            if('instead' in review) {
                return review.instead;
            }
            const { saga, current, contact } = review;
            if(contact === undefined) {
                // The card said that the contact was not found.
                return { ...current, refused: 'moved_on' };
            }
            const { personId, displayName } = contact;
            const refused = this.refuseTakenAddress(saga, newContactName(saga), personId);
            if(refused) {
                return refused;
            }
            this.deps.contactBackend.changeContact(personId, {
                addIdentifiers: [{ platform: saga.platform, value: saga.identifierValue }],
            });
            this.deps.personAllowlist.addMember(personId, { addedBy: saga.addedBy });
            this.deps.allowlistSagaBackend.complete(saga, personId);
            return { action: 'completed', personId, displayName };
        });
    }

    /**
     * Admin skips current match — show next match or transition to create.
     *
     * @param shown the {@link contactFingerprint} on the clicked button
     */
    async skipMatch(sagaId: string, shown: string | undefined): Promise<SagaInteractionResult> {
        return this.decide(() => {
            const review = this.loadReview(sagaId, shown);
            if('instead' in review) {
                return review.instead;
            }
            const { saga } = review;

            const nextIndex = saga.matchIndex + 1;
            const nextMatch = saga.fuzzyMatches[nextIndex];
            if(nextMatch !== undefined) {
                // More matches to review
                this.deps.allowlistSagaBackend.advanceCursor(saga, nextIndex);
                return askAbout(saga, nextMatch);
            }

            // No more matches — create new contact
            return this.createAndComplete(saga, newContactName(saga));
        });
    }

    /**
     * Admin explicitly requests creating a new contact (skipping remaining matches).
     */
    async createNew(sagaId: string): Promise<SagaInteractionResult> {
        return this.decide(() => {
            const loaded = this.loadOpen(sagaId, ['pending_name', 'pending_review']);
            if('unavailable' in loaded) {
                return loaded.unavailable;
            }
            return this.createAndComplete(loaded.saga, newContactName(loaded.saga));
        });
    }

    /**
     * Internal: make a decision in one transaction, so that a failure changes neither the contact,
     * nor the allowlist, nor the saga, and the admin can click again.
     */
    private decide(decision: () => SagaInteractionResult): SagaInteractionResult {
        const result = immediateTransaction(this.deps.db, decision);
        if(result.action === 'completed') {
            logger.info({ personId: result.personId, msg: 'Allowlist saga: person added to the allowlist' });
        }
        return result;
    }

    /**
     * Internal: load a saga a step can advance, or explain why the step is unavailable.
     * A completed saga reports whom it added, for the answer to a repeated click.
     */
    private loadOpen<S extends OpenSagaState>(sagaId: string, accepted: readonly S[]): LoadedSaga<S> {
        const lookup = this.deps.allowlistSagaBackend.get(sagaId);
        if(lookup.status === 'not_found') {
            return { unavailable: { action: 'unavailable', reason: 'not_found' } };
        }
        if(lookup.status === 'invalid') {
            return { unavailable: { action: 'unavailable', reason: 'invalid_step_data' } };
        }
        const { saga } = lookup;
        if(isInState(saga, accepted)) {
            return { saga };
        }
        if(saga.state === 'completed') {
            const personId = saga.resultPersonId;
            const contact  = this.deps.contactBackend.readContact(personId);
            return { unavailable: { action: 'unavailable', reason: 'already_completed', personId, displayName: contact?.displayName ?? personId } };
        }
        return { unavailable: { action: 'unavailable', reason: 'wrong_state' } };
    }

    /** Internal: the person whom a saga in review asks about now. */
    private currentMatch(saga: SagaInState<'pending_review'>): SagaReviewResult | SagaUnavailableResult {
        const matchPersonId = saga.fuzzyMatches[saga.matchIndex];
        if(matchPersonId === undefined) {
            // The schema rejects an out-of-range cursor on read and write; only a row that bypassed it lands here.
            return { action: 'unavailable', reason: 'invalid_step_data' };
        }
        return askAbout(saga, matchPersonId);
    }

    /**
     * Internal: load a saga in review with its current match, or what to show instead. A click is
     * refused with the current match unless its card showed that contact as it is now: the review
     * may have moved on, and the contact may have changed or given its id to another one.
     */
    private loadReview(sagaId: string, shown: string | undefined): { saga: SagaInState<'pending_review'>, current: SagaReviewResult, contact: Contact | undefined } | { instead: SagaInteractionResult } {
        const loaded = this.loadOpen(sagaId, ['pending_review']);
        if('unavailable' in loaded) {
            return { instead: loaded.unavailable };
        }
        const { saga } = loaded;
        const current  = this.currentMatch(saga);
        if(current.action === 'unavailable') {
            return { instead: current };
        }
        const contact = this.deps.contactBackend.readContact(current.matchPersonId);
        if(shown !== contactFingerprint(current.matchPersonId, contact)) {
            return { instead: { ...current, refused: 'moved_on' } };
        }
        return { saga, current, contact };
    }

    /**
     * Internal: refuse a decision when the address belongs to somebody by now, but not to
     * `confirmed`, the person whom the admin confirmed; the review then asks about the owners.
     * Only a card that showed a person may allowlist them. Call inside {@link decide}.
     */
    private refuseTakenAddress(saga: OpenAllowlistSaga, adminDisplayName: string, confirmed?: PersonId): SagaReviewResult | undefined {
        const owners = this.deps.contactBackend.resolveContacts(saga.platform, saga.identifierValue).map(contact => contact.personId);
        const [first] = owners;
        if(first === undefined || owners.some(owner => owner === confirmed)) {
            return undefined;
        }
        this.deps.allowlistSagaBackend.enterReview(saga, { adminDisplayName, fuzzyMatches: owners });
        return { ...askAbout(saga, first), refused: 'address_taken' };
    }

    /** Internal: create contact and add to allowlist, unless the address is taken; call inside {@link decide}. */
    private createAndComplete(saga: OpenAllowlistSaga, newDisplayName: string): SagaInteractionResult {
        const refused = this.refuseTakenAddress(saga, newDisplayName);
        if(refused) {
            return refused;
        }
        const { personId, displayName } = this.deps.contactBackend.findOrCreate(
            saga.platform,
            saga.identifierValue,
            newDisplayName
        );
        this.deps.personAllowlist.addMember(personId, { addedBy: saga.addedBy });
        this.deps.allowlistSagaBackend.complete(saga, personId);
        return { action: 'completed', personId, displayName };
    }
}
