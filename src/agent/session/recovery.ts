/**
 * Pure crash-recovery computation over a journal read (P8). `computeRecovery` takes the entries
 * returned by {@link import('./ports').SessionJournal.readSince} and derives, with no I/O of its
 * own: which background tasks never reached a terminal state (lost), which discord/catchup/task
 * turns finished WITH a reply but were never confirmed delivered (undelivered — a reply-less
 * `turn_completed` from an interrupted, shutdown-settled or non-success turn, and a reply that asks
 * not to be sent, have nothing to deliver and are omitted, #130 — carrying the response text so
 * the conductor can redeliver it on restart, deduplicated against the delivery guard rather than
 * guaranteed exactly-once — see ./delivery-guard.ts), and the full set of envelope ids already
 * confirmed delivered (to seed the P8 delivery guard).
 *
 * @module agent/session/recovery
 */
import { hasSentinel } from '../no-response';
import type { EnvelopeKind, JournalEntry } from './types';

/** A background task with a `task_started` entry but no later `task_finished`/`task_lost`. */
export interface LostTask {
    taskId:       string
    description?: string
}

/**
 * A discord/catchup/task envelope whose turn finished (`turn_completed`) WITH a reply but was
 * never confirmed delivered. A reply-less `turn_completed` (interrupted, shutdown-settled, or a
 * non-success result) has nothing to deliver and is never an `UndeliveredEnvelope` (#130).
 * `channelId` comes from the envelope's own `envelope_submitted` entry (present when the
 * envelope carried one), so a redelivery attempt knows where to send the reply.
 */
export interface UndeliveredEnvelope {
    envelopeId:   string
    envelopeKind: EnvelopeKind
    channelId?:   string
    /** The reply the turn produced; the latest `turn_completed` for the envelope wins. */
    responseText: string
}

/** The full recovery computation over a window of journal entries. */
export interface RecoveryResult {
    lostTasks:            LostTask[]
    undelivered:          UndeliveredEnvelope[]
    /** Every `response_delivered.envelopeId` seen, deduped, in first-seen order. */
    deliveredEnvelopeIds: string[]
}

/**
 * Envelope kinds whose finished-but-unconfirmed turns are worth replaying to a human. `task`
 * (R2) is included: an adopted background-work wake turn that finished but was never confirmed
 * delivered — most likely a crash between `turn_completed` and the reply reaching Discord — is
 * exactly the kind of silently-lost reply this recovery path exists to catch. Every other kind
 * (perch, notification, wrapup, continuation, compact, boot, peer) never counts as undelivered — `peer`
 * (session-peers block 2) least of all: its reply never passes through host delivery at all, since
 * Claude answers a peer with its own `SendMessage` call during the turn.
 */
const REPLAYABLE_ENVELOPE_KINDS: ReadonlySet<EnvelopeKind> = new Set<EnvelopeKind>(['discord', 'catchup', 'task']);

/** Running tallies {@link computeRecovery} folds one journal entry at a time into, via {@link applyTaskEntry}/{@link applyEnvelopeEntry}. */
interface RecoveryAccumulator {
    taskDescriptions:      Map<string, string | undefined>
    resolvedTaskIds:       Set<string>
    submittedEnvelopes:    Map<string, EnvelopeKind>
    submittedChannelIds:   Map<string, string | undefined>
    completedResponseText: Map<string, string | undefined>
    deliveredIds:          Set<string>
}

/**
 * Folds a task-lifecycle entry (`task_started`/`task_finished`/`task_lost`) into `acc`; every other
 * entry type is a no-op here. A finished task resolves whatever its outcome, and so does a lost one.
 * The SDK reuses a task id for a new run, so a `task_started` for an id already resolved makes it
 * unresolved again (that new run is running) and carries the new run's description. A correction is
 * about a run that had already finished, so it resolves nothing.
 */
function applyTaskEntry(acc: RecoveryAccumulator, entry: JournalEntry): void {
    if(entry.type === 'task_started') {
        acc.taskDescriptions.set(entry.taskId, entry.description);
        acc.resolvedTaskIds.delete(entry.taskId);
    } else if((entry.type === 'task_finished' && entry.correction !== true) || entry.type === 'task_lost') {
        acc.resolvedTaskIds.add(entry.taskId);
    }
}

