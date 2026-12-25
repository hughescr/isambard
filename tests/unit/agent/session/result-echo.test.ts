/**
 * Tests for {@link echoedUserMessageUuids}: which host-stamped user messages a `result` frame
 * says caused it (SDK 0.3.280 `user_message_uuids`, falling back to `user_message_uuid`), and for
 * {@link sdkStartedOrigin}: whose turn it ends when the CLI started that turn itself.
 */
import { describe, expect, it } from 'bun:test';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import * as frames from '../../../helpers/sdk-frames';
import { echoedUserMessageUuids, sdkStartedOrigin } from '@/agent/session/result-echo';

describe('echoedUserMessageUuids', () => {
    it('returns user_message_uuids when the frame carries the list', () => {
        const frame = frames.resultSuccess({ user_message_uuid: 'b', user_message_uuids: ['a', 'b'] });

        expect(echoedUserMessageUuids(frame)).toEqual(['a', 'b']);
    });

    it('falls back to the singular user_message_uuid when the list is absent (older producers)', () => {
        const frame = frames.resultSuccess({ user_message_uuid: 'only' });

        expect(echoedUserMessageUuids(frame)).toEqual(['only']);
    });

    it('returns an empty list when the frame echoes nothing (a CLI-started turn, or an unstamped message)', () => {
        expect(echoedUserMessageUuids(frames.resultSuccess())).toEqual([]);
    });

    it('reads an error result the same way', () => {
        const frame = frames.resultInterrupted({ user_message_uuid: 'err', user_message_uuids: ['err'] });

        expect(echoedUserMessageUuids(frame)).toEqual(['err']);
    });

    it('reads the frame that begins a turn', () => {
        expect(echoedUserMessageUuids({ ...frames.init('sess-1'), user_message_uuids: ['a'] } as SDKMessage)).toEqual(['a']);
        expect(echoedUserMessageUuids(frames.init('sess-1'))).toEqual([]);
    });
});

describe('sdkStartedOrigin', () => {
    it('returns the origin of a background task and of another agent', () => {
        const task = { kind: 'task-notification', runId: 'run-a' } as const;
        const peer = { kind: 'peer', from: 'uds:/tmp/peer.sock' } as const;

        expect(sdkStartedOrigin(frames.resultSuccess({ origin: task }))).toBe(task);
        expect(sdkStartedOrigin(frames.resultInterrupted({ origin: peer }))).toBe(peer);
    });

    it('returns nothing for a person\'s message and for a result without an origin', () => {
        expect(sdkStartedOrigin(frames.resultSuccess({ origin: { kind: 'human' } }))).toBeUndefined();
        expect(sdkStartedOrigin(frames.resultSuccess())).toBeUndefined();
    });
});
