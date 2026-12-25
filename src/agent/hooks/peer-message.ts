/**
 * Peer-message hook.
 *
 * The SDK delivers a `SendMessage` from another Claude Code process on this machine as a plain user
 * prompt in this undocumented wrapper (captured verbatim on 2026-09-09):
 *
 * ```text
 * <cross-session-message from="uds:/tmp/cc-socks/94548.sock" from-name="Izzy-probe-A" from-mode="bypass">
 * MIDTURN-PING-CHARLIE-3
 * </cross-session-message>
 * ```
 *
 * `from` is the reply address, `from-name` the peer-registry name, and `from-mode` the SENDER's
 * permission mode, which is ignored. The hook input has no `source` field that tells a peer message
 * from a human prompt, so the parser goes by the tag at the start and by nothing else.
 *
 * This `UserPromptSubmit` hook never rewrites or blocks the prompt. The SDK has already started the
 * turn, so the hook hands an envelope to {@link import('../session').Conductor.adoptPeerTurn}, and
 * adds the routing context for the model.
 *
 * Known gap: a peer message that arrives in the middle of a turn is folded into that turn and fires
 * NO `UserPromptSubmit` hook, so it reaches neither this module nor the ledger. See
 * `Conductor.adoptPeerTurn` for why.
 *
 * @module agent/hooks/peer-message
 */
import type { HookCallbackMatcher, HookEvent, HookJSONOutput, UserPromptSubmitHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@hughescr/logger';
import { buildPeerEnvelope, type Clock, type Conductor } from '@/agent/session';

/**
 * The wrapper's opening tag plus its attribute list. The `^` anchor is load-bearing twice over:
 * a human quoting the tag mid-message must not be mistaken for a peer message, and the body is
 * taken as `prompt.slice(match[0].length)`, which is only the text after the tag when the match
 * starts at index 0.
 */
const OPEN_TAG_PATTERN = /^<cross-session-message\s[^>]*>/;

/** The reply address attribute. `from-name`/`from-mode` cannot match: the `="` follows `from` immediately. */
const FROM_PATTERN = /\bfrom="([^"]*)"/;

/** The peer-registry name attribute. */
const FROM_NAME_PATTERN = /\bfrom-name="([^"]*)"/;

/** Closes the wrapper. Matched from the END of the body so a peer quoting this literal text keeps it. */
const CLOSE_TAG = '</cross-session-message>';

/**
 * Builds the routing fact the SDK actually shows to the model on an idle peer turn. The rendered
 * `[PEER ...]` envelope is host-only ledger/journal state; without this hook output the model sees
 * only the raw cross-session wrapper and can easily mistake its final text for an automatically
 * delivered reply.
 */
function buildPeerRoutingContext(parsed: { from: string, fromName?: string }): string {
    const name = parsed.fromName ?? parsed.from;
    return `This is an idle peer turn from ${name}; your final text is delivered nowhere. If a peer reply is needed, use SendMessage to="${parsed.from}"; do not acknowledge messages that need no response. Preserve any Discord channelId, requestingUserId/authorId, and messageId(s) in your peer reply. Carrying origin alone creates no duty to contact the user. If this result completes a Discord follow-up you already owe or promised, or the peer explicitly asks you to deliver one, call sendDiscordMessage with the exact channelId and requestingUserId/authorId; use replyToMessageId when a messageId is supplied. If channelId or user id is missing, ask the peer. Never substitute #general, a recent channel, or a guessed id.`;
}

/** Dependencies for {@link createPeerMessageHooks}. */
export interface CreatePeerMessageHooksParams {
    /** Only `adoptPeerTurn` is ever called — this hook records a turn the SDK has already started; it never submits. */
    conductor:  Pick<Conductor, 'adoptPeerTurn'>
    /** IANA timezone the envelope's stamp is rendered in (e.g. `config.session.timezone`). */
    timezone:   string
    /** `() => string`, called fresh per peer message — matching every other envelope call site, none of which precompute the header. */
    timeHeader: () => string
    /** Sources the envelope's `createdAt`/stamp, like every other session-subsystem timestamp — never the wall clock. */
    clock:      Pick<Clock, 'now'>
    /** Only `warn` is ever called — a malformed prompt or a throwing conductor degrades to a logged no-op. */
    logger:     Pick<Logger, 'warn'>
}

/**
 * Parses a `UserPromptSubmit` `prompt` for the SDK's `<cross-session-message>` wrapper (probe of
 * 2026-09-09).
 * @param prompt The `UserPromptSubmit` hook input's `prompt`
 * @returns `{ from, fromName?, text }`, or `undefined` when `prompt` is not a peer message or carries no `from` reply address
 */
export function parsePeerMessage(prompt: string): { from: string, fromName?: string, text: string } | undefined {
    const openTag = OPEN_TAG_PATTERN.exec(prompt);
    if(openTag === null) {
        return undefined;
    }
    const wholeTag = openTag[0];
    const from = FROM_PATTERN.exec(wholeTag)?.[1];
    if(from === undefined || from === '') {
        return undefined;
    }
    const body = prompt.slice(wholeTag.length);
    const closeIndex = body.lastIndexOf(CLOSE_TAG);
    const text = (closeIndex === -1 ? body : body.slice(0, closeIndex)).trim();
    const fromName = FROM_NAME_PATTERN.exec(wholeTag)?.[1];

    return { from, ...(fromName === undefined || fromName === '' ? {} : { fromName }), text };
}

/**
 * Creates the `UserPromptSubmit` hook matcher that turns an inbound peer message into an adopted
 * `peer`-kind turn.
 * @param params See {@link CreatePeerMessageHooksParams}.
 * @returns A partial hook map with a single `UserPromptSubmit` entry.
 */
export function createPeerMessageHooks(params: CreatePeerMessageHooksParams): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    const { conductor, timezone, timeHeader, clock, logger } = params;

    return {
        UserPromptSubmit: [
            {
                hooks: [
                    async (input): Promise<HookJSONOutput> => {
                        try {
                            const parsed = parsePeerMessage((input as UserPromptSubmitHookInput).prompt);
                            if(parsed !== undefined) {
                                conductor.adoptPeerTurn(buildPeerEnvelope({
                                    ...parsed, now: new Date(clock.now()), timezone, timeHeader: timeHeader(),
                                }));
                                return {
                                    'continue':         true,
                                    hookSpecificOutput: {
                                        hookEventName:     'UserPromptSubmit',
                                        additionalContext: buildPeerRoutingContext(parsed),
                                    },
                                };
                            }
                        } catch (error) {
                            logger.warn({ error }, 'peer-message UserPromptSubmit hook failed');
                        }
                        return { 'continue': true };
                    },
                ],
            },
        ],
    };
}
