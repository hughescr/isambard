/**
 * Which host-pushed user messages a `result` frame answers. The Agent SDK echoes the client
 * `uuid` stamped on an {@link import('@anthropic-ai/claude-agent-sdk').SDKUserMessage} back on
 * the result it causes: `user_message_uuids` lists every message the turn consumed (always
 * including `user_message_uuid`), and older producers send only the singular field.
 *
 * The result of a turn that the CLI started on its own (a background task's end, a message of
 * another agent) names that cause in `origin` ({@link sdkStartedOrigin}). It carries an echo only
 * when the CLI also put host messages into that turn, so one result can end both.
 *
 * {@link import('./input-queue').InputQueue} stamps a fresh uuid on every push, which is what makes
 * this echo usable: SDK 0.3.280 answers every `shouldQuery:false` message with its own bare
 * result (verified on the real CLI, 2026-09-22), and the echo is the only field that tells that
 * acknowledgement apart from a real turn's result — a `/compact` result has the same
 * `num_turns: 0` and empty `result`.
 *
 * @module agent/session/result-echo
 */
import type { SDKMessage, SDKMessageOrigin, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';

/** The origin of a turn that the CLI started on its own. */
export type SdkStartedOrigin = Extract<SDKMessageOrigin, { kind: 'task-notification' | 'peer' }>;

/**
 * The client uuids `frame` echoes, oldest first.
 * @param frame A `result` frame, or one of the frames that begin a turn: SDK 0.3.354 also echoes on
 *   `system/init` (not declared), on the first assistant message and on `thinking_tokens`
 * @returns `user_message_uuids` when present, else `[user_message_uuid]` when that is present, else `[]`
 */
export function echoedUserMessageUuids(frame: SDKMessage): readonly string[] {
    const { user_message_uuid: last, user_message_uuids: all } = frame as Pick<SDKResultMessage, 'user_message_uuid' | 'user_message_uuids'>;
    // Stryker disable next-line LlmComparison: the SDK declaration (sdk.d.ts, SDKResultMessage `user_message_uuid?: string`, documented as "Absent" when nothing was echoed) never carries null, so `== null` and `=== undefined` coincide for every frame the declared type allows; the CLI wire decoder was not verified to reject JSON null
    return all ?? (last === undefined ? [] : [last]);
}

/**
 * The background task or the other agent whose turn a `result` frame ends.
 * @param frame A `result` frame
 * @returns Its origin, or `undefined` for a result that no turn of the CLI's own caused
 */
export function sdkStartedOrigin({ origin }: SDKResultMessage): SdkStartedOrigin | undefined {
    return origin?.kind === 'task-notification' || origin?.kind === 'peer' ? origin : undefined;
}
