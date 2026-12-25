/**
 * Shows each task board as one Discord message, and edits it as its tasks go on. A throttle keeps a
 * fast turn from using up the rate limit for edits.
 *
 * The life of one board key (`${channelId}:${turnId}`):
 * - A changed view is edited in at once when the last edit is `editIntervalMs` old. Before that, one
 *   timer waits for the rest of the time and then shows the LATEST view.
 * - A terminal view (`done`/`failed`) is edited in at once. After that the board ignores terminal
 *   views, but a `running` view (a second sub-agent of the same turn) continues on the SAME message,
 *   and a late repeat of the old terminal view cannot overwrite it.
 * - A failed final edit gets one retry after `editIntervalMs`, with the latest view. The timer for it is here, because the
 *   refresh interval in `setup.ts` stops when nothing runs, so nothing else would come back.
 * - A failed post gets one retry, on the next view, or at once when a newer view came during the post.
 *   After that the key is abandoned, and kept so that the board is never posted again. Every try carries the same nonce, and after a try that may have
 *   worked, the retry repeats that same message: for a few minutes Discord then answers with the
 *   message it already posted. An abandoned board may still be on screen after such a try; its embed
 *   holds nothing that identifies it, so only the warning says so.
 * - Edits of one board wait for each other, retries included, so that a delayed edit of a running
 *   board cannot land after the final one.
 * - A key that is no longer in the views is forgotten without a last edit.
 *
 * `applyViews` is synchronous and never throws, because a ledger subscriber calls it and Discord must
 * not break that. So a Discord call can end after its board was forgotten: each one checks that its
 * entry is still the live one before it touches Discord or starts a timer.
 *
 * @module integrations/discord/task-board/manager
 */
import { EmbedBuilder, type Client, type Message, type TextChannel } from 'discord.js';
import { isIndeterminateDiscordError } from '../outbox-replay';
import { withDiscordRetry } from '../retry';
import { renderTaskBoardEmbed } from './render.js';
import type { RenderedEmbed, TaskBoardView } from './types.js';
import { ChannelNotAccessibleError } from '@/errors';
import { singlePostNonce, type SinglePostNonce } from '@/utils';

/** The logging surface the manager needs; satisfied by the app logger. */
export interface TaskBoardLogger {
    debug: (obj: Record<string, unknown>) => void
    warn:  (obj: Record<string, unknown>) => void
}

/** Construction dependencies for {@link TaskBoardManager}. */
export interface TaskBoardManagerDeps {
    /** Discord client, used only to resolve a board's channel on first sight. */
    client:         Client
    logger:         TaskBoardLogger
    /** Injectable clock; drives both the throttle and the footer stamp. */
    now:            () => Date
    /** Trailing-edge throttle window between two edits of one board. */
    editIntervalMs: number
    /** IANA zone for the rendered footer clock. */
    timeZone:       string
}

/** What is currently on screen for one board. */
interface PostedBoard {
    readonly message:   Message
    readonly rendered:  RenderedEmbed
    /** Epoch ms of the last edit; absent until the message has been edited at least once. */
    readonly editedAt?: number
}

/** Transition table: sending → live/retry_pending → sending/abandoned; live ↔ edit_pending;
 * live/edit_pending → finalizing → finalized/live or retry-wait → finalizing/live.
 * finalized → live on new running work; abandoned remains abandoned until forgotten.
 */
type BoardPhase
    = | { kind: 'sending', attempt: 1 | 2 }
      | { kind: 'retry_pending', attempts: 1 }
      | { kind: 'live', posted: PostedBoard }
      | { kind: 'edit_pending', posted: PostedBoard, timer: ReturnType<typeof setTimeout> }
      | { kind: 'finalizing', posted: PostedBoard, attempt: 1 | 2, status: 'in-flight' }
      | { kind: 'finalizing', posted: PostedBoard, attempt: 1, status: 'retry-wait', timer: ReturnType<typeof setTimeout> }
      | { kind: 'finalized', posted: PostedBoard }
      | { kind: 'abandoned' };