/** Folds an envelope-lifecycle entry (`envelope_submitted`/`turn_completed`/`response_delivered`) into `acc`; every other entry type is a no-op here. */
function applyEnvelopeEntry(acc: RecoveryAccumulator, entry: JournalEntry): void {
    if(entry.type === 'envelope_submitted') {
        acc.submittedEnvelopes.set(entry.envelopeId, entry.kind);
        acc.submittedChannelIds.set(entry.envelopeId, entry.channelId);
        return;
    }
    if(entry.type === 'turn_completed') {
        acc.completedResponseText.set(entry.envelopeId, entry.responseText);
        return;
    }
    if(entry.type === 'response_delivered') {
        acc.deliveredIds.add(entry.envelopeId);
    }
}

/**
 * Derives {@link RecoveryResult} from `entries`, which must be in ascending write order (the
 * order {@link import('./ports').SessionJournal.readSince} returns), because the last start or end
 * of a task id decides whether it is lost.
 */
export function computeRecovery(entries: readonly JournalEntry[]): RecoveryResult {
    const acc: RecoveryAccumulator = {
        taskDescriptions:      new Map(),
        resolvedTaskIds:       new Set(),
        submittedEnvelopes:    new Map(),
        submittedChannelIds:   new Map(),
        completedResponseText: new Map(),
        deliveredIds:          new Set(),
    };

    for(const entry of entries) {
        applyTaskEntry(acc, entry);
        applyEnvelopeEntry(acc, entry);
    }

    const lostTasks: LostTask[] = [...acc.taskDescriptions]
        .filter(([taskId]) => !acc.resolvedTaskIds.has(taskId))
        .map(([taskId, description]) => ({ taskId, description }));

    const undelivered: UndeliveredEnvelope[] = [...acc.submittedEnvelopes].flatMap(([envelopeId, kind]) => {
        // `undefined` covers both "no turn_completed yet" and a reply-less one (interrupted,
        // shutdown-settled or a non-success result, #130): either way there is nothing to deliver.
        const responseText = acc.completedResponseText.get(envelopeId);
        // A reply with the no-response sentinel was silent on purpose, so nothing is owed for it. The
        // text is tested, not a mark in the row, so that this holds for the rows of older builds too.
        if(!REPLAYABLE_ENVELOPE_KINDS.has(kind) || responseText === undefined || acc.deliveredIds.has(envelopeId) || hasSentinel(responseText)) {
            return [];
        }
        return [{ envelopeId, envelopeKind: kind, channelId: acc.submittedChannelIds.get(envelopeId), responseText }];
    });

    return {
        lostTasks,
        undelivered,
        deliveredEnvelopeIds: [...acc.deliveredIds],
    };
}

/**
 * The most recent `at` timestamp across every `turn_completed`/`turn_failed` entry in
 * `entries` — the last point at which a turn actually finished (successfully or not), so
 * Izzy's context genuinely reflects the world up to then. Used to seed "how long was I
 * offline" for a `resume` boot bundle (R1). `undefined` when neither entry type appears in the
 * window; the caller then falls back to a fixed lookback window.
 *
 * Deviates from the plan's literal wording, which also names a `turn_submitted` entry type: no
 * such {@link JournalEntry} variant exists (only `envelope_submitted`, `turn_completed`,
 * `turn_failed`) — a submission alone doesn't establish that Izzy actually saw or processed
 * anything, so only the two terminal turn outcomes anchor "last known".
 * @param entries Journal entries, in any order
 * @returns The latest qualifying `at`, or `undefined`
 */
export function lastKnownAt(entries: readonly JournalEntry[]): Date | undefined {
    let latest: Date | undefined;
    for(const entry of entries) {
        if((entry.type === 'turn_completed' || entry.type === 'turn_failed') && (latest === undefined || entry.at.getTime() > latest.getTime())) {
            latest = entry.at;
        }
    }
    return latest;
}
