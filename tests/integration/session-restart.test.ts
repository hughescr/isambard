/**
 * One session across process restarts: the real conductor, journal and resume store over one
 * in-memory SQLite database. Only the SDK, the context builder and the tool servers are fakes.
 * Each call of `start` is the next process.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { FakeClock } from '../helpers/fake-clock';
import { fakeQueryFn, type FakeQuery } from '../helpers/fake-query';
import * as frames from '../helpers/sdk-frames';
import { createTestDatabase } from '../helpers/sqlite-test-db';
import { createResumeStore, createSessionJournal, type DeliverableEnvelope, type SessionRole, type TurnResult } from '@/agent';
import * as turnSynopsisModule from '@/agent/session/turn-synopsis';
import { createChannelId, createUserId } from '@/agent/types';
import * as mcpServersModule from '@/app/mcp-servers';
import { createConversationConductor, createPerchConductor, type CreateConversationConductorParams } from '@/app/sessions';
import { sessionConfigSchema } from '@/config/schemas';
import type { DiscordCapability, TextSendResult } from '@/integrations/discord/capability';
import { ResponseRouter } from '@/integrations/discord/channel-registry';
import { createWakeTurnDelivery } from '@/integrations/discord/setup/wake-delivery';
import { SessionJournalBackend, SessionResumeBackend } from '@/storage';

const SESSION = '11111111-1111-4111-8111-111111111111';
const CHANNEL = createChannelId('chan-C');
const AUTHOR = createUserId('user-U');
const HOOK = { session_id: SESSION, transcript_path: '/t', cwd: '/' };
const SIGNAL = { signal: new AbortController().signal };
const ROLES: SessionRole[] = ['conversation', 'perch'];

async function flush(): Promise<void> {
    for(let turn = 0; turn < 60; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time
        await Promise.resolve();
    }
}

/** The text of the first message that a session reads. */
function handshakeOf(query: FakeQuery): string {
    return JSON.stringify(query.consumedPrompts[0].message.content);
}