/** One send attempt in flight; `send` carries it so a failure knows which attempt failed. */
type SendingPhase = Extract<BoardPhase, { kind: 'sending' }>;

type AssertNever<T extends never> = T;
/**
 * Fails to compile when `BoardPhase` gets a kind that is not in this list. Before you add one here,
 * decide whether `TaskBoardManager.applyView` needs a branch for it. That method is an `if` chain: a
 * `switch` would need a `default` or cases that do nothing, and no test can kill such a mutant. The
 * kinds without a branch go on to `applyToPosted`, which does nothing for `sending` (`onSent` applies
 * the newest view) and for `abandoned`.
 */
type _BoardPhaseKindsHandled = AssertNever<Exclude<BoardPhase['kind'],
    'sending' | 'retry_pending' | 'finalized' | 'live' | 'edit_pending' | 'finalizing' | 'abandoned'>>;

/** Everything the manager remembers about one board key. */
interface BoardEntry {
    readonly key:      string
    /** Sent with every try to post this board, so that a repeated try does not post a second one. */
    readonly nonce:    SinglePostNonce
    /** What a try whose result is unclear sent: Discord may be showing it. */
    unclearPost?:      { readonly view: TaskBoardView, readonly rendered: RenderedEmbed }
    /** The most recent view seen for this board — what an owed edit will render. */
    latest:            TaskBoardView
    /** The prior terminal view, retained only to discard late repeats after running resumes. */
    previousFinished?: TaskBoardView
    /** Settles when the last edit of this board has ended, and never rejects. */
    lastEdit:          Promise<unknown>
    phase:             BoardPhase
}

/**
 * Two rendered embeds are the same iff they serialise identically. `renderTaskBoardEmbed` always
 * builds its result with the same key order, so this is a deep comparison in one operation.
 */
function sameEmbed(a: RenderedEmbed, b: RenderedEmbed): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/** Maps the renderer's plain object onto the `EmbedBuilder` discord.js wants. */
function toEmbed(rendered: RenderedEmbed): EmbedBuilder {
    return new EmbedBuilder()
        .setTitle(rendered.title)
        .setColor(rendered.color)
        .setFooter({ text: rendered.footer })
        .addFields(rendered.fields);
}

/**
 * Keeps one live-edited Discord embed per board key in step with the views composed from the
 * session ledgers. See the module doc for the full lifecycle of a key.
 */
export class TaskBoardManager {
    private readonly deps: TaskBoardManagerDeps;
    /** Live boards, by key. A key leaves this map only when it leaves the views, or on `stop()`. */
    private readonly boards = new Map<string, BoardEntry>();

    constructor(deps: TaskBoardManagerDeps) {
        this.deps = deps;
    }

    /**
     * Reconciles the live boards with `views`: keys that vanished are dropped, and every view is
     * sent, edited, throttled or skipped according to the lifecycle in the module doc.
     *
     * @param views The full set of boards composed this tick — a key's absence is meaningful.
     */
    applyViews(views: readonly TaskBoardView[]): void {
        // Stryker disable next-line llm: views.map(view => view.key) feeds straight into new Set(...), which already dedupes, so wrapping it in a redundant dedupe filter or a defensive .slice() copy changes nothing observable.
        const live = new Set(views.map(view => view.key));

        // Deleting from a Map/Set while iterating it is well defined: the entry just removed is
        // simply not revisited.
        // Stryker disable next-line llm: forget() only deletes from this.boards, never inserts, so a live Map iterator and a materialized Array.from(...) snapshot visit the same keys in the same order.
        for(const key of this.boards.keys()) {
            if(!live.has(key)) {
                this.forget(key);
            }
        }

        for(const view of views) {
            // Stryker disable next-line llm: view comes from a readonly TaskBoardView[], so it is a defined object and an added truthiness guard cannot short-circuit.
            this.applyView(view);
        }
    }

