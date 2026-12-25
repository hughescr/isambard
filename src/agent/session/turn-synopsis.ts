/**
 * The turn synopsis producer: the ONE place a Haiku turn synopsis is attached to a conductor's
 * turns. Wired once per session by `src/app/sessions.ts`, next to the conductor and ledger it
 * builds, so the synopsis — which the OTHER session reads as "working on …" in its ambient line,
 * and Discord presence renders as the custom status — does not depend on Discord at all.
 *
 * Attachment keys off the LEDGER's own turn rather than off any one submit path: the conductor
 * mints a turn's identity and dispatches it (`turn_submitted`, or `spontaneous_turn_opened`)
 * BEFORE it notifies frame subscribers, so a `LedgerStore.subscribe` listener has a handler open —
 * carrying the id the reducer compares against — by the time the turn's first frame arrives. Two
 * invariants hold this together and must not be broken:
 *
 * 1. Every `turn_synopsis.turnId` comes from `ledger.turn.id`, never from `subscribeTurn`'s own
 *    `turnId` argument. Those two disagreeing (`'notification'` vs `notification-<ms>`) WAS the
 *    bug: `reduceTurnSynopsis` requires an exact match and silently drops everything else.
 * 2. `conductor.ts` dispatches `spontaneous_turn_opened` before `notifyTurnSubscribers` for an
 *    unbidden turn (`openTurn`).
 *    Move the dispatch after the notify and that turn loses its first frame; for the common
 *    one-assistant-frame-then-result shape, that is its ONLY frame and it stays generic.
 *
 * @module agent/session/turn-synopsis
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Conductor } from './conductor';
import type { LedgerStore, LedgerTurn } from './ledger';
import { sdkFrameToAgentStreamEvent } from './session';
import type { SynopsisGenerator } from './synopsis-generator';
import { createSynopsisStreamHandler, type SynopsisHistory, type SynopsisStreamHandler } from './synopsis-stream-handler';
import type { Clock, TurnKind } from './types';

/**
 * Turn kinds that deliberately get NO synopsis handler. `compact` is the only member:
 * presence already renders the compacting marker from `Ledger.compaction` for that turn, and the
 * envelope's entire text is the literal
 * `/compact` — a Haiku call there would spend subscription quota to describe nothing.
 *
 * This set is also the cheapest dial for the ongoing Haiku volume this attachment adds: one line
 * here (plus its test) turns a whole turn kind back off.
 */
const SYNOPSIS_EXCLUDED_KINDS: ReadonlySet<TurnKind> = new Set<TurnKind>(['compact']);

/** Dependencies for {@link attachTurnSynopsis}. */
export interface AttachTurnSynopsisDeps {
    /** The conductor whose frames feed the live handler — only `subscribeTurn` is used. */
    conductor:                Pick<Conductor, 'subscribeTurn'>
    /** The ledger this conductor writes to: `get`/`subscribe` drive attachment, `dispatch` is the handler's synopsis sink. */
    ledgerStore:              Pick<LedgerStore, 'get' | 'subscribe' | 'dispatch'>
    generator:                SynopsisGenerator
    /** Times the model calls and stamps each dispatched `turn_synopsis` event. */
    clock:                    Pick<Clock, 'now'>
    /** Forwarded verbatim to every handler (the idle Discord status's last-thinking-content buffer, held by `src/index.ts`). */
    onThinkingContentUpdate?: (content: string) => void
}

/**
 * Attaches turn synopsis generation to every turn of one (ledger, conductor) pair. Call once per
 * pair, from the composition root (`src/app/sessions.ts`).
 *
 * Adopts a turn that is already open at attach time via `ledgerStore.get()`, because
 * `LedgerStore.subscribe` does not replay the current value.
 * @param deps See {@link AttachTurnSynopsisDeps}.
 * @returns A detach function: completes the live handler and unsubscribes from both sources.
 */
export function attachTurnSynopsis(deps: AttachTurnSynopsisDeps): () => void {
    const { conductor, ledgerStore, generator, clock, onThinkingContentUpdate } = deps;

    /** This session's own: with a shared one, a busy session would starve the other's "working on …" line. */
    const history: SynopsisHistory = { lastStartAt: Number.NEGATIVE_INFINITY };
    /** The id of the ledger turn currently attached to — tracked separately from `handler` so an EXCLUDED kind is skipped once per turn rather than re-evaluated on every one of its ledger events. */
    let openTurnId: string | undefined;
    let handler: SynopsisStreamHandler | undefined;

    function closeCurrent(): void {
        handler?.complete();
        handler = undefined;
        openTurnId = undefined;
    }

    /** Opens a handler for `turn` (whether it just opened, or was already open at attach time). */
    function openFor(turn: LedgerTurn): void {
        openTurnId = turn.id;
        if(SYNOPSIS_EXCLUDED_KINDS.has(turn.kind)) {
            return;
        }
        handler = createSynopsisStreamHandler({
            turnId:      turn.id,
            sink:        ledgerStore,
            history,
            generator,
            clock,
            // Stryker disable next-line llm: seed is string | undefined and the empty string maps to the empty string either way, so ?? and || coincide
            userMessage: turn.seed ?? '',
            onThinkingContentUpdate,
        });
    }

    const inFlight = ledgerStore.get().turn;
    if(inFlight !== null) {
        openFor(inFlight);
    }

    const unsubscribeLedger = ledgerStore.subscribe((ledger) => {
        const { turn } = ledger;
        // Stryker disable next-line llm: turn?.id and openTurnId are both string | undefined, so == and === are equivalent (no cross-type coercion is possible).
        if(turn?.id === openTurnId) {
            return;
        }
        closeCurrent();
        if(turn !== null) {
            openFor(turn);
        }
    });

    // No id comparison: the conductor runs one turn at a time, so whatever frame it reports
    // belongs to whatever turn is open. `reduceTurnSynopsis`'s own id guard is the backstop —
    // if that invariant is ever weakened this degrades to a silently dropped synopsis, never a
    // wrong one.
    function forwardFrame(_turnId: string, frame: SDKMessage): void {
        handler?.onStreamEvent(sdkFrameToAgentStreamEvent(frame));
    }
    const unsubscribeFrames = conductor.subscribeTurn(forwardFrame);

    return (): void => {
        unsubscribeFrames();
        closeCurrent();
        unsubscribeLedger();
    };
}
