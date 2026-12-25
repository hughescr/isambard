/**
 * Closed prefix vocabularies for the Discord interaction-route grammar encoded/parsed by
 * `encodeCustomId` / `parseCustomId` (`@/utils`). Each feature owns its own tuple, split by
 * button vs. modal vs. select where relevant, because `bot.ts`'s `routeButton`, `routeModal` and
 * select-menu branch are three independently-gated dispatch points that each register only the
 * prefixes belonging to it.
 *
 * These live in `config` (domain vocabulary) rather than `utils` (pure, domain-free codec).
 * Their consumers are `config` itself and the Discord layer, which owns every button, modal and
 * select route since #40 moved the approval UI out of `services`/`email`/`bsky`; keeping them
 * in `config` also keeps them reachable from any layer without a boundary violation (`utils`
 * is documented as "no domain knowledge" in boundaries.config.mjs).
 */

/** `question:{questionId}:{value}` — the generic answer-button route. */
export const QUESTION_PREFIX = 'question';

/** `contact-{approve,reject,delete-confirm,delete-cancel}:{uuid}` buttons. */
export const CONTACT_PREFIXES = ['contact-approve', 'contact-reject', 'contact-delete-confirm', 'contact-delete-cancel'] as const;

/** `allowlist-{yes,next}:{sagaId}:{fingerprint}` (of the contact that the card shows) and `allowlist-{create,startmodal}:{sagaId}` buttons. */
export const ALLOWLIST_BUTTON_PREFIXES = ['allowlist-yes', 'allowlist-next', 'allowlist-create', 'allowlist-startmodal'] as const;
/** `allowlist-name:{sagaId}` modal. */
export const ALLOWLIST_MODAL_PREFIXES = ['allowlist-name'] as const;

/** `email-{trash,junk,allow,allowlist}:{uid}:{folder}` inbox-review buttons. */
export const EMAIL_REVIEW_PREFIXES = ['email-trash', 'email-junk', 'email-allow', 'email-allowlist'] as const;
/** `email-send-{approve,approveallowlist,reject}:{uid}` outbound-approval buttons. */
export const EMAIL_SEND_BUTTON_PREFIXES = ['email-send-approve', 'email-send-approveallowlist', 'email-send-reject'] as const;
/** `email-send-reject-reason:{uid}` outbound-rejection modal. */
export const EMAIL_SEND_MODAL_PREFIXES = ['email-send-reject-reason'] as const;
/** `email-allowlist-select:{uid}` select menu. */
export const EMAIL_ALLOWLIST_SELECT_PREFIX = 'email-allowlist-select';

/**
 * `bsky-request-{send,dm}-{approve,approveallowlist,reject}:{id}` buttons that decide on the stored
 * request `id`. The ones without `request` are on cards from builds that read the request back from
 * the card. No new card may use those: after a rollback such a build would send the escaped text of
 * a new card. They stay routed here so that the click on an old card is refused with a reason.
 */
export const BSKY_BUTTON_PREFIXES = [
    'bsky-request-send-approve', 'bsky-request-send-approveallowlist', 'bsky-request-send-reject',
    'bsky-request-dm-approve',   'bsky-request-dm-approveallowlist',   'bsky-request-dm-reject',
    'bsky-send-approve', 'bsky-send-approveallowlist', 'bsky-send-reject',
    'bsky-dm-approve',   'bsky-dm-approveallowlist',   'bsky-dm-reject',
] as const;
/**
 * `approved-action-{mark-sent,resend}:{uuid}:{updatedAt}` admin buttons on an approved action whose
 * outcome has been unknown for 24 h (#125); the value is the unknown episode's `updatedAt` revision.
 */
export const APPROVED_ACTION_MARK_SENT_PREFIX = 'approved-action-mark-sent';
export const APPROVED_ACTION_RESEND_PREFIX = 'approved-action-resend';
export const APPROVED_ACTION_ESCALATION_PREFIXES = [APPROVED_ACTION_MARK_SENT_PREFIX, APPROVED_ACTION_RESEND_PREFIX] as const;

/** The outbound-rejection modals: the prefix of the reject button plus `-reason`. */
export const BSKY_MODAL_PREFIXES = [
    'bsky-request-send-reject-reason', 'bsky-request-dm-reject-reason',
    'bsky-send-reject-reason',         'bsky-dm-reject-reason',
] as const;
