/**
 * The whole application with a bot that becomes ready: a message goes in and a reply comes out.
 * Only the Agent SDK, the Discord client, the configuration file and the database file are fakes,
 * so a part that `src/index.ts` or `bot.ts` forgets to connect shows here and nowhere else.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { Collection, type Client } from 'discord.js';
import { writeChannel } from '../helpers/channel-rows';
import { eventLoopTurn } from '../helpers/event-loop';
import { fakeQueryFn, type FakeQuery } from '../helpers/fake-query';
import { networkGuard } from '../helpers/network-guard';
import * as frames from '../helpers/sdk-frames';
import { callSdkTool } from '../helpers/sdk-mcp-client';
import { mockAppDatabase, TEST_APP_DB_PATH } from '../helpers/sqlite-test-db';
import { mockLogger, mockQuery, textContent } from '../setup';
import { createChannelId, type ChannelId } from '@/agent/types';
import * as configLoader from '@/config/loader';
import { perchConfigSchema, sessionConfigSchema, type Config } from '@/config/schemas';
import { ChannelNotAccessibleError } from '@/errors';
import { createApp, type App } from '@/index';
import { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import * as discordClientModule from '@/integrations/discord/client';
import { CheckpointManager, InboxManager } from '@/integrations/discord/inbox';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import * as registerCommandsModule from '@/integrations/discord/register-commands';
import { createGuildId, DM_SCOPE, type ChannelScope } from '@/integrations/discord/types';
import { OutboxBackend } from '@/services';
import * as storage from '@/storage';
import { OperationalStateBackend, SessionJournalBackend, SessionResumeBackend } from '@/storage';
import { createSessionId } from '@/storage/session-resume/types';

const BOT = '999999999999999999';
const CRAIG = '423276934781468692';
const DM = createChannelId('800000000000000001');
const ADMIN = createChannelId('800000000000000002');
const GARDEN = createChannelId('800000000000000003');
const SLOW = createChannelId('800000000000000004');
const HOME = createGuildId('111222333444555666');
const AT = '2026-01-01T00:00:00.000Z';
/** The time at which each test starts. The next perch slot is an hour away, so none starts during a test that does not set another time. */
const START = Date.parse('2026-01-15T12:00:00.000Z');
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

    discord:               { botToken: 't',  homeGuildId: HOME },
    agent:                 AGENT,
    session:               sessionConfigSchema.parse({}),
    storage:               { dbPath: TEST_APP_DB_PATH },
    perch:                 perchConfigSchema.parse({ enabled: false, timezone: 'UTC' }),
    adminDiscordUserId:    CRAIG,
    adminDiscordChannelId: ADMIN,
} as unknown as Config; // boundary cast: plain strings stand for the branded ids of a parsed configuration