describe.each(ROLES)('the %s session across a restart', (role) => {
    let db: Database;
    let clock: FakeClock;
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

    beforeEach(() => {
        db = createTestDatabase();
        clock = new FakeClock(Date.parse('2026-12-01T12:00:00Z'));
        jest.spyOn(turnSynopsisModule, 'attachTurnSynopsis').mockReturnValue(() => undefined);
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue({} as ReturnType<typeof mcpServersModule.createMcpServerInstances>);
    });

    afterEach(() => {
        const errors = logger.error.mock.calls.splice(0);
        jest.restoreAllMocks();
        db.close();
        // The journal only logs a row that the store refuses, so a silent log is part of every case.
        if(errors.length > 0) {
            throw new Error(`the session logged errors: ${JSON.stringify(errors)}`);
        }
    });

    /** Builds and opens this role's session as one process over the shared database. */
    async function start() {
        const { queryFn, instances } = fakeQueryFn();
        const store = createResumeStore(new SessionResumeBackend(db), role);
        const params = {
            config:         sessionConfigSchema.parse({}),
            queryFn,
            mcpShared:      {},
            mainModel:      'main',
            fallbackModel:  'fallback',
            contextBuilder: {
                loadHotState:          async () => '',
                loadRecentEventsSince: async () => [],
                loadStateTopSet:       async () => [],
                buildPerchContext:     async () => '',
                loadCalendarAgenda:    async () => ({ events: [], failed: [], unread: [] }),
            },
            identityCache:       { get: async () => 'I am Izzy', onChange: () => () => undefined, revision: () => 0 },
            taskListReader:      { buildTaskListSummary: async () => undefined },
            channelListProvider: async () => '#general',
            journal:             createSessionJournal({ backend: new SessionJournalBackend(db), role, clock, logger }),
            resumeStore:         { load: () => store.load(), save: (_role: SessionRole, id: string) => store.save(id) },
            clock,
            logger,
        } as unknown as CreateConversationConductorParams; // boundary cast: the context builder and tool servers are partial fakes
        const session = role === 'perch' ? await createPerchConductor(params) : await createConversationConductor(params);
        const opening = session.conductor.open();
        await flush();
        const [query] = instances;
        query.emit(frames.init(SESSION));
        await opening;
        const { hooks, resume } = query.receivedParams!.options;

        return {
            conductor:           session.conductor,
            setWakeTurnDelivery: session.setWakeTurnDelivery,
            resumed:             resume,
            handshake:           handshakeOf(query),
            // Conversation hands the lost tasks to the Discord catch-up; perch names them in its handshake.
            lostAtBoot:          'bootLostTasks' in session ? session.bootLostTasks.join('\n') : handshakeOf(query),
            /** The CLI finishes the turn in progress with `text`. */
            finish:              async (text: string) => {
                query.emit(frames.resultSuccess({ result: text }));
                await flush();
            },
            /** The CLI runs an Agent tool that goes to the background during the turn in progress. */
            launch: async () => {
                await hooks!.PostToolUse![0].hooks[0]({ ...HOOK, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { description: 'Index the photos' }, tool_response: { agentId: 'agent-X', status: 'async_launched' }, tool_use_id: 'tool-T' }, undefined, SIGNAL);
                query.emit(frames.taskStarted({ task_id: 'agent-X', description: 'Index the photos', is_backgrounded: true }));
                await flush();
            },
            /** The CLI starts a turn by itself because that task has ended. */
            wake: async () => {
                await hooks!.UserPromptSubmit![0].hooks[0]({ ...HOOK, hook_event_name: 'UserPromptSubmit', prompt: '<task-notification><task-id>agent-X</task-id><tool-use-id>tool-T</tool-use-id>photos done</task-notification>' }, undefined, SIGNAL);
                query.emit(frames.assistantText('photos done'));
                await flush();
            },
            /** The CLI compacts the session; resolves with the text that rebuilds its context. */
            compact: async () => {
                const output = await hooks!.SessionStart![0].hooks[0]({ ...HOOK, hook_event_name: 'SessionStart', source: 'compact' }, undefined, SIGNAL);
                return (output as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
            },
        };
    }

    type Process = Awaited<ReturnType<typeof start>>;

    /** Craig asks for work; the session starts it in the background, answers, and the answer is sent. */
    async function askAndLaunch(session: Process): Promise<void> {
        const turn = session.conductor.submit({
            id:        'env-1',
            mode:      'query',
            kind:      'discord',
            text:      'index my photos',
            createdAt: new Date(clock.now()),
            channelId: CHANNEL,
            authorId:  AUTHOR,
            origin:    { role: 'human', platform: 'discord' },
        }, { priority: 'urgent' });
        await flush();
        await session.launch();
        await session.finish('On it');
        expect(await turn).toMatchObject({ status: 'completed', response: 'On it' });
        await session.conductor.deliver('env-1', async () => ({ kind: 'committed', disposition: 'sent', channelId: CHANNEL, messageIds: ['m1'] }));
    }

    test('resumes the session id that the process before it opened', async () => {
        const first = await start();
        const second = await start();
        expect([first.resumed, second.resumed]).toEqual([undefined, SESSION]);
    });

    test('a background task that was running at the stop is reported lost at the next start, once', async () => {
        await askAndLaunch(await start());
        const second = await start();
        expect(second.lostAtBoot).toContain('Index the photos');
        const third = await start();
        expect(third.lostAtBoot).not.toContain('Index the photos');
    });

    test('a compaction lists a running task as running, and leaves lost tasks and unsent replies to the next start', async () => {
        const session = await start();
        await askAndLaunch(session);
        const turn = session.conductor.submit({
            id:        'env-2',
            mode:      'query',
            kind:      'discord',
            text:      'how is it going?',
            createdAt: new Date(clock.now()),
            channelId: CHANNEL,
            authorId:  AUTHOR,
            origin:    { role: 'human', platform: 'discord' },
        }, { priority: 'urgent' });
        await flush();
        await session.finish('Not sent yet');
        expect(await turn).toMatchObject({ status: 'completed', response: 'Not sent yet' });

        const rebuilt = await session.compact();
        expect(rebuilt.split('\n\n')).toContain('## Background tasks\nIndex the photos');
        expect(rebuilt).not.toContain('Background tasks lost at restart');
        expect(rebuilt).not.toContain('Envelopes without a delivered response');
        expect(rebuilt).not.toContain('Not sent yet');

        // The same journal, read by a process that did restart.
        const next = await start();
        expect(next.lostAtBoot).toContain('Index the photos');
        // Conversation leaves an unsent reply to the Discord catch-up.
        expect(next.handshake.includes('Not sent yet')).toBe(role === 'perch');
    });

    test('the result of a task launched before the restart goes to the person and channel that asked for it', async () => {
        await askAndLaunch(await start());
        const next = await start();
        const delivery = jest.fn<Parameters<Process['setWakeTurnDelivery']>[0]>(async () => undefined);
        next.setWakeTurnDelivery(delivery);
        await next.wake();
        await next.finish('Indexed 40 photos');

        expect(delivery).toHaveBeenCalledTimes(1);
        const [envelope, result] = delivery.mock.calls[0];
        expect(envelope).toMatchObject({ kind: role === 'perch' ? 'perch' : 'task', authorId: AUTHOR });
        // Perch answers in its own channel, so only its delivery drops the channel of the launch.
        expect(envelope.channelId).toBe(role === 'perch' ? undefined : CHANNEL);
        expect(result).toMatchObject({ status: 'completed', response: 'Indexed 40 photos' });
    });

    // ready-app.test.ts follows a conversation answer that was never sent through the Discord catch-up to its channel.
    test('a reply that was sent is not listed or sent again; only perch lists a finished one that was never sent', async () => {
        const session = await start();
        await askAndLaunch(session);
        await session.wake();
        await session.finish('Indexed 40 photos');

        const next = await start();
        // Conversation leaves both lists to the Discord catch-up; perch has no other place for them.
        expect(next.handshake.includes('Indexed 40 photos')).toBe(role === 'perch');
        expect(next.handshake).not.toContain('On it');
        const send = jest.fn();
        expect(await next.conductor.deliver('env-1', send)).toEqual({ outcome: 'already-committed' });
        expect(send).not.toHaveBeenCalled();
    });

    describe('a reply that goes out through the response sender', () => {
        const reply: TurnResult = { envelopeId: 'env-1', status: 'completed', response: 'On it', sessionId: SESSION, contextUsagePercent: 0 };
        const envelope: DeliverableEnvelope = { id: 'env-1', kind: 'discord', text: 'index my photos', channelId: CHANNEL };

        function replyWith(session: Process, sendText: DiscordCapability['sendText']) {
            return createWakeTurnDelivery({
                conductor:         session.conductor,
                responseRouter:    new ResponseRouter({ manager: { getWellKnownChannel: async () => null } as never }),
                discordCapability: { sendText } as DiscordCapability,
                logger:            { warn: jest.fn(), error: jest.fn() },
            });
        }

        test.each([
            { status: 'sent', messageIds: ['m1'], chunkCount: 1 },
            { status: 'queued', outboxId: 'outbox-1', mayBePosted: false, sentMessageIds: [], chunkCount: 1 },
        ] satisfies TextSendResult[])('is not sent again once it is recorded as $status, also after a restart', async (result) => {
            const sendText = jest.fn<DiscordCapability['sendText']>(async () => result);
            const session = await start();
            await replyWith(session, sendText)(envelope, reply);
            await replyWith(session, sendText)(envelope, reply);
            await replyWith(await start(), sendText)(envelope, reply);

            expect(sendText).toHaveBeenCalledTimes(1);
            expect(sendText.mock.calls[0].slice(0, 2)).toEqual([CHANNEL, 'On it']);
        });

        test('is not recorded while it is unavailable, so that the next process sends it', async () => {
            const sendText = jest.fn<DiscordCapability['sendText']>(async () => ({ status: 'sent', messageIds: ['m1'], chunkCount: 1 }));
            sendText.mockResolvedValueOnce({ status: 'unavailable', sentMessageIds: [], chunkCount: 1 });
            await replyWith(await start(), sendText)(envelope, reply);
            await replyWith(await start(), sendText)(envelope, reply);

            expect(sendText).toHaveBeenCalledTimes(2);
        });
    });
});
