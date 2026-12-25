/**
 * The whole application with a bot that becomes ready: a message goes in and a reply comes out.
 * Only the Agent SDK, the Discord client, the configuration file and the database file are fakes,
 * so a part that `src/index.ts` or `bot.ts` forgets to connect shows here and nowhere else.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { Client } from 'discord.js';
import { fakeQueryFn, type FakeQuery } from '../helpers/fake-query';
import * as frames from '../helpers/sdk-frames';
import { callSdkTool } from '../helpers/sdk-mcp-client';
import { mockAppDatabase, TEST_APP_DB_PATH } from '../helpers/sqlite-test-db';
import { mockLogger, mockQuery, textContent } from '../setup';
import * as pluginLoader from '@/agent/plugin-loader';
import { createChannelId } from '@/agent/types';
import * as configLoader from '@/config/loader';
import { sessionConfigSchema, type Config } from '@/config/schemas';
import { createApp, type App } from '@/index';
import { ChannelRegistryBackend } from '@/integrations/discord';
import * as discordClientModule from '@/integrations/discord/client';
import * as registerCommandsModule from '@/integrations/discord/register-commands';
import { DM_SCOPE } from '@/integrations/discord/types';
import { OutboxBackend } from '@/services';
import { createSessionId, SessionJournalBackend, SessionResumeBackend } from '@/storage';

const BOT = '999999999999999999';
const CRAIG = '423276934781468692';
const DM = createChannelId('800000000000000001');
const ADMIN = createChannelId('800000000000000002');
const SESSION = createSessionId('11111111-1111-4111-8111-111111111111');
const PERCH_SESSION = createSessionId('22222222-2222-4222-8222-222222222222');

const AGENT = {
    oauthToken:    'test-oauth-token-123',
    mainModel:     'main',
    fallbackModel: 'fallback',
    // Off, because the default gateway is a real server on this computer that is asked for the quota at the start.
    gateway:       { enabled: false, baseUrl: 'http://gateway.test', reportRequestTimeoutMs: 1000 },
    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
};

const CONFIG = {
    app:                   { nodeEnv: 'test', logLevel: 'info', port: 1 },
    discord:               { botToken: 't', applicationId: '1', homeGuildId: '111222333444555666' },
    agent:                 AGENT,
    session:               sessionConfigSchema.parse({}),
    storage:               { dbPath: TEST_APP_DB_PATH },
    perch:                 { enabled: false, timezone: 'UTC', intervalMinutes: 60 },
    adminDiscordUserId:    CRAIG,
    adminDiscordChannelId: ADMIN,
} as unknown as Config; // boundary cast: plain strings stand for the branded ids of a parsed configuration

/** Runs pending promise steps until `condition` holds, and moves the clock by `stepMs` now and then. A missing step fails instead of waiting for ever. */
async function until(what: string, condition: () => boolean, stepMs = 25): Promise<void> {
    for(let turn = 0; turn < 3000; turn += 1) {
        if(condition()) {
            return;
        }
        // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time
        await Promise.resolve();
        if(turn % 50 === 0) {
            jest.advanceTimersByTime(stepMs);
        }
    }
    throw new Error(`never happened: ${what}; errors ${JSON.stringify(mockLogger.error.mock.calls)}`);
}

/** Runs pending promise steps for a while, to show that something does not happen. */
async function settle(): Promise<void> {
    for(let turn = 0; turn < 300; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time
        await Promise.resolve();
    }
}

