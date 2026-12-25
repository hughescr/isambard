/**
 * A scriptable double of the long-lived session's {@link SessionQuery} port. The frames a
 * production `query()` would yield are pushed in by the test (`emit`/`end`/`fail`) and drained
 * out through the standard `for await` protocol; every control-plane call the session core makes
 * back onto the query (`interrupt`, `close`, `stopTask`, `streamInput`, `getContextUsage`) is
 * recorded for assertions. `FakeQuery` implements `SessionQuery` with no `as` casts — every
 * method below is a genuine implementation of the interface, not a stub coerced into shape.
 *
 * Fidelity note: the real SDK emits NO frame (not even `system/init`) until it has read its first
 * user message from the prompt iterable. This fake does the same: it holds what a test `emit`s
 * until it has read a first prompt, so a session that opens without pushing one stays silent here
 * too. A process can die or exit before it has read anything, so `fail` and `end` take effect at
 * once, unless a held frame is ahead of them.
 *
 * Likewise the real SDK (0.3.280) answers EVERY `shouldQuery:false` message — the boot handshake
 * and each mid-session append alike — with its own bare `result` frame echoing that message's
 * wire uuid, and that frame can land after the CLI has already read the next, querying message.
 * This fake emits nothing on its own: a test models that acknowledgement explicitly with
 * {@link FakeQuery.emitAck}, at exactly the point in the ordering it wants to exercise.
 *
 * @module tests/helpers/fake-query
 */