    /** Cancels every pending edit and drops every board. */
    stop(): void {
        for(const key of this.boards.keys()) {
            this.forget(key);
        }
    }

    /**
     * Drops one board and cancels its owed edit, without touching Discord.
     */
    private forget(key: string): void {
        const entry = this.boards.get(key);
        if(entry !== undefined) {
            if(entry.phase.kind === 'edit_pending' || (entry.phase.kind === 'finalizing' && entry.phase.status === 'retry-wait')) {
                clearTimeout(entry.phase.timer);
            }
            this.boards.delete(key);
        }
    }

    /**
     * True while `entry` is still the live entry for its key. A fire-and-forget completion that
     * resolves after the key was forgotten — because it left the views, or because `stop()` dropped
     * every key — must not edit Discord or arm a timer on the strength of state nobody owns.
     */
    private isLive(entry: BoardEntry): boolean {
        return this.boards.get(entry.key) === entry;
    }

    /** Notes an async completion that resolved after its board stopped being the live one. */
    private discardStale(entry: BoardEntry, stage: 'send' | 'final-edit'): void {
        this.deps.logger.debug({
            boardKey: entry.key,
            stage,
            msg:      'Task board update resolved after the board was dropped; discarding',
        });
    }

    /** Routes one view to the send, retry, or edit path. */
    private applyView(view: TaskBoardView): void {
        // Stryker disable next-line llm: TaskBoardView.key is a required string, so the nullish fallback is unreachable.
        const entry = this.boards.get(view.key);
        if(entry === undefined) {
            const sending: SendingPhase = { kind: 'sending', attempt: 1 };
            const created: BoardEntry = { key: view.key, nonce: singlePostNonce(), latest: view, lastEdit: Promise.resolve(), phase: sending };
            this.boards.set(view.key, created);
            void this.send(created, sending);
            return;
        }

        // No `switch`, and no branch for the other kinds: see `_BoardPhaseKindsHandled`.
        if(entry.phase.kind === 'retry_pending') {
            const sending: SendingPhase = { kind: 'sending', attempt: 2 };
            entry.latest = view;
            entry.phase = sending;
            void this.send(entry, sending);
            return;
        }
        if(entry.phase.kind === 'finalized') {
            if(view.state !== 'running') {
                return;
            }
            entry.previousFinished = entry.latest;
            entry.phase = { kind: 'live', posted: entry.phase.posted };
        }
        // A delayed repeat of the previous completion cannot overwrite newer running work.
        // `previousFinished` only ever holds a terminal view, so a running view never matches it.
        if(JSON.stringify(view) === JSON.stringify(entry.previousFinished)) {
            return;
        }
        entry.latest = view;
        this.applyToPosted(entry);
    }

    /**
     * Posts `entry.latest` as a new message, or records the failure of this `sending` attempt.
     * After an unclear attempt it repeats that same message instead: Discord answers a repeated
     * nonce with the first message, so this is what is on screen either way, and `onSent` then
     * edits it to the newest view.
     */
    private async send(entry: BoardEntry, sending: SendingPhase): Promise<void> {
        const view = entry.unclearPost?.view ?? entry.latest;
        try {
            const posted = await this.postBoard(entry, view);
            this.onSent(entry, view, posted.message, posted.rendered);
        } catch (error) {
            this.onSendFailed(entry, view, error, sending.attempt);
        }
    }

    /**
     * Resolves the board's channel and posts the rendered embed to it. Every try carries the
     * board's nonce, and one that may have worked is noted in `entry.unclearPost`, even when a
     * later try is refused.
     */
    private async postBoard(entry: BoardEntry, view: TaskBoardView): Promise<{ message: Message, rendered: RenderedEmbed }> {
        const channel = await this.deps.client.channels.fetch(view.channelId);
        if(!channel?.isTextBased()) {
            throw new ChannelNotAccessibleError(view.channelId);
        }

        const rendered = entry.unclearPost?.rendered ?? renderTaskBoardEmbed(view, this.deps.now(), { timeZone: this.deps.timeZone });
        const message = await withDiscordRetry(async () => {
            try {
                return await (channel as TextChannel).send({ embeds: [toEmbed(rendered)], ...entry.nonce });
            } catch (error: unknown) {
                if(isIndeterminateDiscordError(error)) {
                    entry.unclearPost = { view, rendered };
                }
                throw error;
            }
        });

        return { message, rendered };
    }

