/**
 * The two sessions as `src/app/sessions.ts` returns them: built, but not opened. `src/index.ts` hands
 * each one whole to the session supervisor (`src/app/runtime.ts`), which opens it, and to the Discord
 * bot. The types are in this layer because the bot must not import `src/app`.
 *
 * @module agent/session/built-session
 */
import type { PerchSlotHooks } from '../perch/perch-driver';
import type { TimeHeaderProvider } from './ambient-lines';
import type { Conductor, TurnResult } from './conductor';
import type { ContextPolicy } from './context-policy';
import type { LedgerStore } from './ledger';
import type { SessionJournal } from './ports';
import type { DeliverableEnvelope } from './types';

/** Delivers the reply of a settled turn that no caller of `Conductor.submit` waits for. */
export type WakeTurnDelivery = (envelope: DeliverableEnvelope, result: TurnResult) => Promise<void>;

/** What both sessions have. */
export interface BuiltSession {
    conductor:           Conductor
    ledgerStore:         LedgerStore
    journal:             SessionJournal
    /**
     * Renders the time header of every turn of this session, with the ambient lines about the other
     * session and the quota when the process has them.
     */
    timeHeader:          TimeHeaderProvider
    /**
     * Sets the function that delivers the reply of a turn that background work started. The Discord
     * objects it needs do not exist yet when the session is built, so `bot.ts` calls this once from
     * `clientReady`. Until then such a reply is logged as a warning and dropped.
     */
    setWakeTurnDelivery: (fn: WakeTurnDelivery) => void
}

/** The session that talks with people. */
export interface ConversationSession extends BuiltSession {
    contextPolicy: ContextPolicy
}

/** The session that works on its own, in time-boxed slots. */
export interface PerchSession extends BuiltSession {
    /**
     * The perch driver's slot-boundary callbacks. They exist so an identity change can wait: closing
     * the session mid-slot would abort the slot turn, so a prompt refresh is held until `onSlotEnd`
     * and applied between slots.
     */
    slotHooks: PerchSlotHooks
}
