/**
 * Tests for {@link createSilenceWatch}: the one timer that ends a turn whose session has stopped
 * sending anything that belongs to it (#273 item 2). The frame shapes are those of SDK 0.3.354;
 * every id is made up.
 */
import { beforeEach, describe, expect, it, jest } from 'bun:test';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { FakeClock } from '../../../helpers/fake-clock';
import * as frames from '../../../helpers/sdk-frames';
import { createSilenceWatch, TURN_SILENCE_LIMIT_MS, type SilenceWatch } from '@/agent/session/turn-silence';

/** The `user` frame that brings the result of the tool call `toolUseId` back. */
function toolResult(toolUseId: string, parent: string | null = null): SDKUserMessage {
    return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] }, parent_tool_use_id: parent };
}

describe('createSilenceWatch', () => {
    let clock: FakeClock;
    let onSilent: ReturnType<typeof jest.fn>;
    let watch: SilenceWatch;

    beforeEach(() => {
        clock = new FakeClock(0);
        onSilent = jest.fn();
        watch = createSilenceWatch({ clock, onSilent });
    });

    /** Says whether `frame`, one millisecond before the limit, sets the timer again. Ends with a full limit ahead, so it can be asked again. */
    function keepsAlive(frame: SDKMessage): boolean {
        clock.advance(TURN_SILENCE_LIMIT_MS - 1);
        watch.onFrame(frame);
        clock.advance(1);
        watch.onFrame(frames.assistantText('a sign of life'));
        return onSilent.mock.calls.length === 0;
    }

    it('reports a turn that is silent for exactly 30 minutes, once', () => {
        watch.start();

        clock.advance(30 * 60 * 1000 - 1);
        expect(onSilent).not.toHaveBeenCalled();
        clock.advance(1);
        expect(onSilent).toHaveBeenCalledTimes(1);
        // A frame that comes too late does not start the watch again.
        watch.onFrame(frames.assistantText('too late'));
        expect(clock.pending()).toBe(0);
        clock.advance(TURN_SILENCE_LIMIT_MS);
        expect(onSilent).toHaveBeenCalledTimes(1);
    });

    it('a start sets the one timer again instead of adding a second', () => {
        watch.start();
        clock.advance(TURN_SILENCE_LIMIT_MS - 1);
        watch.start();

        expect(clock.pending()).toBe(1);
        clock.advance(TURN_SILENCE_LIMIT_MS - 1);
        expect(onSilent).not.toHaveBeenCalled();
        clock.advance(1);
        expect(onSilent).toHaveBeenCalledTimes(1);
    });

    it('a stopped watch reports nothing, and no frame starts it again', () => {
        watch.start();
        watch.stop();
        expect(clock.pending()).toBe(0);

        watch.onFrame(frames.assistantText('a turn nobody watches'));
        expect(clock.pending()).toBe(0);
        clock.advance(TURN_SILENCE_LIMIT_MS);
        expect(onSilent).not.toHaveBeenCalled();
    });

    it('stopping a watch that never started does nothing', () => {
        watch.stop();

        expect(clock.pending()).toBe(0);
    });

    it.each([
        ['an assistant message', frames.assistantText('still here')],
        ['a user message', toolResult('tool-unknown')],
        ['a thinking estimate', frames.thinkingTokens()],
    ])('%s of the main thread sets the timer again', (_name, frame) => {
        watch.start();

        expect(keepsAlive(frame)).toBe(true);
        expect(clock.pending()).toBe(1);
    });

    it.each([
        ['an assistant message of a sub-agent the turn does not wait for', frames.assistantText('child', { parent_tool_use_id: 'tool-background' })],
        ['a heartbeat of a tool the turn does not wait for', frames.toolHeartbeat('tool-background')],
        ['a task notification', frames.taskNotification('completed')],
        ['a task progress frame', frames.taskProgress()],
        ['the list of background tasks', frames.backgroundTasksChanged([])],
        ['a session start frame', frames.init('sess-1')],
        ['a result that did not end the turn', frames.resultSuccess()],
    ])('%s does not set the timer again', (_name, frame) => {
        watch.start();

        expect(keepsAlive(frame)).toBe(false);
    });

    it('the heartbeats of each tool call that the turn waits for set the timer again', () => {
        watch.start();
        watch.onFrame(frames.assistantToolUse('Bash', {}, 'tool-1'));
        watch.onFrame(frames.assistantToolUse('Bash', {}, 'tool-2'));

        expect(keepsAlive(frames.toolHeartbeat('tool-1'))).toBe(true);
        expect(keepsAlive(frames.toolHeartbeat('tool-2'))).toBe(true);
    });

    it('a sub-agent in the foreground sets the timer again until its result is back', () => {
        watch.start();
        watch.onFrame(frames.assistantToolUse('Agent', {}, 'tool-agent'));

        expect(keepsAlive(frames.assistantText('child', { parent_tool_use_id: 'tool-agent' }))).toBe(true);
        // A result inside the sub-agent is not the result of the sub-agent.
        watch.onFrame(toolResult('tool-agent', 'tool-agent'));
        expect(keepsAlive(frames.toolHeartbeat('tool-agent'))).toBe(true);
        // A background launch gets its result at once and then keeps sending.
        watch.onFrame(toolResult('tool-agent'));
        expect(keepsAlive(frames.assistantText('child', { parent_tool_use_id: 'tool-agent' }))).toBe(false);
    });

    it('a tool call inside a sub-agent is not a call that the turn waits for', () => {
        watch.start();
        watch.onFrame(frames.assistantToolUse('Bash', {}, 'tool-inner', { parent_tool_use_id: 'tool-background' }));

        expect(keepsAlive(frames.toolHeartbeat('tool-inner'))).toBe(false);
    });

    it('a new turn does not wait for the tool calls of the one before it', () => {
        watch.start();
        watch.onFrame(frames.assistantToolUse('Bash', {}, 'tool-1'));
        watch.start();

        expect(keepsAlive(frames.toolHeartbeat('tool-1'))).toBe(false);
    });

    it('reads a user message whose content is plain text', () => {
        watch.start();

        expect(keepsAlive({ type: 'user', message: { role: 'user', content: 'tool_result' }, parent_tool_use_id: null })).toBe(true);
    });
});