    /** Records a successful post, and applies any view that arrived while it was in flight. */
    private onSent(entry: BoardEntry, view: TaskBoardView, message: Message, rendered: RenderedEmbed): void {
        if(!this.isLive(entry)) {
            this.discardStale(entry, 'send');
            return;
        }

        entry.phase = { kind: 'live', posted: { message, rendered } };
        this.deps.logger.debug({
            boardKey:  entry.key,
            channelId: view.channelId,
            messageId: message.id,
            msg:       'Task board posted',
        });

        if(entry.latest !== view) {
            // A newer view arrived while the send was in flight, or before an unclear post was
            // repeated; it has not been applied yet.
            this.applyView(entry.latest);
        }
    }

    /** Records a failed post: one retry is allowed, then the key is abandoned. */
    private onSendFailed(entry: BoardEntry, view: TaskBoardView, error: unknown, attempt: SendingPhase['attempt']): void {
        if(!this.isLive(entry)) {
            this.discardStale(entry, 'send');
            return;
        }
        if(attempt === 2) {
            entry.phase = { kind: 'abandoned' };
            this.deps.logger.warn({
                boardKey:  entry.key,
                channelId: view.channelId,
                error,
                msg:       entry.unclearPost === undefined
                    ? 'Task board send failed twice; abandoning this board'
                    : 'Task board send failed twice but may have been posted; abandoning this board, which would then stay on screen without updates',
            });
            return;
        }

        entry.phase = { kind: 'retry_pending', attempts: 1 };
        this.deps.logger.warn({
            boardKey:  entry.key,
            channelId: view.channelId,
            error,
            msg:       entry.unclearPost === undefined
                ? 'Task board send failed; will retry on the next update'
                : 'Task board send failed but may have been posted; will repeat the same message on the next update',
        });
        if(entry.latest !== view) {
            // The next update already came while the send was in flight, and there may be no other:
            // the setup layer's refresh interval stops as soon as nothing is running.
            this.applyView(entry.latest);
        }
    }

    /** Decides what an already-posted board does with its latest view. */
    private applyToPosted(entry: BoardEntry): void {
        const phase = entry.phase;
        if(phase.kind !== 'live' && phase.kind !== 'edit_pending' && phase.kind !== 'finalizing') {
            return;
        }
        const posted = phase.posted;
        const at = this.deps.now();
        const view = entry.latest;
        const rendered = renderTaskBoardEmbed(view, at, { timeZone: this.deps.timeZone });
        if(sameEmbed(rendered, posted.rendered)) {
            return;
        }
        if(view.state !== 'running') {
            if(phase.kind === 'edit_pending' || (phase.kind === 'finalizing' && phase.status === 'retry-wait')) {
                clearTimeout(phase.timer);
            }
            this.editNow(entry, posted.message, rendered, at);
            return;
        }
        if(phase.kind === 'edit_pending') {
            return;
        }
        if(phase.kind === 'finalizing' && phase.status === 'retry-wait') {
            clearTimeout(phase.timer);
        }
        // A board never edited since its send has no throttle window to wait out.
        if(posted.editedAt !== undefined) {
            const waitMs = (posted.editedAt + this.deps.editIntervalMs) - at.getTime();
            if(waitMs > 0) {
                const timer = setTimeout(() => {
                    this.onEditDue(entry);
                }, waitMs);
                entry.phase = { kind: 'edit_pending', posted, timer };
                return;
            }
        }
        this.editNow(entry, posted.message, rendered, at);
    }