/** A Discord client that logs in at once and records what is sent to each channel. */
function fakeDiscord() {
    const posts: { channel: string, content: string }[] = [];
    // Runs before each post is accepted; a test replaces it to hold a post back, or to refuse it.
    const gate = { accept: async (): Promise<void> => undefined };
    const channelOf = (id: string) => ({
        id,
        type:        1,
        partial:     false,
        isTextBased: () => true,
        isSendable:  () => true,
        isThread:    () => false,
        isDMBased:   () => true,
        send:        async (payload: string | { content: string }) => {
            await gate.accept();
            const content = typeof payload === 'string' ? payload : payload.content;
            // Every post ends in a hidden delivery code; the test compares what a reader sees.
            posts.push({ channel: id, content: content.replace(/ \p{Cf}+$/u, '') });
            return { id: `post-${posts.length}`, channelId: id, createdAt: new Date() };
        },
        sendTyping: async () => undefined,
        messages:   { fetch: async () => new Map() },
    });
    const channels = new Map([DM, ADMIN].map(id => [String(id), channelOf(id)]));
    // eslint-disable-next-line unicorn/prefer-event-target -- discord.js emits through Node's EventEmitter
    const emitter = (): EventEmitter => new EventEmitter();
    const client = Object.assign(emitter(), {
        login:    async () => 'token',
        destroy:  async () => undefined,
        isReady:  () => true,
        rest:     emitter(),
        user:     { id: BOT, tag: 'Izzy#1', setPresence: () => undefined, setActivity: () => undefined },
        guilds:   { cache: new Map() },
        channels: { cache: channels, fetch: async (id: string) => channels.get(id) },
        users:    { fetch: async () => ({ createDM: async () => channels.get(DM) }) },
    });
    return {
        client: client as unknown as Client, // boundary cast: only the parts of a client that the application uses exist
        events: client as EventEmitter,
        posts,
        gate,
        /** Craig writes `content` to Izzy in their direct-message channel. */
        say:    (content: string) => client.emit('messageCreate', {
            id:               '700000000000000009',
            content,
            cleanContent:     content,
            author:           { id: CRAIG, bot: false, username: 'craig', displayName: 'Craig' },
            member:           null,
            channel:          channels.get(DM),
            channelId:        DM,
            guild:            null,
            guildId:          null,
            createdAt:        new Date(),
            createdTimestamp: Date.now(),
            attachments:      new Map(),
            embeds:           [],
            reference:        null,
            mentions:         { users: new Map(), has: () => false },
            messageSnapshots: new Map(),
            stickers:         new Map(),
            react:            async () => undefined,
            reactions:        { cache: new Map() },
        }),
    };
}

type Row = Record<string, unknown>;

/** Saves the environment, and returns what puts it back. In place, because env-var keeps a reference to this very object. */
function preserveEnvironment(): () => void {
    const saved = { ...process.env };
    return () => {
        for(const name of Object.keys(process.env).filter(key => !(key in saved))) {
            delete process.env[name];
        }
        Object.assign(process.env, saved);
    };
}

/** Saves the database key that `withholdDatabaseKey` keeps on the global object, and returns what puts it back. */
function preserveDatabaseKey(): () => void {
    const host = globalThis as { __isambardDatabaseEncryptionKey?: string };
    const saved = host.__isambardDatabaseEncryptionKey;
    return () => {
        if(saved === undefined) {
            delete host.__isambardDatabaseEncryptionKey;
        } else {
            host.__isambardDatabaseEncryptionKey = saved;
        }
    };
}