import type { Options, SDKControlInterruptResponse, SDKMessage, SDKResultSuccess, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { bareResult, echoOf } from './sdk-frames';
import type { ContextUsageSummary, SessionQuery, SessionQueryFn } from '@/agent/session/types';

type QueueItem
    = | { kind: 'frame', frame: SDKMessage }
      | { kind: 'end' }
      | { kind: 'error', error: unknown };

/** What SDK 0.3.354 answers an interrupt with when no message waits. */
const DEFAULT_INTERRUPT_RESPONSE: SDKControlInterruptResponse = { still_queued: [] };

/** In-memory double for the session core's narrowed view of the SDK's `Query`. */
export class FakeQuery implements SessionQuery {
    /** Every task id passed to {@link stopTask}, in call order. */
    readonly stopTaskCalls:    string[] = [];
    /** Every prompt iterable passed to {@link streamInput}, in call order. */
    readonly streamInputCalls: AsyncIterable<SDKUserMessage>[] = [];
    /** Every {@link SDKUserMessage} drained out of an iterable passed to {@link capturePrompt}. */
    readonly consumedPrompts:  SDKUserMessage[] = [];
    /** Number of times {@link interrupt} has been called. */
    interruptCalls = 0;
    /** Number of times {@link close} has been called. */
    closeCalls = 0;
    /** The exact `{ prompt, options }` object this instance's `queryFn` call was invoked with, so tests can assert identity (`toBe`) on either field. Set by {@link fakeQueryFn}. */
    receivedParams?:           { prompt: AsyncIterable<SDKUserMessage>, options: Options };

    /** Resolves once the prompt-capture loop started by {@link fakeQueryFn} has finished draining (or rejects if the prompt iterable throws). Exposed so tests can await/assert the capture directly instead of coupling to a fixed number of microtask ticks. */
    capturePromptDone: Promise<void> = Promise.resolve();

    private readonly buffer:           QueueItem[] = [];
    /** What waits for the first prompt to be read. */
    private readonly held:             QueueItem[] = [];
    private readonly waitingResolvers: ((item: QueueItem) => void)[] = [];
    private pendingInterrupts:         { resolve: (response: SDKControlInterruptResponse | undefined) => void, reject: (error: unknown) => void }[] = [];
    private contextUsageScript:        ContextUsageSummary | Error | (() => Promise<ContextUsageSummary>) = { percentage: 0, totalTokens: 0, maxTokens: 0 };

    /** Push a frame the fake query "yields" to whatever is iterating it, once it has read its first prompt. */
    emit(frame: SDKMessage): void {
        this.deliverInOrder({ kind: 'frame', frame });
    }

    /**
     * Emits the bare `result` frame the real SDK answers a `shouldQuery:false` `message` with,
     * echoing the wire uuid the host's queue stamped on it. `overrides` sets e.g. the running
     * `total_cost_usd`.
     */
    emitAck(message: SDKUserMessage, overrides: Partial<SDKResultSuccess> = {}): void {
        this.emit(bareResult({ ...echoOf(message), ...overrides }));
    }

    /** End the iterator cleanly, as a real query does when the underlying process exits. */
    end(): void {
        this.deliverInOrder({ kind: 'end' });
    }

    /** Make the iterator throw `error` the next time it is pulled. */
    fail(error: unknown): void {
        this.deliverInOrder({ kind: 'error', error });
    }

    /** Script the value (or rejection) that {@link getContextUsage} resolves with from now on. */
    scriptContextUsage(value: ContextUsageSummary | Error): void {
        this.contextUsageScript = value;
    }

    /**
     * Makes every subsequent {@link getContextUsage} call return a promise that stays pending
     * until the returned `resolve` is called — for tests that need to observe conductor state
     * deterministically while a `getContextUsage` round-trip is still in flight, rather than
     * racing real microtask timing against it.
     */
    deferContextUsage(): { resolve: (value: ContextUsageSummary) => void } {
        let resolveDeferred!: (value: ContextUsageSummary) => void;
        const deferred = new Promise<ContextUsageSummary>((resolve) => {
            resolveDeferred = resolve;
        });
        this.contextUsageScript = () => deferred;
        return { resolve: resolveDeferred };
    }

    /** Resolve every {@link interrupt} call still pending, in the order they were made. */
    resolveInterrupt(response: SDKControlInterruptResponse = DEFAULT_INTERRUPT_RESPONSE): void {
        this.answerInterrupt(response);
    }

    /** {@link resolveInterrupt} without a default: `undefined` is the answer of a CLI that sends no receipt. */
    answerInterrupt(response: SDKControlInterruptResponse | undefined): void {
        const pending = this.pendingInterrupts;
        this.pendingInterrupts = [];
        for(const { resolve } of pending) {
            resolve(response);
        }
    }

    /** Reject every {@link interrupt} call still pending with `error`, in the order they were made. */
    rejectInterrupt(error: unknown): void {
        const pending = this.pendingInterrupts;
        this.pendingInterrupts = [];
        for(const { reject } of pending) {
            reject(error);
        }
    }

    interrupt = (): Promise<SDKControlInterruptResponse | undefined> => new Promise((resolve, reject) => {
        this.interruptCalls += 1;
        this.pendingInterrupts.push({ resolve, reject });
    });

    close = (): void => {
        this.closeCalls += 1;
    };

    stopTask = (taskId: string): Promise<void> => {
        this.stopTaskCalls.push(taskId);
        return Promise.resolve();
    };

    streamInput = (stream: AsyncIterable<SDKUserMessage>): Promise<void> => {
        this.streamInputCalls.push(stream);
        return Promise.resolve();
    };

    getContextUsage = (): Promise<ContextUsageSummary> => {
        if(typeof this.contextUsageScript === 'function') {
            return this.contextUsageScript();
        }
        return this.contextUsageScript instanceof Error
            ? Promise.reject(this.contextUsageScript)
            : Promise.resolve(this.contextUsageScript);
    };

    /** Drain `iterable` into {@link consumedPrompts}, one message at a time, until it ends. */
    async capturePrompt(iterable: AsyncIterable<SDKUserMessage>): Promise<void> {
        for await (const message of iterable) {
            this.recordPrompt(message);
        }
    }

    /** Read only the first message of `iterable` into {@link consumedPrompts}, and leave the rest unread. */
    async captureFirstPrompt(iterable: AsyncIterable<SDKUserMessage>): Promise<void> {
        const first = await iterable[Symbol.asyncIterator]().next();
        if(first.done !== true) {
            this.recordPrompt(first.value);
        }
    }

    async* [Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
        for(;;) {
            // eslint-disable-next-line no-await-in-loop -- sequential by construction: each turn of this loop awaits exactly one pushed item before yielding it, mirroring how a real Query streams one frame at a time
            const item = await this.pull();
            if(item.kind === 'end') {
                return;
            }
            if(item.kind === 'error') {
                throw item.error;
            }
            yield item.frame;
        }
    }

    /** Records a prompt that was read; the first one lets out what was held for it. */
    private recordPrompt(message: SDKUserMessage): void {
        this.consumedPrompts.push(message);
        for(const item of this.held.splice(0)) {
            this.deliver(item);
        }
    }

    /** Delivers `item`, but holds a frame, and whatever comes after a held frame, until a prompt has been read. */
    private deliverInOrder(item: QueueItem): void {
        if(this.consumedPrompts.length === 0 && (item.kind === 'frame' || this.held.length > 0)) {
            this.held.push(item);
        } else {
            this.deliver(item);
        }
    }

    /**
     * Delivers `item` to the oldest still-pending {@link pull} (FIFO), or buffers it when nothing
     * is waiting. A queue (rather than a single slot) so a second concurrent consumer of the same
     * `FakeQuery` never silently strands an earlier one.
     */
    private deliver(item: QueueItem): void {
        const resolve = this.waitingResolvers.shift();
        if(resolve !== undefined) {
            resolve(item);
            return;
        }
        this.buffer.push(item);
    }

    private pull(): Promise<QueueItem> {
        const item = this.buffer.shift();
        if(item !== undefined) {
            return Promise.resolve(item);
        }
        return new Promise((resolve) => {
            this.waitingResolvers.push(resolve);
        });
    }
}

/** Options for {@link fakeQueryFn}. */
export interface FakeQueryFnOptions {
    /**
     * Whether the instance created by call number `index` (0-based) drains its prompt iterable
     * into {@link FakeQuery.consumedPrompts}. Defaults to draining every instance, which is what
     * the real SDK effectively does — it reads eagerly from the streaming prompt.
     *
     * Set it to `false` for an instance that reads its first message (without one it would emit
     * nothing) and leaves the rest of its queue UNREAD, so a test can model the
     * only state in which the conductor's reopen carry-over is observable: a message pushed onto
     * a session's queue that the SDK had not yet read when the handle died. With every instance
     * draining, `InputQueue.takePending()` is always empty by the time a reopen runs and the
     * carry-over path is unreachable from a conductor-level test.
     */
    drainPrompts?: (index: number) => boolean
}

/** Build a {@link SessionQueryFn} double: every call constructs and records a fresh {@link FakeQuery}. */
export function fakeQueryFn(options: FakeQueryFnOptions = {}): { queryFn: SessionQueryFn, instances: FakeQuery[] } {
    const { drainPrompts = () => true } = options;
    const instances: FakeQuery[] = [];
    const queryFn: SessionQueryFn = (params) => {
        const instance = new FakeQuery();
        instance.receivedParams = params;
        instance.capturePromptDone = drainPrompts(instances.length) ? instance.capturePrompt(params.prompt) : instance.captureFirstPrompt(params.prompt);
        // A prompt iterable a test scripts to throw would otherwise reject with nobody awaiting
        // it, surfacing as a cross-test unhandled rejection; capturePromptDone above is the
        // awaitable/assertable surface, this just marks the original promise as handled.
        instance.capturePromptDone.catch(() => undefined);
        instances.push(instance);
        return instance;
    };
    return { queryFn, instances };
}