    /**
     * Records `rendered` as what is on screen and pushes it to Discord, down the final-edit path
     * when the view it renders has settled and the ordinary one while it is still running.
     */
    private editNow(entry: BoardEntry, message: Message, rendered: RenderedEmbed, at: Date, attempt: 1 | 2 = 1): void {
        const posted = { message, rendered, editedAt: at.getTime() };
        if(entry.latest.state === 'running') {
            entry.phase = { kind: 'live', posted };
            void this.edit(entry, message, rendered);
            return;
        }
        entry.previousFinished = entry.latest;
        entry.phase = { kind: 'finalizing', posted, attempt, status: 'in-flight' };
        void this.editFinal(entry, message, rendered, entry.phase);
    }

    /**
     * Fires a trailing edit, or (with `attempt` 2) the final-edit retry, against the latest view.
     * The attempt comes from the timer that fired rather than from the phase: a trailing edit only
     * ever renders running work, which ignores the attempt, so deriving it would be dead logic.
     */
    private onEditDue(entry: BoardEntry, attempt?: 2): void {
        const phase = entry.phase;
        // Exactly the phases that hold a timer (`edit_pending`, and `finalizing` in `retry-wait`).
        if(!('timer' in phase)) {
            return;
        }
        const at = this.deps.now();
        this.editNow(entry, phase.posted.message, renderTaskBoardEmbed(entry.latest, at, { timeZone: this.deps.timeZone }), at, attempt);
    }

    /** Edits the message once every earlier edit of this board has ended, retries included. The caller handles a failure. */
    private editInOrder(entry: BoardEntry, message: Message, rendered: RenderedEmbed): Promise<unknown> {
        const edit = entry.lastEdit.then(() => withDiscordRetry(() => message.edit({ embeds: [toEmbed(rendered)] })));
        entry.lastEdit = Promise.allSettled([edit]);
        return edit;
    }

    /** Edits one board's message; a failure is logged and the key kept. */
    private async edit(entry: BoardEntry, message: Message, rendered: RenderedEmbed): Promise<void> {
        try {
            await this.editInOrder(entry, message, rendered);
        } catch (error) {
            this.deps.logger.warn({
                boardKey:  entry.key,
                messageId: message.id,
                error,
                msg:       'Task board edit failed',
            });
        }
    }

    /**
     * Edits a board with its terminal view. Only a landed edit finalises the board — a failed one
     * would otherwise freeze a stale board forever — and a failure buys one retry.
     */
    private async editFinal(entry: BoardEntry, message: Message, rendered: RenderedEmbed, attempt: Extract<BoardPhase, { kind: 'finalizing', status: 'in-flight' }>): Promise<void> {
        try {
            await this.editInOrder(entry, message, rendered);
        } catch (error) {
            this.onFinalEditFailed(entry, message, error, attempt);
            return;
        }
        if(this.isLive(entry) && entry.phase === attempt) {
            entry.phase = { kind: 'finalized', posted: attempt.posted };
        }
    }

    /** Arms the one retry of a failed final edit, or gives up after the second. */
    private onFinalEditFailed(entry: BoardEntry, message: Message, error: unknown, attempt: Extract<BoardPhase, { kind: 'finalizing', status: 'in-flight' }>): void {
        if(!this.isLive(entry)) {
            this.discardStale(entry, 'final-edit');
            return;
        }
        if(entry.phase !== attempt) {
            return;
        }
        if(attempt.attempt === 2) {
            entry.phase = { kind: 'live', posted: attempt.posted };
            this.deps.logger.warn({
                boardKey:  entry.key,
                messageId: message.id,
                error,
                msg:       'Task board final edit failed twice; leaving the board as it stands',
            });
            return;
        }
        this.deps.logger.warn({
            boardKey:  entry.key,
            messageId: message.id,
            error,
            msg:       'Task board final edit failed; retrying once',
        });
        const timer = setTimeout(() => {
            this.onEditDue(entry, 2);
        }, this.deps.editIntervalMs);
        entry.phase = { kind: 'finalizing', posted: attempt.posted, attempt: 1, status: 'retry-wait', timer };
    }
}