describe('an application whose bot becomes ready', () => {
    let app: App | undefined;
    let db: Database;
    let discord: ReturnType<typeof fakeDiscord>;
    let sessions: FakeQuery[];
    let restore: (() => void)[] = [];
    /** What the database held when it was closed: the last moment at which anything could be saved. */
    let savedAtClose: { journal: Row[], outbox: Row[], resume: Row[], sessionsClosed: number } | undefined;

    beforeEach(() => {
        app = undefined;
        savedAtClose = undefined;
        const query = mockQuery.getMockImplementation()!;
        restore = [
            preserveEnvironment(),
            preserveDatabaseKey(),
            // Put back by hand, because a reset leaves the shared mock without its default generator.
            () => mockQuery.mockReset().mockImplementation(query),
        ];
        jest.useFakeTimers();
    });

    afterEach(async () => {
        // Big steps, so that a stop after a failed test does not wait for the turn that the test left open.
        const [stopped] = await Promise.allSettled([app && finish(stop(), 10_000)]);
        // Everything goes back first, also when the set-up or the stop failed.
        jest.restoreAllMocks();
        jest.useRealTimers();
        for(const undo of restore) {
            undo();
        }
        if(stopped.status === 'rejected') {
            throw stopped.reason;
        }
    });

    /** Builds the application over an empty database, which a test can then fill before the start. */
    async function build(config: Config = CONFIG): Promise<void> {
        mockLogger.error.mockClear();
        discord = fakeDiscord();
        const { queryFn, instances } = fakeQueryFn();
        sessions = instances;
        mockQuery.mockImplementation(queryFn as unknown as Parameters<typeof mockQuery.mockImplementation>[0]); // boundary cast: the shared mock has the type of its default generator
        const openDatabase = mockAppDatabase();
        jest.spyOn(discordClientModule, 'createDiscordClient').mockReturnValue(discord.client);
        jest.spyOn(registerCommandsModule, 'registerAllCommands').mockResolvedValue(undefined);
        jest.spyOn(pluginLoader, 'loadPlugins').mockResolvedValue([]);
        jest.spyOn(configLoader, 'loadConfig').mockReturnValue(config);
        app = await createApp();
        db = openDatabase.mock.results[0].value as Database;
        const close = db.close.bind(db);
        jest.spyOn(db, 'close').mockImplementation((...args) => {
            savedAtClose = {
                journal:        journal(),
                outbox:         outbox(),
                resume:         db.query<Record<string, unknown>, []>('SELECT role, session_id AS sessionId FROM session_resume').all(),
                sessionsClosed: sessions.filter(session => session.closeCalls > 0).length,
            };
            close(...args);
        });
    }

    /** The journal's entries, oldest first, without the time and the daily cost snapshots. */
    function journal(): Row[] {
        return db.query<{ role: string, entry: string }, []>("SELECT role, entry FROM session_journal WHERE type <> 'cost_ceiling_snapshot' ORDER BY id").all()
            .map(({ role, entry }) => {
                const { at: _at, ...rest } = JSON.parse(entry) as Row;
                return { ...rest, role };
            });
    }

    /** The text and destination of every message that waits in the outbox. */
    function outbox(): Row[] {
        return db.query<Row, []>("SELECT item ->> 'destination' AS channel, item ->> '$.payload.text' AS content FROM outbox ORDER BY seq").all();
    }

    /** Starts the application, and plays Discord until the session has read its opening prompt. */
    async function startOpening(): Promise<FakeQuery> {
        await app!.start();
        discord.events.emit('clientReady', discord.client);
        return opening(0);
    }

    /** Waits until session number `index` has read its opening prompt. */
    async function opening(index: number): Promise<FakeQuery> {
        await until(`session ${index} is prompted`, () => sessions.length === index + 1 && sessions[index].consumedPrompts.length === 1);
        return sessions[index];
    }

    /** Starts the application, and plays Discord and the SDK until messages are handled. */
    async function becomeReady(): Promise<FakeQuery> {
        const session = await startOpening();
        session.emit(frames.init(SESSION));
        session.emitAck(session.consumedPrompts[0]);
        await until('messages are handled', () => discord.events.listenerCount('messageCreate') > 0);
        return session;
    }

    /** Craig writes `text`, and the session reads it as its next prompt. */
    async function ask(session: FakeQuery, text: string): Promise<void> {
        discord.say(text);
        await until('the message reaches the session', () => session.consumedPrompts.length === 2);
        expect(JSON.stringify(session.consumedPrompts[1].message.content)).toContain(text);
    }

    /** Starts to stop the application; `done` tells whether the stop has finished. */
    function stop(): { done: boolean, finished: Promise<void> } {
        const stopping = { done: false, finished: app!.stop() };
        void Promise.allSettled([stopping.finished]).then(() => {
            stopping.done = true;
            return undefined;
        });
        return stopping;
    }

    /** Plays time until the stop has finished; fails when the stop does. */
    async function finish(stopping: ReturnType<typeof stop>, stepMs?: number): Promise<void> {
        await until('the stop finishes', () => stopping.done, stepMs);
        await stopping.finished;
    }

    test('a message is answered once in its own channel and journaled, and a stop closes the session before the database', async () => {
        await build();
        const session = await becomeReady();
        expect(session.receivedParams!.options).toMatchObject({ model: 'main', fallbackModel: 'fallback' });
        await ask(session, 'Hello Izzy');
        session.emit(frames.resultSuccess({ result: 'Hello Craig' }));
        await until('the delivery is journaled', () => journal().length === 4);

        expect(discord.posts).toEqual([{ channel: DM, content: 'Hello Craig' }]);
        await finish(stop());

        const { envelopeId } = savedAtClose!.journal[1];
        expect(savedAtClose).toEqual({
            journal: [
                { role: 'conversation', type: 'session_opened', sessionId: SESSION, outcome: 'fresh', cause: 'boot' },
                { role: 'conversation', type: 'envelope_submitted', envelopeId, kind: 'discord', channelId: DM },
                { role: 'conversation', type: 'turn_completed', envelopeId, kind: 'discord', responseText: 'Hello Craig' },
                { role: 'conversation', type: 'response_delivered', envelopeId, channelId: DM, messageIds: ['post-1'], disposition: 'sent' },
                { role: 'conversation', type: 'session_ended', sessionId: SESSION },
                { role: 'conversation', type: 'shutdown' },
            ],
            outbox:         [],
            resume:         [{ role: 'conversation', sessionId: SESSION }],
            sessionsClosed: 1,
        });
    });

    // Craig's own turn is interrupted at once instead (see DiscordBot.stop): the next start replays his message.
    test('a stop waits for a turn that a waiting notice started, and its answer is posted and journaled before the database closes', async () => {
        await build();
        const at = new Date().toISOString();
        await new ChannelRegistryBackend(db).upsertChannel({ channelId: ADMIN, guildId: DM_SCOPE, isMuted: false, isWellKnown: 'fallback', createdAt: at, updatedAt: at });
        db.query('INSERT INTO pending_notices (notice) VALUES (?)').run(JSON.stringify({ source: 'outbox', key: 'lost-1', text: 'A message was lost', wake: true, at }));
        const session = await becomeReady();
        await until('the notice reaches the session', () => session.consumedPrompts.length === 2);
        expect(JSON.stringify(session.consumedPrompts[1].message.content)).toContain('A message was lost');

        const stopping = stop();
        await settle();
        expect([stopping.done, session.interruptCalls, session.closeCalls, savedAtClose]).toEqual([false, 0, 0, undefined]);

        session.emit(frames.resultSuccess({ result: 'I will send it again' }));
        await finish(stopping);
        expect(discord.posts).toEqual([{ channel: ADMIN, content: 'Reply to a host notification:\nI will send it again' }]);
        expect(savedAtClose!.journal.map(entry => entry.type)).toEqual(['session_opened', 'envelope_submitted', 'turn_completed', 'response_delivered', 'session_ended', 'shutdown']);
    });

    test('a stop while the session is still opening closes that session before the database', async () => {
        await build();
        const session = await startOpening();
        const stopping = stop();
        await settle();
        expect([stopping.done, savedAtClose]).toEqual([false, undefined]);

        session.emit(frames.init(SESSION));
        await finish(stopping);
        expect(savedAtClose!.sessionsClosed).toBe(1);
        expect(savedAtClose!.journal.map(entry => entry.type)).toEqual(['session_opened', 'session_ended', 'shutdown']);
    });

    test('a stop cuts short a start that is still under way: a bot that becomes ready later opens no session', async () => {
        await build();
        const commands = Promise.withResolvers<undefined>();
        const registering = jest.spyOn(registerCommandsModule, 'registerAllCommands').mockReturnValue(commands.promise);
        const starting = app!.start();
        await until('the start registers the commands', () => registering.mock.calls.length > 0);

        const stopping = stop();
        discord.events.emit('clientReady', discord.client);
        await settle();
        const whileStarting = [stopping.done, savedAtClose, sessions.length];

        // A session that opened by mistake gets its answer, and nothing is checked before the stop has
        // finished: an open that is never answered would end the whole test run at its time limit.
        for(const session of sessions) {
            session.emit(frames.init(SESSION));
        }
        commands.resolve(undefined);
        await starting;
        await finish(stopping);
        expect(whileStarting).toEqual([false, undefined, 0]);
        expect(savedAtClose).toEqual({ journal: [], outbox: [], resume: [], sessionsClosed: 0 });
        expect(sessions).toEqual([]);
    });

    test('a message that a tool is still sending at the stop, and that then fails, is in the outbox before the database closes', async () => {
        await build();
        const session = await becomeReady();
        const post = Promise.withResolvers<undefined>();
        const sending = jest.fn(() => post.promise);
        discord.gate.accept = sending;
        const tools = session.receivedParams!.options.mcpServers!.discord as McpSdkServerConfigWithInstance;
        const answer = callSdkTool(tools, 'sendDiscordMessage', { channelId: DM, content: 'On my way' });
        await until('the tool sends', () => sending.mock.calls.length > 0);

        const stopping = stop();
        await settle();
        expect([stopping.done, savedAtClose]).toEqual([false, undefined]);
        post.reject(Object.assign(new Error('Service Unavailable'), { status: 503 }));
        await finish(stopping);

        expect(savedAtClose!.outbox).toEqual([{ channel: DM, content: 'On my way' }]);
        const { content: [told] } = await answer;
        expect(JSON.parse(textContent(told))).toMatchObject({ success: true, status: 'queued' });
    });

    test('an answer that the process before it finished but never sent goes to its own channel once, and one that was sent does not go again', async () => {
        await build();
        const at = new Date(Date.now() - 60_000);
        const before = new SessionJournalBackend(db);
        for(const [envelopeId, responseText] of [['env-lost', 'The photos are ready'], ['env-sent', 'The bins go out tonight']]) {
            // eslint-disable-next-line no-await-in-loop -- the journal is an ordered list
            await before.append('conversation', { type: 'envelope_submitted', envelopeId, kind: 'discord', channelId: DM, at });
            // eslint-disable-next-line no-await-in-loop -- the journal is an ordered list
            await before.append('conversation', { type: 'turn_completed', envelopeId, kind: 'discord', responseText, at });
        }
        await before.append('conversation', { type: 'response_delivered', envelopeId: 'env-sent', channelId: DM, messageIds: ['post-0'], disposition: 'sent', at });

        await becomeReady();
        await until('the answer is posted', () => discord.posts.length > 0);
        await settle();
        await finish(stop());

        expect(discord.posts).toEqual([{ channel: DM, content: 'The photos are ready' }]);
        expect(savedAtClose!.journal.filter(entry => entry.type === 'response_delivered')).toEqual([
            { role: 'conversation', type: 'response_delivered', envelopeId: 'env-sent', channelId: DM, messageIds: ['post-0'], disposition: 'sent' },
            { role: 'conversation', type: 'response_delivered', envelopeId: 'env-lost', channelId: DM, messageIds: ['post-1'], disposition: 'sent' },
        ]);
    });

    test('with perch on, each session resumes its own id, and saves and journals under its own role', async () => {
        await build({ ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } });
        const saved = new SessionResumeBackend(db);
        await saved.setSessionIdForRole('conversation', SESSION);
        await saved.setSessionIdForRole('perch', PERCH_SESSION);

        const conversation = await startOpening();
        conversation.emit(frames.init(SESSION));
        const perch = await opening(1);
        perch.emit(frames.init(PERCH_SESSION));
        await until('messages are handled', () => discord.events.listenerCount('messageCreate') > 0);
        await finish(stop());

        expect([conversation, perch].map(session => session.receivedParams!.options)).toMatchObject([
            { title: 'Izzy-main', resume: SESSION },
            { title: 'Izzy-perch', resume: PERCH_SESSION },
        ]);
        expect(savedAtClose!.resume).toEqual([
            { role: 'conversation', sessionId: SESSION },
            { role: 'perch', sessionId: PERCH_SESSION },
        ]);
        expect(savedAtClose!.journal.filter(entry => entry.type === 'session_opened')).toEqual([
            { role: 'conversation', type: 'session_opened', sessionId: SESSION, outcome: 'resumed', cause: 'boot' },
            { role: 'perch', type: 'session_opened', sessionId: PERCH_SESSION, outcome: 'resumed', cause: 'boot' },
        ]);
    });

    /** The process of the open session number `index` dies and cannot be resumed. Returns the last attempt to replace it, still opening. */
    async function loseAllButTheLastAttempt(index: number): Promise<FakeQuery> {
        const next = sessions.length;
        sessions[index].fail(new Error('the CLI crashed'));
        const resumed = await opening(next);
        resumed.fail(new Error('the CLI does not start'));
        return opening(next + 1);
    }

    /** The process of the open session number `index` dies, and neither attempt to replace it starts. */
    async function lose(index: number): Promise<void> {
        const fresh = await loseAllButTheLastAttempt(index);
        fresh.fail(new Error('the CLI does not start'));
    }

    test('a conversation session that cannot be reopened is reported to Craig, and the application stops and exits with code 1', async () => {
        const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
        await build();
        await becomeReady();
        await lose(0);
        await until('the process ends', () => exit.mock.calls.length > 0);

        expect(exit.mock.calls).toEqual([[1]]);
        expect(discord.posts).toEqual([{ channel: ADMIN, content: expect.stringMatching(new RegExp(`^<@${CRAIG}> Izzy's conversation session ended at <t:\\d+:f> and could not be reopened, so Izzy shut down\\.`)) }]);
        expect(savedAtClose!.journal.map(entry => entry.type)).toEqual(['session_opened', 'session_ended', 'shutdown']);
        expect(sessions).toHaveLength(3);
    });

    test('a perch session that cannot be reopened is reported to Craig and starts no more slots, and Izzy still answers', async () => {
        const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
        await build({ ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } });
        const conversation = await startOpening();
        conversation.emit(frames.init(SESSION));
        const perch = await opening(1);
        perch.emit(frames.init(PERCH_SESSION));
        await until('messages are handled', () => discord.events.listenerCount('messageCreate') > 0);
        await lose(1);
        await until('Craig is told', () => discord.posts.length > 0);

        expect(discord.posts).toEqual([{ channel: ADMIN, content: expect.stringMatching(new RegExp(`^<@${CRAIG}> Izzy's perch session ended at <t:\\d+:f> and could not be reopened\\.`)) }]);
        mockLogger.info.mockClear();
        jest.advanceTimersByTime(3 * 3_600_000);
        await settle();
        expect(mockLogger.info).not.toHaveBeenCalledWith(expect.anything(), 'Starting perch slot');

        await ask(conversation, 'Hello Izzy');
        conversation.emit(frames.resultSuccess({ result: 'Hello Craig' }));
        await until('the answer is posted', () => discord.posts.length === 2);
        expect(discord.posts[1]).toEqual({ channel: DM, content: 'Hello Craig' });
        expect(exit).not.toHaveBeenCalled();
    });

    test('a report of a lost session that the admin channel cannot take is logged as an error', async () => {
        jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
        await build();
        await becomeReady();
        jest.spyOn(discord.client.channels, 'fetch').mockResolvedValue(null);
        await lose(0);
        await until('the process ends', () => jest.mocked(process.exit).mock.calls.length > 0);

        expect(discord.posts).toEqual([]);
        expect(savedAtClose!.outbox).toEqual([]);
        expect(mockLogger.error).toHaveBeenCalledWith({ error: expect.stringContaining(ADMIN), msg: 'Could not tell the owner that a session was lost' });
    });

    // The stop that is under way closes the sessions and the database, so an exit here would cut it short.
    test.each([['conversation', 0], ['perch', 1]] as const)('a %s session that is lost after a stop has begun is not reported and does not end the process', async (_name, index) => {
        const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
        await build({ ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } });
        const conversation = await startOpening();
        conversation.emit(frames.init(SESSION));
        const perch = await opening(1);
        perch.emit(frames.init(PERCH_SESSION));
        await until('messages are handled', () => discord.events.listenerCount('messageCreate') > 0);
        const lastAttempt = await loseAllButTheLastAttempt(index);

        const stopping = stop();
        lastAttempt.fail(new Error('the CLI does not start'));
        await finish(stopping);

        expect(exit).not.toHaveBeenCalled();
        expect(discord.posts).toEqual([]);
        expect(savedAtClose!.outbox).toEqual([]);
    });

    test('a session that is lost while a stop waits for the start to finish does not end the process', async () => {
        const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
        await build();
        const commands = Promise.withResolvers<undefined>();
        jest.spyOn(registerCommandsModule, 'registerAllCommands').mockReturnValue(commands.promise);
        const starting = app!.start();
        await until('the application registers its commands', () => jest.mocked(registerCommandsModule.registerAllCommands).mock.calls.length > 0);
        discord.events.emit('clientReady', discord.client);
        const session = await opening(0);
        session.emit(frames.init(SESSION));
        await until('messages are handled', () => discord.events.listenerCount('messageCreate') > 0);
        const lastAttempt = await loseAllButTheLastAttempt(0);

        const stopping = stop();
        lastAttempt.fail(new Error('the CLI does not start'));
        await settle();
        expect([stopping.done, savedAtClose]).toEqual([false, undefined]);
        commands.resolve(undefined);
        await starting;
        await finish(stopping);

        expect(exit).not.toHaveBeenCalled();
        expect(discord.posts).toEqual([]);
        expect(savedAtClose!.outbox).toEqual([]);
    });

    test('a message queued while Discord was away is posted once Discord comes online', async () => {
        await build();
        await new OutboxBackend(db).enqueue({
            id:          crypto.randomUUID(),
            createdAt:   new Date().toISOString(),
            type:        'agent_response',
            service:     'discord',
            destination: DM,
            payload:     { text: 'Sent while you were away' },
            priority:    'high',
            dedupeKey:   'waiting',
            progress:    { attemptCount: 0, deliveryToken: 'waiting' },
            epoch:       0,
        });
        await settle();
        expect(discord.posts).toEqual([]);

        await app!.start();
        await until('the outbox is empty', () => outbox().length === 0);
        expect(discord.posts).toEqual([{ channel: DM, content: 'Sent while you were away' }]);
    });
});