/** Runs pending promise steps until `condition` holds, and now and then moves the clock by `stepMs` and lets the event loop turn once. A missing step fails instead of waiting for ever. */
async function until(what: string, condition: () => boolean, stepMs = 25): Promise<void> {
    for(let turn = 0; turn < 3000; turn += 1) {
        if(condition()) {
            return;
        }
        // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time
        await Promise.resolve();
        if(turn % 50 === 0) {
            jest.advanceTimersByTime(stepMs);
            // eslint-disable-next-line no-await-in-loop -- a stop waits for a turn of the event loop
            await eventLoopTurn();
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

/**
 * A Discord client that logs in at once and records what is sent to each channel. `history` holds
 * every message that Craig wrote, oldest first, whether or not Izzy received it.
 */
function fakeDiscord(history: { id: string, channelId: string }[] = []) {
    const posts: { channel: string, content: string }[] = [];
    // Runs before each post is accepted; a test replaces it to hold a post back, or to refuse it.
    const gate = { accept: async (): Promise<void> => undefined };
    // What a search of the history rejects with, in every channel or only in `channel`; a test sets it.
    const search: { failure?: Error, channel?: ChannelId } = {};
    // What the fetch of one message by its id rejects with; a test sets it.
    const unfetchable = new Map<string, Error>();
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
        messages:   {
            fetch: async (what: string | { before: string }) => {
                if(typeof what === 'string') {
                    throw unfetchable.get(what) ?? new Error(`the test has no message ${what}`);
                }
                if(search.failure && (search.channel ?? id) === id) {
                    throw search.failure;
                }
                const { before } = what;
                return new Map(history
                    .filter(message => message.channelId === id && BigInt(message.id) < BigInt(before))
                    .toReversed()
                    .map(message => [message.id, message]));
            },
        },
    });
    const channels = new Map<string, ReturnType<typeof channelOf>>([DM, ADMIN].map(id => [String(id), channelOf(id)]));
    const server = { id: HOME, name: 'Home' };
    /** A channel of a server; each has the same name. */
    const serverChannel = (id: string, guildId: string) => ({ ...channelOf(id), type: 0, name: 'garden', guildId, isDMBased: () => false });
    const garden = serverChannel(GARDEN, server.id);
    channels.set(GARDEN, garden);
    const thread = { ...garden, id: '800000000000000005', name: 'roses', parentId: GARDEN, isThread: () => true };
    // The channels whose lookup never ends.
    const hanging = new Set<string>();
    // eslint-disable-next-line unicorn/prefer-event-target -- discord.js emits through Node's EventEmitter
    const emitter = (): EventEmitter => new EventEmitter();
    const client = Object.assign(emitter(), {
        login:    async () => 'token',
        destroy:  async () => undefined,
        isReady:  () => true,
        rest:     emitter(),
        ws:       emitter(),
        user:     { id: BOT, tag: 'Izzy#1', setPresence: () => undefined, setActivity: () => undefined },
        guilds:   { cache: new Map<string, { id: string, name: string, available: boolean, channels: { cache: Map<string, object> } }>() },
        channels: { cache: channels, fetch: async (id: string) => (hanging.has(id) ? Promise.withResolvers<never>().promise : channels.get(id)) },
        users:    { fetch: async () => ({ createDM: async () => channels.get(DM) }) },
    });
    const places = { dm: { channel: channels.get(DM)!, guild: null }, garden: { channel: garden, guild: server }, thread: { channel: thread, guild: server } };
    /** Craig writes `content`, in their direct-message channel unless `place` says otherwise, and Izzy does not receive it. */
    const write = (content: string, place: keyof typeof places = 'dm', more: Record<string, unknown> = {}) => {
        const message = {
            // One millisecond can hold several messages, and none has the lowest id of its millisecond.
            id:               (BigInt(timestampToSnowflake(new Date())) + BigInt(history.length) + 1n).toString(),
            content,
            cleanContent:     content,
            author:           { id: CRAIG, bot: false, username: 'craig', displayName: 'Craig' },
            member:           null,
            ...places[place],
            channelId:        places[place].channel.id,
            guildId:          places[place].guild?.id ?? null,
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
            ...more,
        };
        history.push(message);
        return message;
    };
    /** Discord starts a new session. It can deliver messages from here on, before `shardReady`. */
    const startSession = () => client.ws.emit('READY', { guilds: [...client.guilds.cache.keys()].map(id => ({ id, unavailable: true })) }, 0);
    /** Discord sends the client a server, with all its channels. */
    const sendServer = (id: string, ...channelIds: ChannelId[]) => {
        const cache = new Collection(channelIds.map(channelId => [channelId, channels.get(channelId) ?? serverChannel(channelId, id)]));
        for(const [channelId, channel] of cache) {
            channels.set(channelId, channel);
        }
        const sent = { id, name: `server ${id}`, available: true, channels: { cache } };
        client.ws.emit('GUILD_CREATE', { id }, 0);
        client.guilds.cache.set(id, sent);
        client.emit('guildAvailable', sent);
    };
    return {
        client:         client as unknown as Client, // boundary cast: only the parts of a client that the application uses exist
        events:         client as EventEmitter,
        posts,
        gate,
        hanging,
        history,
        search,
        unfetchable,
        write,
        /** Craig writes `content`, and Izzy receives it at once. */
        say:            (...what: Parameters<typeof write>) => client.emit('messageCreate', write(...what)),
        startSession,
        sendServer,
        /** Discord starts a new session, and the client has all of it at once. */
        replaceSession: () => {
            startSession();
            client.emit('shardReady', 0);
        },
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
            // Put back by hand, because a reset leaves the shared mock without its default generator.
            () => mockQuery.mockReset().mockImplementation(query),
        ];
        jest.useFakeTimers({ now: START });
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
        const openDatabase = mockAppDatabase();
        await launch(config);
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

    /** Builds the application with the present fakes of Discord and the database, and a new one of the SDK. */
    async function launch(config: Config): Promise<void> {
        const { queryFn, instances } = fakeQueryFn();
        sessions = instances;
        mockQuery.mockImplementation(queryFn as unknown as Parameters<typeof mockQuery.mockImplementation>[0]); // boundary cast: the shared mock has the type of its default generator
        jest.spyOn(discordClientModule, 'createDiscordClient').mockReturnValue(discord.client);
        jest.spyOn(registerCommandsModule, 'registerAllCommands').mockResolvedValue(undefined);
        jest.spyOn(configLoader, 'loadConfig').mockReturnValue(config);
        app = await createApp();
    }

    /** Stops the application, or lets the stop that is under way end, and builds the next one over what the first one left in the database and in Discord. */
    async function rebuild(config: Config = CONFIG, stopping?: ReturnType<typeof stop>): Promise<void> {
        const closing = jest.spyOn(db, 'close');
        const close = closing.getMockImplementation()!;
        // The database is in memory only, so a real close would empty it.
        closing.mockImplementation(() => undefined);
        // Big steps, because a stop waits a while for a turn that has not ended.
        await finish(stopping ?? stop(), 10_000);
        closing.mockImplementation(close);
        jest.spyOn(storage, 'openExistingDatabase').mockReturnValue(db);
        discord = fakeDiscord(discord.history);
        await launch(config);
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
        await sessionsAttached();
        return session;
    }

    /** As {@link becomeReady}, for an application with perch. `opened` runs while the sessions still open. */
    async function becomeReadyWithPerch(opened?: () => Promise<void>): Promise<{ conversation: FakeQuery, perch: FakeQuery }> {
        const conversation = await startOpening();
        await opened?.();
        conversation.emit(frames.init(SESSION));
        conversation.emitAck(conversation.consumedPrompts[0]);
        const perch = await opening(1);
        perch.emit(frames.init(PERCH_SESSION));
        perch.emitAck(perch.consumedPrompts[0]);
        await sessionsAttached();
        return { conversation, perch };
    }

    /** Waits until the bot has the opened sessions; the listener for a lost server is the last part that it adds then. */
    async function sessionsAttached(): Promise<void> {
        await until('the sessions are attached', () => discord.events.listenerCount('guildDelete') > 0);
    }

    /** Every prompt that the session read after its opening one and has to answer, as text. A note that it only has to know, such as that a perch slot started, is not one. */
    const prompts = (session: FakeQuery): string[] => session.consumedPrompts.slice(1).filter(prompt => prompt.shouldQuery !== false).map(prompt => JSON.stringify(prompt.message.content));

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

    /** Stores a server channel in which nothing was received yet. */
    async function storeChannel(channelId: ChannelId, isMuted: boolean, isWellKnown?: 'perch-time'): Promise<void> {
        writeChannel(db, { channelId, guildId: HOME, isMuted, isWellKnown, createdAt: AT, updatedAt: AT });
    }

    /** Ends each turn as it comes, and acknowledges each note, until there is no new one for 20 seconds: a slow channel can hold a search up for 15. Returns all {@link prompts}. */
    async function answerAll(session: FakeQuery): Promise<string[]> {
        for(let read = session.consumedPrompts.length, idle = 0; idle < 20; idle += 1) {
            // eslint-disable-next-line no-await-in-loop -- one turn after the other
            await settle();
            jest.advanceTimersByTime(1000);
            const added = session.consumedPrompts.slice(read);
            if(added.length > 0) {
                read += added.length;
                idle = 0;
            }
            for(const note of added.filter(prompt => prompt.shouldQuery === false)) {
                session.emitAck(note);
            }
            session.emit(frames.resultSuccess({ result: '@@NO_RESPONSE@@' }));
        }
        return prompts(session);
    }

    /** The next process starts; Discord does not know the channel `unknown` during its life. Returns what its session is told. */
    async function restart(unknown?: ChannelId): Promise<string[]> {
        await rebuild();
        if(unknown) {
            discord.client.channels.cache.delete(unknown);
        }
        return answerAll(await becomeReady());
    }

    /** Izzy marks the whole direct-message channel as read with their tool. */
    async function markRead(session: FakeQuery): Promise<void> {
        await callSdkTool(session.receivedParams!.options.mcpServers!.inbox as McpSdkServerConfigWithInstance, 'markChannelRead', { channelId: DM });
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
        writeChannel(db, { channelId: ADMIN, guildId: DM_SCOPE, isMuted: false, isWellKnown: 'fallback', createdAt: at, updatedAt: at });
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
        await saved.save('conversation', SESSION);
        await saved.save('perch', PERCH_SESSION);

        const conversation = await startOpening();
        conversation.emit(frames.init(SESSION));
        const perch = await opening(1);
        perch.emit(frames.init(PERCH_SESSION));
        await sessionsAttached();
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

    test('a first direct message that arrives while the session still opens is saved as received at once, and then answered once', async () => {
        await build();
        const session = await startOpening();
        discord.say('Hello Izzy');
        const checkpoints = new CheckpointManager({ store: new OperationalStateBackend(db) });
        await settle();
        const [{ id }] = discord.history;
        expect(await checkpoints.load(DM)).toMatchObject({ lastSeenMessageId: id, handled: { messageId: String(BigInt(id) - 1n) } });
        expect(prompts(session)).toEqual([]);

        session.emit(frames.init(SESSION));
        session.emitAck(session.consumedPrompts[0]);
        await until('the message reaches the session', () => prompts(session).length === 1);
        session.emit(frames.resultSuccess({ result: 'Hello Craig' }));
        await until('the answer is posted', () => discord.posts.length === 1);
        await settle();

        expect(prompts(session)).toEqual([expect.stringContaining('Hello Izzy')]);
        expect(discord.posts).toEqual([{ channel: DM, content: 'Hello Craig' }]);
    });

    test('a message with only an attachment that arrives while the session still opens is answered once, with its attachment, although a search finds it too', async () => {
        await build();
        const session = await startOpening();
        const attachments = new Map([['1', { url: 'https://cdn.discordapp.com/photo.png', name: 'photo.png', contentType: 'image/png', size: 10, width: 1, height: 1 }]]);
        discord.say('', 'dm', { attachments });
        await settle();
        session.emit(frames.init(SESSION));
        session.emitAck(session.consumedPrompts[0]);
        await until('the message reaches the session', () => prompts(session).length === 1);
        session.emit(frames.resultSuccess({ result: 'A nice photo' }));
        await until('the answer is posted', () => discord.posts.length === 1);
        await settle();

        // The download fails, because the test has no network; Izzy is told of the attachment.
        expect(prompts(session)).toEqual([expect.stringContaining('photo.png')]);
        expect(networkGuard.takeRequests()).toEqual(['https://cdn.discordapp.com/photo.png']);
    });

    test.each([['is not stored yet', false], ['is stored as not muted', true]])('ordinary messages in the admin review channel, sent while the session still opens, never reach Izzy when the channel %s; a mention there does', async (_state, isStored) => {
        await build({ ...CONFIG, adminDiscordChannelId: GARDEN });
        if(isStored) {
            writeChannel(db, { channelId: GARDEN, guildId: HOME, isMuted: false, createdAt: AT, updatedAt: AT });
        }
        await app!.start();
        discord.events.emit('clientReady', discord.client);
        discord.say('I approve of the roses', 'garden');
        const session = await opening(0);
        discord.say('And of the tulips', 'garden');
        discord.say(`<@${BOT}> water them`, 'garden');
        session.emit(frames.init(SESSION));
        session.emitAck(session.consumedPrompts[0]);
        await until('the mention reaches the session', () => prompts(session).length === 1);
        session.emit(frames.resultSuccess({ result: 'Done' }));
        await until('the answer is posted', () => discord.posts.length === 1);
        await settle();

        expect(prompts(session)).toEqual([expect.stringContaining('water them')]);
        expect(prompts(session)[0]).not.toMatch(/roses|tulips/);
    });

    test('an ordinary message and then a mention, sent at once, reach the session in that order', async () => {
        await build();
        const session = await becomeReady();
        await settle();
        discord.say('The roses are out', 'garden');
        discord.say(`<@${BOT}> water them`, 'garden');
        await until('a message reaches the session', () => prompts(session).length === 1);

        expect(prompts(session)[0]).toContain('The roses are out');
        expect(prompts(session)[0]).not.toContain('water them');
    });

    test('a perch-time channel whose lookup hangs does not hold back the other messages', async () => {
        await build({ ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } });
        discord.hanging.add(SLOW);
        writeChannel(db, { channelId: SLOW, guildId: HOME, isMuted: false, isWellKnown: 'perch-time', createdAt: AT, updatedAt: AT });
        const conversation = await startOpening();
        conversation.emit(frames.init(SESSION));
        conversation.emitAck(conversation.consumedPrompts[0]);
        const perch = await opening(1);
        perch.emit(frames.init(PERCH_SESSION));
        await sessionsAttached();
        discord.say('Hello Izzy');

        // The search of the slow channel ends after 15 seconds.
        await until('the message reaches the session', () => prompts(conversation).length === 1, 1000);
        expect(prompts(conversation)).toEqual([expect.stringContaining('Hello Izzy')]);
    });

    test('unanswered messages, undelivered replies and lost tasks are recovered at a start that cannot read the list of the channels', async () => {
        await build();
        await becomeReady();
        discord.say('Hello Izzy');
        await settle();
        await rebuild();
        const at = new Date(Date.now() - 60_000);
        const before = new SessionJournalBackend(db);
        await before.append('conversation', { type: 'envelope_submitted', envelopeId: 'env-lost', kind: 'discord', channelId: DM, at });
        await before.append('conversation', { type: 'turn_completed', envelopeId: 'env-lost', kind: 'discord', responseText: 'The photos are ready', at });
        await before.append('conversation', { type: 'task_started', taskId: 'task-1', description: 'Index the photos', at });
        const err = new Error('disk I/O error');
        jest.spyOn(ChannelRegistryBackend.prototype, 'getAllChannels').mockImplementation(() => {
            throw err;
        });

        const told = await answerAll(await becomeReady());
        expect(told).toEqual([expect.stringContaining('Hello Izzy'), expect.stringContaining('Replies redelivered for you')]);
        expect(told[1]).toMatch(/Background tasks lost at restart[^#]*Index the photos/);
        expect(discord.posts).toEqual([{ channel: DM, content: 'The photos are ready' }]);
        expect(mockLogger.error.mock.calls).toContainEqual([{ err, msg: 'Cannot search for missed messages at the start: the next search has to find them' }]);
    });

    test('a start that cannot search one channel replays the others and reports, and the next start finds what is in that channel, once', async () => {
        await build();
        await storeChannel(GARDEN, false);
        await becomeReady();
        discord.say('Hello Izzy');
        discord.say('The roses are out', 'garden');
        await settle();
        await rebuild();
        discord.write('Are you there?');
        await new SessionJournalBackend(db).append('conversation', { type: 'task_started', taskId: 'task-1', description: 'Index the photos', at: new Date(Date.now() - 60_000) });
        Object.assign(discord.search, { failure: new Error('read ECONNRESET'), channel: DM });
        jest.advanceTimersByTime(1000);
        const session = await startOpening();
        discord.say('Back again');
        await settle();
        session.emit(frames.init(SESSION));
        session.emitAck(session.consumedPrompts[0]);
        await sessionsAttached();

        const told = await answerAll(session);
        expect(told).toHaveLength(3);
        expect(told[0]).toContain('The roses are out');
        const live = told.find(prompt => prompt.includes('Back again'));
        expect(live).not.toContain('Hello Izzy');
        const report = told.find(prompt => prompt.includes('Index the photos'));
        expect(report).toMatch(new RegExp(`Channels that could not be searched[^#]*${DM}`));
        expect(report).not.toContain(GARDEN);

        const next = await restart();
        expect(next).toEqual([expect.stringContaining('Hello Izzy'), expect.stringContaining('You have 1 unread message across 1 channel.')]);
        expect(next.join('')).not.toMatch(/The roses are out|Back again|could not be searched/);
        expect(await restart()).toEqual([]);
    });

    test.each([
        ['is created while the start is under way', 1000],
        ['was created while Izzy was off', -60_000],
    ])('the first message of a channel that %s is unread mail, although it came before Discord sent the channel', async (_when, offset) => {
        await build();
        const start = Date.now();
        jest.setSystemTime(start + offset);
        const created = createChannelId(timestampToSnowflake(new Date()));
        jest.setSystemTime(start + offset + 1000);
        discord.write('The roses are out', 'garden', { channelId: created });
        jest.setSystemTime(start + 5000);
        discord.sendServer(HOME, created);

        expect(await answerAll(await becomeReady())).toEqual([expect.stringContaining('You have 1 unread message across 1 channel.')]);
        expect(await restart()).toEqual([]);
    });

    describe('while the lookup of one stored channel hangs', () => {
        /** Builds the application with a stored channel whose lookup hangs. */
        async function buildSlow(guildId: ChannelScope): Promise<void> {
            await build();
            discord.hanging.add(SLOW);
            writeChannel(db, { channelId: SLOW, guildId, isMuted: false, createdAt: AT, updatedAt: AT });
        }

        test.each([['direct', DM_SCOPE], ['server', HOME]])('a message in another channel is answered once when the slow one is a %s channel', async (_kind, scope) => {
            await buildSlow(scope);
            const session = await becomeReady();
            discord.say('Hello Izzy');
            await until('the message reaches the session', () => prompts(session).length === 1, 1000);
            session.emit(frames.resultSuccess({ result: 'Hello Craig' }));
            await until('the answer is posted', () => discord.posts.length === 1);
            await settle();

            expect(prompts(session)).toEqual([expect.stringContaining('Hello Izzy')]);
            expect(discord.posts).toEqual([{ channel: DM, content: 'Hello Craig' }]);
        });

        test('Izzy mutes a new channel of the home server by its name, although a stored one of another server has that name, and only a mention there is read from then on', async () => {
            await buildSlow(DM_SCOPE);
            const elsewhere = createChannelId('700000000000000001');
            const other = createGuildId('100000000000000001');
            writeChannel(db, { channelId: elsewhere, guildId: other, isMuted: false, createdAt: AT, updatedAt: AT });
            discord.sendServer(other, elsewhere);
            discord.sendServer(HOME, GARDEN);
            const session = await becomeReady();
            const tools = session.receivedParams!.options.mcpServers!.discord as McpSdkServerConfigWithInstance;
            const { content: [muted] } = await callSdkTool(tools, 'muteChannel', { channelId: '#garden' });
            expect(JSON.parse(textContent(muted))).toEqual({ success: true, channelId: GARDEN, muted: true });
            discord.say('The roses are out', 'garden');
            discord.say(`<@${BOT}> water them`, 'garden');

            expect(await answerAll(session)).toEqual([expect.stringContaining('water them')]);
            expect(prompts(session)[0]).not.toContain('roses');
        });

        test('Izzy cannot send to or mute a channel by its name while the home server, which can have one of that name, is not there; the refusal says why', async () => {
            await buildSlow(DM_SCOPE);
            const elsewhere = createChannelId('700000000000000001');
            discord.sendServer(HOME);
            discord.startSession();
            discord.sendServer(createGuildId('100000000000000001'), elsewhere);
            const session = await becomeReady();
            const tools = session.receivedParams!.options.mcpServers!.discord as McpSdkServerConfigWithInstance;
            const reason = expect.stringContaining('Discord has not sent the home server yet, so the name #garden can mean a wrong channel: give the channel ID instead');

            for(const [name, args] of [['muteChannel', {}], ['sendDiscordMessage', { content: 'The roses are out' }]] as const) {
                // eslint-disable-next-line no-await-in-loop -- one tool after the other
                expect(await callSdkTool(tools, name, { channelId: '#garden', ...args })).toMatchObject({ isError: true, content: [{ text: reason }] });
            }
            expect(discord.posts).toEqual([]);
            const { content: [muted] } = await callSdkTool(tools, 'muteChannel', { channelId: elsewhere });
            expect(JSON.parse(textContent(muted))).toEqual({ success: true, channelId: elsewhere, muted: true });
        });

        test('a muted server channel and a thread in it stay quiet, and a mention there is still read', async () => {
            await buildSlow(HOME);
            writeChannel(db, { channelId: GARDEN, guildId: HOME, isMuted: true, createdAt: AT, updatedAt: AT });
            const session = await becomeReady();
            discord.say('The roses are out', 'garden');
            discord.say('So are the tulips', 'thread');
            discord.say(`<@${BOT}> water them`, 'garden');
            await until('the mention reaches the session', () => prompts(session).length === 1, 1000);
            session.emit(frames.resultSuccess({ result: 'Done' }));
            await until('the answer is posted', () => discord.posts.length === 1);
            await settle();

            expect(prompts(session)).toEqual([expect.stringContaining('water them')]);
            expect(prompts(session)[0]).not.toMatch(/roses are|tulips/);
            expect(discord.posts).toEqual([{ channel: GARDEN, content: 'Done' }]);
        });
    });

    describe('after the connection to Discord was lost', () => {
        /** An application that has answered one direct message, and that then loses the connection for one second before Craig writes. `prepare` runs just before the loss. */
        async function loseConnection(prepare?: () => Promise<void>): Promise<FakeQuery> {
            await build();
            const session = await becomeReady();
            await ask(session, 'Hello Izzy');
            session.emit(frames.resultSuccess({ result: 'Hello Craig' }));
            await until('the answer is posted', () => discord.posts.length === 1);
            await prepare?.();
            discord.events.emit('shardReconnecting', 0);
            jest.advanceTimersByTime(1000);
            return session;
        }

        const ONE_UNREAD = 'You have 1 unread message across 1 channel.';

        /** Discord gets a new connection. Returns what the session is then told. */
        async function reconnect(session: FakeQuery): Promise<string> {
            discord.replaceSession();
            await until('the catch-up reaches the session', () => session.consumedPrompts.length === 3, 1000);
            return JSON.stringify(session.consumedPrompts[2].message.content);
        }

        test('a missed message is found while the lookup of another channel hangs', async () => {
            const session = await loseConnection(async () => {
                discord.hanging.add(SLOW);
                await storeChannel(SLOW, true);
            });
            discord.write('Are you there?');
            expect(await reconnect(session)).toContain(ONE_UNREAD);
        });

        test('a missed message is found in a channel in which nothing was received before the loss', async () => {
            const session = await loseConnection(() => storeChannel(GARDEN, false));
            discord.write('The roses are out', 'garden');
            expect(await reconnect(session)).toContain(ONE_UNREAD);
        });

        test('a missed message is found in a channel that was not stored when Izzy started', async () => {
            await build();
            discord.sendServer(HOME, GARDEN);
            const session = await becomeReady();
            await ask(session, 'Hello Izzy');
            session.emit(frames.resultSuccess({ result: 'Hello Craig' }));
            await until('the answer is posted', () => discord.posts.length === 1);
            discord.events.emit('shardReconnecting', 0);
            jest.advanceTimersByTime(1000);
            discord.write('The roses are out', 'garden');
            expect(await reconnect(session)).toContain(ONE_UNREAD);
        });

        test('a missed message is found in a channel that was created while the connection was lost', async () => {
            const session = await loseConnection();
            const created = createChannelId(timestampToSnowflake(new Date()));
            jest.advanceTimersByTime(1000);
            discord.write('The roses are out', 'garden', { channelId: created });
            jest.advanceTimersByTime(1000);
            discord.startSession();
            discord.sendServer(HOME, created);
            discord.events.emit('shardReady', 0);
            expect(await answerAll(session)).toEqual([expect.stringContaining('Hello Izzy'), expect.stringContaining(ONE_UNREAD)]);
        });

        test('a missed message is found in a new channel whose server becomes available only after the new session is ready', async () => {
            const session = await loseConnection();
            discord.write('The roses are out', 'garden');
            discord.replaceSession();
            expect(await answerAll(session)).toEqual([expect.stringContaining('Hello Izzy')]);

            discord.sendServer(HOME, GARDEN);
            expect(await answerAll(session)).toEqual([expect.stringContaining('Hello Izzy'), expect.stringContaining(ONE_UNREAD)]);
        });

        test.each([
            ['is not there yet in the new session', () => {
                discord.events.emit('shardReconnecting', 0);
                discord.replaceSession();
            }],
            ['is not available for a while', () => {
                discord.events.emit('guildUnavailable', discord.client.guilds.cache.get(HOME));
            }],
        ])('a message that is missed while its server %s is reported once, although a newer one comes before the next search', async (_why, loseServer) => {
            await build();
            discord.sendServer(HOME, GARDEN);
            const session = await becomeReady();
            discord.say('Good morning', 'garden');
            loseServer();
            expect(await answerAll(session)).toEqual([expect.stringContaining('Good morning')]);
            discord.write('The roses are out', 'garden');
            jest.advanceTimersByTime(1000);
            const begin = Promise.withResolvers<void>();
            const initialize = CheckpointManager.prototype.initializeIfMissing;
            const starting = jest.spyOn(CheckpointManager.prototype, 'initializeIfMissing').mockImplementationOnce(async function(this: CheckpointManager, ...args) {
                await begin.promise;
                return initialize.apply(this, args);
            });
            discord.sendServer(HOME, GARDEN);
            await until('the search is about to begin', () => starting.mock.calls.length === 1);
            discord.say('So are the tulips', 'garden');
            await until('the new message reaches the session', () => prompts(session).length === 2);
            begin.resolve();

            expect(await answerAll(session)).toEqual([
                expect.stringContaining('Good morning'), expect.stringContaining('So are the tulips'), expect.stringContaining(ONE_UNREAD),
            ]);
            expect(await restart()).toEqual([]);
        });

        test('a live message whose receipt cannot be saved is answered once, also when Izzy marks the channel read meanwhile, and the search does not list it', async () => {
            const session = await loseConnection();
            discord.write('Are you there?');
            expect(await reconnect(session)).toContain(ONE_UNREAD);
            const receipt = Promise.withResolvers<void>();
            jest.spyOn(InboxManager.prototype, 'recordActivity').mockImplementationOnce(() => receipt.promise);
            discord.say('Back again');
            await settle();
            await markRead(session);
            receipt.reject(new Error('disk I/O error'));
            expect(await answerAll(session)).toEqual([
                expect.stringContaining('Hello Izzy'), expect.stringContaining(ONE_UNREAD), expect.stringContaining('Back again'),
            ]);

            discord.events.emit('shardReconnecting', 0);
            discord.replaceSession();
            expect(await answerAll(session)).toHaveLength(3);
        });

        test('a message that Discord delivers again after a new connection is not answered again, and does not hide a missed one', async () => {
            const session = await loseConnection();
            const [answered] = discord.history;
            discord.write('Are you there?');
            jest.advanceTimersByTime(1000);
            discord.startSession();
            discord.events.emit('messageCreate', answered);
            await settle();
            discord.say('Back again');
            await until('the new message reaches the session', () => session.consumedPrompts.length === 3);
            discord.events.emit('shardReady', 0);

            expect(await answerAll(session)).toEqual([
                expect.stringContaining('Hello Izzy'), expect.stringContaining('Back again'), expect.stringContaining(ONE_UNREAD),
            ]);
            expect(await restart()).toEqual([]);
        });

        test('the messages of a short gap are listed as unread mail, and one that arrives before the search is answered once', async () => {
            const session = await loseConnection();
            const missed = [discord.write('Are you there?'), discord.write('It is urgent')];
            jest.advanceTimersByTime(1000);
            // A new session can deliver a message before discord.js calls it ready.
            discord.startSession();
            discord.say('Back again');
            await until('the new message reaches the session', () => session.consumedPrompts.length === 3);
            discord.events.emit('shardReady', 0);
            session.emit(frames.resultSuccess({ result: 'Welcome back' }));
            await until('the catch-up reaches the session', () => session.consumedPrompts.length === 4);

            expect(JSON.stringify(session.consumedPrompts[2].message.content)).toContain('Back again');
            expect(JSON.stringify(session.consumedPrompts[3].message.content)).toContain('You have 2 unread messages across 1 channel.');
            const tools = session.receivedParams!.options.mcpServers!.inbox as McpSdkServerConfigWithInstance;
            const { content: [unread] } = await callSdkTool(tools, 'fetchMessages', { channelId: DM, messageIds: missed.map(message => message.id) });
            expect(JSON.parse(textContent(unread))).toMatchObject({ messages: [{ content: 'Are you there?' }, { content: 'It is urgent' }] });
        });

        test('a connection that resumes needs no search, because Discord then sends the missed events itself', async () => {
            const session = await loseConnection();
            discord.write('Are you there?');
            discord.events.emit('shardResume', 0, 1);
            await settle();

            expect(session.consumedPrompts).toHaveLength(2);
        });

        test('a live message that arrives between the new connection and the search is answered once, and the missed one is unread mail once', async () => {
            const session = await loseConnection();
            discord.write('Are you there?');
            jest.advanceTimersByTime(1000);
            const begin = Promise.withResolvers<void>();
            const initialize = CheckpointManager.prototype.initializeIfMissing;
            const starting = jest.spyOn(CheckpointManager.prototype, 'initializeIfMissing').mockImplementationOnce(async function(this: CheckpointManager, ...args) {
                await begin.promise;
                return initialize.apply(this, args);
            });
            discord.replaceSession();
            await until('the search is about to begin', () => starting.mock.calls.length === 1);
            jest.advanceTimersByTime(1000);
            discord.say('Back again');
            await until('the new message reaches the session', () => session.consumedPrompts.length === 3);
            begin.resolve();

            expect(await answerAll(session)).toEqual([
                expect.stringContaining('Hello Izzy'), expect.stringContaining('Back again'), expect.stringContaining(ONE_UNREAD),
            ]);
            expect(await restart()).toEqual([]);
        });

        test('a missed message that the catch-up could not search is unread mail at the next start, although a later one was answered', async () => {
            const session = await loseConnection();
            discord.write('Are you there?');
            discord.search.failure = new Error('read ECONNRESET');
            discord.replaceSession();
            await settle();
            jest.advanceTimersByTime(1000);
            discord.say('Back again');
            expect(await answerAll(session)).toEqual([expect.stringContaining('Hello Izzy'), expect.stringContaining('Back again')]);

            expect(await restart()).toEqual([expect.stringContaining(ONE_UNREAD)]);
            expect(await restart()).toEqual([]);
        });

        test.each([['before', true], ['after', false]])('a message that is missed during a start is unread mail once, when the new connection comes %s the session has opened', async (_when, isBefore) => {
            await build();
            const session = await startOpening();
            discord.say('Hello Izzy');
            await settle();
            discord.events.emit('shardReconnecting', 0);
            jest.advanceTimersByTime(1000);
            discord.write('Are you there?');
            jest.advanceTimersByTime(1000);
            if(isBefore) {
                discord.replaceSession();
            }
            session.emit(frames.init(SESSION));
            session.emitAck(session.consumedPrompts[0]);
            await sessionsAttached();
            await until('a message reaches the session', () => prompts(session).length === 1);
            if(!isBefore) {
                discord.replaceSession();
            }
            const told = await answerAll(session);

            expect(told).toHaveLength(2);
            expect(told.filter(prompt => prompt.includes('Hello Izzy'))).toHaveLength(1);
            expect(told.filter(prompt => prompt.includes(ONE_UNREAD))).toHaveLength(1);
            // Mail that stays unread as the last message of a channel would be listed again at the next start.
            await markRead(session);
            expect(await restart()).toEqual([]);
        });

        test('a missed message is still reported after a start that could not look its channel up', async () => {
            const session = await loseConnection();
            discord.write('Are you there?');
            discord.search.failure = new Error('read ECONNRESET');
            discord.replaceSession();
            await settle();
            jest.advanceTimersByTime(1000);
            discord.say('Back again');
            expect(await answerAll(session)).toHaveLength(2);

            expect(await restart(DM)).toEqual([]);
            expect(await restart()).toEqual([expect.stringContaining(ONE_UNREAD)]);
            expect(await restart()).toEqual([]);
        });

        test('a missed message is reported once when the new session is lost before it is ready, and then resumes', async () => {
            const session = await loseConnection();
            discord.write('Are you there?');
            jest.advanceTimersByTime(1000);
            discord.startSession();
            discord.say('Back again');
            await until('the new message reaches the session', () => session.consumedPrompts.length === 3);
            discord.events.emit('shardReconnecting', 0);
            jest.advanceTimersByTime(1000);
            discord.events.emit('shardResume', 0, 1);
            // The timer of discord.js for the missing servers survives the loss.
            discord.events.emit('shardReady', 0);

            expect(await answerAll(session)).toEqual([
                expect.stringContaining('Hello Izzy'), expect.stringContaining('Back again'), expect.stringContaining(ONE_UNREAD),
            ]);
            expect(await restart()).toEqual([]);
        });

        test('a missed message is reported when a new session, of whose loss discord.js said nothing, delivers a message before it is ready', async () => {
            await build();
            const session = await becomeReady();
            await ask(session, 'Hello Izzy');
            session.emit(frames.resultSuccess({ result: 'Hello Craig' }));
            await until('the answer is posted', () => discord.posts.length === 1);
            jest.advanceTimersByTime(1000);
            discord.write('Are you there?');
            jest.advanceTimersByTime(1000);
            discord.startSession();
            discord.say('Back again');
            await until('the new message reaches the session', () => session.consumedPrompts.length === 3);
            discord.events.emit('shardReady', 0);

            expect(await answerAll(session)).toEqual([
                expect.stringContaining('Hello Izzy'), expect.stringContaining('Back again'), expect.stringContaining(ONE_UNREAD),
            ]);
            expect(await restart()).toEqual([]);
        });

        test('a live message whose receipt fails does not hide a missed one: that one is unread mail at the next start', async () => {
            const session = await loseConnection();
            discord.write('Are you there?');
            jest.advanceTimersByTime(1000);
            discord.search.failure = new Error('read ECONNRESET');
            const receipt = jest.spyOn(CheckpointManager.prototype, 'updateLastSeen').mockRejectedValueOnce(new Error('database is locked'));
            discord.replaceSession();
            await settle();
            discord.say('Back again');
            await until('the receipt fails', () => receipt.mock.calls.length === 1);
            jest.advanceTimersByTime(1000);
            discord.say('Good');
            const told = await answerAll(session);
            expect(told.join('\n')).toMatch(/Hello Izzy.*\n.*Back again.*\n.*Good/);

            expect(await restart()).toEqual([expect.stringContaining('unread message')]);
        });

        test('a message that Izzy read as unread mail is not answered again when Discord delivers it later', async () => {
            const session = await loseConnection();
            const missed = discord.write('Are you there?');
            expect(await reconnect(session)).toContain(ONE_UNREAD);
            await markRead(session);
            session.emit(frames.resultSuccess({ result: 'Yes, I am here' }));
            discord.events.emit('messageCreate', missed);

            expect(await answerAll(session)).toHaveLength(2);
            // The next message is answered as usual.
            discord.say('Good');
            expect(await answerAll(session)).toEqual([
                expect.stringContaining('Hello Izzy'), expect.stringContaining(ONE_UNREAD), expect.stringContaining('Good'),
            ]);
        });

        test('a message that is missed while Izzy hears of the unread mail of the start is reported after the new connection', async () => {
            await build();
            await storeChannel(GARDEN, false);
            await new CheckpointManager({ store: new OperationalStateBackend(db) }).initializeIfMissing(GARDEN, HOME, new Date().toISOString());
            jest.advanceTimersByTime(1000);
            discord.write('The roses are out', 'garden');
            jest.advanceTimersByTime(1000);
            const session = await becomeReady();
            await until('the unread mail reaches the session', () => prompts(session).length === 1);
            expect(prompts(session)[0]).toContain(ONE_UNREAD);

            discord.events.emit('shardReconnecting', 0);
            jest.advanceTimersByTime(1000);
            discord.write('So are the tulips', 'garden');
            jest.advanceTimersByTime(1000);
            discord.say('And the lilies', 'garden');
            await settle();
            session.emit(frames.resultSuccess({ result: '@@NO_RESPONSE@@' }));
            await settle();
            discord.replaceSession();
            const told = await answerAll(session);

            expect(told).toHaveLength(3);
            expect(told[1]).toContain('And the lilies');
            // The first one is still unread, and Izzy is told of both.
            expect(told[2]).toContain('You have 2 unread messages across 1 channel.');
            expect(await restart()).toEqual([]);
        });
    });

    test('a first direct message whose receipt cannot be saved while the session opens is answered once, and the next start lists it as unread mail', async () => {
        await build();
        const session = await startOpening();
        const receipt = jest.spyOn(CheckpointManager.prototype, 'updateLastSeen').mockRejectedValueOnce(new Error('database is locked'));
        discord.say('Hello Izzy');
        await until('the receipt fails', () => receipt.mock.calls.length === 1);
        jest.advanceTimersByTime(1000);
        session.emit(frames.init(SESSION));
        session.emitAck(session.consumedPrompts[0]);
        await sessionsAttached();

        expect(await answerAll(session)).toEqual([expect.stringContaining('Hello Izzy')]);
        // Nothing stored says that Izzy got it, and a missed message must not be lost.
        expect(await restart()).toEqual([expect.stringContaining('You have 1 unread message across 1 channel.')]);
    });

    test('a reply to Izzy in a muted channel, whose original message is slow to come, reaches the session before a later mention', async () => {
        await build();
        await storeChannel(GARDEN, true);
        const session = await becomeReady();
        await settle();
        const original = Promise.withResolvers<unknown>();
        const fetchReference = mock(() => original.promise);
        discord.say('Yes, the red ones', 'garden', { reference: { messageId: '1' }, fetchReference });
        discord.say(`<@${BOT}> water them`, 'garden');
        await until('the original message is requested', () => fetchReference.mock.calls.length === 1, 0);
        jest.advanceTimersByTime(15_001);
        original.resolve({ author: { id: BOT } });

        expect(await answerAll(session)).toEqual([expect.stringContaining('Yes, the red ones'), expect.stringContaining('water them')]);
    });

    test('an unanswered reply in a muted channel is replayed at the next start when its original message cannot be fetched', async () => {
        await build();
        await storeChannel(GARDEN, true);
        await becomeReady();
        await settle();
        discord.say('Yes, the red ones', 'garden', { reference: { messageId: '1' }, fetchReference: async () => ({ author: { id: BOT } }) });
        discord.say(`<@${BOT}> water them`, 'garden', { mentions: { users: new Map([[BOT, {}]]), has: () => true } });
        await settle();
        await rebuild();
        discord.unfetchable.set('1', Object.assign(new Error('Service Unavailable'), { status: 503 }));
        const told = await answerAll(await becomeReady());

        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/Yes, the red ones.*water them/);
    });

    test('52 direct messages that arrive while the session opens are all submitted, in order, although the first turn is interrupted', async () => {
        await build();
        const session = await startOpening();
        const received = jest.spyOn(InboxManager.prototype, 'recordActivity');
        const sent = Array.from({ length: 52 }, (_, index) => `item-${index + 1}.`);
        for(const text of sent) {
            discord.say(text);
        }
        await until('all messages are received', () => received.mock.calls.length === 52, 0);
        // The gate gets a message just after its receipt.
        await settle();
        session.emit(frames.init(SESSION));
        session.emitAck(session.consumedPrompts[0]);
        await sessionsAttached();
        const told = await answerAll(session);

        expect(told.map(prompt => [...prompt.matchAll(/item-\d+\./g)].map(([text]) => text))).toEqual([sent.slice(0, 1), sent.slice(0, 50), sent.slice(50)]);
        expect(await restart()).toEqual([]);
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
        await sessionsAttached();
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

    test('two messages in the perch channel, whose turns the lost perch session never finishes, go to the conversation in order, and count as handled only once it answers', async () => {
        await build({ ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } });
        await storeChannel(GARDEN, false, 'perch-time');
        const { conversation, perch } = await becomeReadyWithPerch(async () => {
            discord.say('The roses are out', 'garden');
            discord.say('So are the tulips', 'garden');
            await settle();
        });
        await until('the first message reaches the perch session', () => prompts(perch).length === 1);
        expect(prompts(perch)[0]).toContain('The roses are out');
        await lose(1);
        await until('the first message reaches the conversation', () => prompts(conversation).length === 1);
        const checkpoints = new CheckpointManager({ store: new OperationalStateBackend(db) });
        expect((await checkpoints.load(GARDEN))!.handled!.messageId).toBe(String(BigInt(discord.history[0].id) - 1n));

        const told = await answerAll(conversation);
        expect(told[0]).toContain('The roses are out');
        expect(told.at(-1)).toContain('So are the tulips');
        expect((await checkpoints.load(GARDEN))!.handled!.messageId).toBe(discord.history[1].id);
        expect(await restart()).toEqual([]);
    });

    test.each([['is not answered', false], ['is answered', true]])('a message in the perch channel that %s before a stop is replayed at the next start only when it has no answer', async (_state, isAnswered) => {
        const withPerch = { ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } };
        await build(withPerch);
        await storeChannel(GARDEN, false, 'perch-time');
        const { conversation, perch } = await becomeReadyWithPerch();
        await settle();
        discord.say('The roses are out', 'garden');
        await until('the message reaches the perch session', () => prompts(perch).length === 1);
        if(isAnswered) {
            await answerAll(perch);
        }
        expect(prompts(conversation)).toEqual([]);

        await rebuild(withPerch);
        const next = await becomeReadyWithPerch();
        expect(await answerAll(next.conversation)).toEqual(isAnswered ? [] : [expect.stringMatching(/#garden .*The roses are out/s)]);
        expect(prompts(next.perch)).toEqual([]);
    });

    test.each([
        ['just before a perch slot', '13:04:59', false],
        ['during a perch slot', '13:04:59', true],
        ['far from a perch slot', '12:00:00', false],
    ])('a message in the perch channel %s, whose turn ends while the application stops, is answered exactly once', async (_when, time, isDuringSlot) => {
        jest.setSystemTime(Date.parse(`2026-01-15T${time}.000Z`));
        const withPerch = { ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } };
        await build(withPerch);
        await storeChannel(GARDEN, false, 'perch-time');
        const { perch } = await becomeReadyWithPerch();
        await settle();
        if(isDuringSlot) {
            await until('the slot starts', () => prompts(perch).length === 1, 100);
        }
        discord.say('The roses are out', 'garden');
        await settle();
        if(isDuringSlot) {
            perch.emit(frames.resultSuccess({ result: '@@NO_RESPONSE@@' }));
        }
        await until('the message reaches the perch session', () => prompts(perch).some(prompt => prompt.includes('The roses are out')));

        const stopping = stop();
        await settle();
        expect(stopping.done).toBe(false);
        const { posts } = discord;
        perch.emit(frames.resultSuccess({ result: 'I will water them' }));
        await rebuild(withPerch, stopping);
        expect(posts).toEqual([{ channel: GARDEN, content: 'I will water them' }]);
        expect(outbox()).toEqual([]);

        const next = await becomeReadyWithPerch();
        expect(await answerAll(next.conversation)).toEqual([]);
        expect(await answerAll(next.perch)).not.toContainEqual(expect.stringContaining('The roses are out'));
    });

    test('two answers in the perch channel, the second of which waits for a slow post of the first, both go out while the application stops', async () => {
        const withPerch = { ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } };
        await build(withPerch);
        await storeChannel(GARDEN, false, 'perch-time');
        const { perch } = await becomeReadyWithPerch();
        await settle();
        const posting = Promise.withResolvers<undefined>();
        discord.gate.accept = () => posting.promise;
        discord.say('The roses are out', 'garden');
        discord.say('So are the tulips', 'garden');
        await until('the first message reaches the perch session', () => prompts(perch).length === 1);
        perch.emit(frames.resultSuccess({ result: 'I will water the roses' }));
        await until('the second message reaches the perch session', () => prompts(perch).length === 2);

        const stopping = stop();
        await settle();
        perch.emit(frames.resultSuccess({ result: 'I will water the tulips' }));
        await settle();
        expect(stopping.done).toBe(false);
        const { posts } = discord;
        posting.resolve(undefined);
        await rebuild(withPerch, stopping);
        expect(posts).toEqual([{ channel: GARDEN, content: 'I will water the roses' }, { channel: GARDEN, content: 'I will water the tulips' }]);
        const { conversation } = await becomeReadyWithPerch();
        expect(await answerAll(conversation)).toEqual([]);
    });

    test('a message that waits behind a perch slot when the application stops is replayed at the next start', async () => {
        jest.setSystemTime(Date.parse('2026-01-15T13:04:59.000Z'));
        const withPerch = { ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } };
        await build(withPerch);
        await storeChannel(GARDEN, false, 'perch-time');
        const { perch } = await becomeReadyWithPerch();
        await until('the slot starts', () => prompts(perch).length === 1, 100);
        discord.say('The roses are out', 'garden');
        await settle();

        const stopping = stop();
        await settle();
        perch.emit(frames.resultSuccess({ result: '@@NO_RESPONSE@@' }));
        await rebuild(withPerch, stopping);
        const next = await becomeReadyWithPerch();
        expect(await answerAll(next.conversation)).toEqual([expect.stringMatching(/#garden .*The roses are out/s)]);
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
        expect(mockLogger.error).toHaveBeenCalledWith({ error: new ChannelNotAccessibleError(ADMIN), msg: 'Could not tell the owner that a session was lost' });
    });

    // The stop that is under way closes the sessions and the database, so an exit here would cut it short.
    test.each([['conversation', 0], ['perch', 1]] as const)('a %s session that is lost after a stop has begun is not reported and does not end the process', async (_name, index) => {
        const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
        await build({ ...CONFIG, perch: { ...CONFIG.perch!, enabled: true } });
        const conversation = await startOpening();
        conversation.emit(frames.init(SESSION));
        const perch = await opening(1);
        perch.emit(frames.init(PERCH_SESSION));
        await sessionsAttached();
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
        await sessionsAttached();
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
            dedupeKey:   'waiting',
            progress:    { attemptCount: 0, deliveryToken: 'waiting' },
        });
        await settle();
        expect(discord.posts).toEqual([]);

        await app!.start();
        await until('the outbox is empty', () => outbox().length === 0);
        expect(discord.posts).toEqual([{ channel: DM, content: 'Sent while you were away' }]);
    });
});
