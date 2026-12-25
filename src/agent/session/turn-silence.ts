/**
 * The one timer that ends a turn whose session lives but has gone silent (#273). It starts with a
 * turn, and each frame that belongs to that turn sets it again.
 *
 * What counts is a frame of the session's main thread, or of a tool call that the main thread waits
 * for: SDK 0.3.354 sends a `tool_progress` heartbeat every 30 seconds while a tool runs without
 * output, so a long tool call is not silence. Frames of background work never count, and neither do
 * frames that say nothing about a turn, such as a rate-limit reading. The main thread can also be
 * busy with a turn that the SDK started itself, ahead of the host's message; that is not silence.
 *
 * @module agent/session/turn-silence
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Clock, TimerHandle } from './types';

/**
 * How long a running turn may send nothing. Generous on purpose: how long a large model can stay
 * silent while it thinks was not measured.
 */
export const TURN_SILENCE_LIMIT_MS = 30 * 60 * 1000;

/** Dependencies for {@link createSilenceWatch}. */
export interface CreateSilenceWatchParams {
    clock:    Pick<Clock, 'setTimer' | 'clearTimer'>
    /** Called once when a watched turn has sent nothing for {@link TURN_SILENCE_LIMIT_MS}. */
    onSilent: () => void
}

/** The timer returned by {@link createSilenceWatch}. */
export interface SilenceWatch {
    /** A turn has begun. */
    start:   () => void
    /** The turn has ended. */
    stop:    () => void
    /** Call for every frame; only one that belongs to the watched turn has an effect. */
    onFrame: (frame: SDKMessage) => void
}

/**
 * Creates the timer.
 * @param params See {@link CreateSilenceWatchParams}.
 * @returns A {@link SilenceWatch}, which watches nothing until its `start`.
 */
export function createSilenceWatch({ clock, onSilent }: CreateSilenceWatchParams): SilenceWatch {
    let timer: TimerHandle | undefined;
    /** The main thread's tool calls whose result is not back. A background launch gets its result at once. */
    const openCalls = new Set<string>();

    function stop(): void {
        if(timer !== undefined) {
            clock.clearTimer(timer);
            timer = undefined;
        }
    }

    function setAgain(): void {
        stop();
        timer = clock.setTimer(() => {
            timer = undefined;
            onSilent();
        }, TURN_SILENCE_LIMIT_MS);
    }

    /** Notes the tool calls that a message of the main thread makes, and those whose result it brings. */
    function noteCalls(frame: SDKMessage): void {
        if(frame.type === 'assistant') {
            for(const block of frame.message.content) {
                if(block.type === 'tool_use') {
                    openCalls.add(block.id);
                }
            }
        } else if(frame.type === 'user') {
            for(const block of [frame.message.content].flat()) {
                if(typeof block !== 'string' && block.type === 'tool_result') {
                    openCalls.delete(block.tool_use_id);
                }
            }
        }
    }

    function belongsToTurn(frame: SDKMessage): boolean {
        if('parent_tool_use_id' in frame) {
            return frame.parent_tool_use_id === null || openCalls.has(frame.parent_tool_use_id);
        }
        return frame.type === 'system' && frame.subtype === 'thinking_tokens';
    }

    return {
        start(): void {
            openCalls.clear();
            setAgain();
        },
        stop,
        onFrame(frame: SDKMessage): void {
            if(timer === undefined || !belongsToTurn(frame)) {
                return;
            }
            if('parent_tool_use_id' in frame && frame.parent_tool_use_id === null) {
                noteCalls(frame);
            }
            setAgain();
        },
    };
}
