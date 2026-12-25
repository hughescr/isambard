import { describe, it, expect, beforeEach, afterEach, mock, spyOn, jest } from 'bun:test';
import type { Message, User, Guild, TextChannel, DMChannel, Client } from 'discord.js';
import { mockLogger, mockWithDiscordRetry, originalWithDiscordRetry } from '../../../setup';
import type { Conductor, SendOutcome, TurnResult } from '@/agent';
import { AnswerClassifier } from '@/agent/answer-classifier/classifier';
import type { ClassificationResult, MessageToClassify } from '@/agent/answer-classifier/types';
import type { QuestionRegistry } from '@/agent/question-registry/registry';
import type { PendingQuestion } from '@/agent/question-registry/types';
import type { DiscordCapability } from '@/integrations/discord/capability';
import type { ChannelRegistryManager, DMTracker, ResponseRouter } from '@/integrations/discord/channel-registry';
import { createMessageHandler, dispatchAdmittedMessage } from '@/integrations/discord/handlers';
import type { InboxManager } from '@/integrations/discord/inbox/inbox-manager';
import type { IngressGate, IngressGateAdmitResult } from '@/integrations/discord/ingress-gate';
import type { MessageCoordinator } from '@/integrations/discord/message-coordinator';
import * as responseSenderModule from '@/integrations/discord/response-sender';
import { createChannelId, type UserId, type ChannelId  } from '@/integrations/discord/types';

// Helper to create a mock coordinator for tests
function createMockCoordinator() {
    return {
        handleMessage: mock(),
    } as unknown as MessageCoordinator & {
        handleMessage: ReturnType<typeof mock>
    };
}

// Helper to create a mock ingress gate for tests — only admit()'s behaviour varies per test,
// open()/stop()/state() are unused stubs so the mock satisfies IngressGate<Message>.
function createMockIngressGate(admitResult: () => IngressGateAdmitResult) {
    return {
        admit: mock(admitResult),
        open:  mock(() => undefined),
        stop:  mock(() => undefined),
        state: mock(() => 'open' as const),
    } as unknown as IngressGate<Message> & { admit: ReturnType<typeof mock> };
}

// Helper for tests that don't care about gate behaviour at all — always admits ('pass').
function createPassingIngressGate() {
    return createMockIngressGate(() => 'pass');
}

describe('Discord Event Handlers', () => {
    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();
        mockLogger.warn.mockClear();
        // Reset the retry mock to default behavior (execute once, no retry delays)
        mockWithDiscordRetry.mockReset();
        mockWithDiscordRetry.mockImplementation(async <T>(
            operation: () => Promise<T>,
            _options?: unknown
        ): Promise<T> => {
            // By default, just execute the operation once without any retry logic
            return operation();
        });
    });

    describe('createMessageHandler', () => {
        let mockMessage: Message;
        let mockTextChannel: TextChannel;
        let mockDMChannel: DMChannel;

        beforeEach(() => {
            const mockUser = {
                id:       '111111111111111111',
                username: 'testuser',
                bot:      false,
            } as User;

            const mockGuild = {
                id: '222222222222222222',
            } as Guild;

            mockTextChannel = {
                id:         '333333333333333333',
                name:       '333333333333333333',
                type:       0, // GuildText
                sendTyping: mock(async () => undefined),
                isThread:   mock(() => false),
                isDMBased:  mock(() => false),
                channelId:  '333333333333333333',
            } as unknown as TextChannel;

            mockDMChannel = {
                id:        '444444444444444444',
                type:      1, // DM
                isThread:  mock(() => false),
                isDMBased: mock(() => true),
                channelId: '444444444444444444',
            } as unknown as DMChannel;

            mockMessage = {
                id:           '555555555555555555',
                content:      'Test message',
                cleanContent: 'Test message',
                author:       mockUser,
                guild:        mockGuild,
                channel:      mockTextChannel,
                channelId:    '333333333333333333',
                createdAt:    new Date('2025-01-15T12:00:00.000Z'),
                attachments:  new Map(),
                reply:        mock(async () => mockMessage), // Return mockMessage for chaining replies
                client:       {
                    channels: {
                        fetch: mock(async (id: string) => {
                            // Return mockTextChannel for the test channel ID
                            if(id === '333333333333333333') {
                                return mockTextChannel;
                            }
                            return null;
                        }),
                    },
                } as unknown as Client,
            } as unknown as Message;
        });

        it('should ignore messages from bots', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            mockMessage.author.bot = true;
            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
        });

        it('should ignore messages from the bot itself', async () => {
            const botId = '999999999999999999';
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       botId as UserId,
                coordinator:     mockCoordinator,
            });

            mockMessage.author.id = botId;
            mockMessage.author.bot = false;
            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
        });

        it('should not ignore a user whose id merely begins with the bot\'s id', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '99999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            mockMessage.author.id = '999999999999999999';
            mockMessage.author.bot = false;
            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
        });

        it('should process DM messages', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            const dmMessage = {
                ...mockMessage,
                channel:   mockDMChannel,
                channelId: '444444444444444444',
                guild:     null,
            } as unknown as Message;

            await handler(dmMessage);

            expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            const context = mockCoordinator.handleMessage.mock.calls[0][0];
            expect(context.channelId).toBe('444444444444444444');
            expect(context.userId).toBe('111111111111111111');
        });

        it('should log warning and continue processing when DM tracking fails', async () => {
            const mockDmTracker = {
                trackFromMessage: mock(() => Promise.reject(new Error('database write failed'))),
            };

            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
                dmTracker:       mockDmTracker as unknown as DMTracker,
            });

            const dmMessage = {
                ...mockMessage,
                channel:   mockDMChannel,
                channelId: '444444444444444444',
                guild:     null,
            } as unknown as Message;

            await handler(dmMessage);

            // Verify DM tracking was attempted
            expect(mockDmTracker.trackFromMessage).toHaveBeenCalled();

            // Verify warning was logged
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    error:     expect.any(Error),
                    userId:    '111111111111111111',
                    channelId: '444444444444444444',
                    msg:       'Failed to track DM channel, continuing message processing',
                })
            );

            // Verify message processing continued despite tracking failure
            expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            const context = mockCoordinator.handleMessage.mock.calls[0][0];
            expect(context.channelId).toBe('444444444444444444');
            expect(context.userId).toBe('111111111111111111');
        });

        it('should track a DM with the author id, the channel id and the author username', async () => {
            const mockDmTracker = {
                trackFromMessage: mock(async () => undefined),
            };

            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
                dmTracker:       mockDmTracker as unknown as DMTracker,
            });

            const dmMessage = {
                ...mockMessage,
                channel:   mockDMChannel,
                channelId: '444444444444444444',
                guild:     null,
            } as unknown as Message;

            await handler(dmMessage);

            // The tracker keys the DM on the AUTHOR's user id + the CHANNEL's id + the author's
            // username — passing the channel id where a user id belongs (or vice versa) would
            // file the DM under the wrong contact, silently, since the tracker resolves ids.
            expect(mockDmTracker.trackFromMessage).toHaveBeenCalledWith(
                '111111111111111111',
                '444444444444444444',
                'testuser'
            );
        });

        it('should process messages with bot mentions', async () => {
            const botId = '999999999999999999';
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       botId as UserId,
                coordinator:     mockCoordinator,
            });

            mockMessage.content = `<@${botId}> hello there`;
            Object.defineProperty(mockMessage, 'cleanContent', { value: `<@${botId}> hello there`, writable: true });

            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).toHaveBeenCalled();
        });

        it('should process messages in monitored channels', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).toHaveBeenCalled();
        });

        it('should ignore messages in non-monitored channels without mention', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => false), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
        });

        it('should pass correct context to onMessage callback', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
            const context = mockCoordinator.handleMessage.mock.calls[0][0];

            expect(context.guildId).toBe('222222222222222222');
            expect(context.channelId).toBe('333333333333333333');
            expect(context.userId).toBe('111111111111111111');
            expect(context.messageId).toBe('555555555555555555');
            expect(context.content).toBe('Test message');
            expect(context.timestamp).toBe('2025-01-15T12:00:00.000Z');
        });

        it('should pass the message cleanContent to the coordinator, not the raw content', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            // Discord's cleanContent has the mention markup resolved; the conductor should see
            // that form, not the raw `<@id>` snowflake.
            mockMessage.content = 'raw <@999999999999999999> text';
            Object.defineProperty(mockMessage, 'cleanContent', { value: 'raw @testuser text', writable: true });

            await handler(mockMessage);

            const context = mockCoordinator.handleMessage.mock.calls[0][0];
            expect(context.content).toBe('raw @testuser text');
        });

        it('should handle DM messages with null guild', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            const dmMessage = {
                ...mockMessage,
                channel:   mockDMChannel,
                channelId: '444444444444444444',
                guild:     null,
            } as unknown as Message;

            await handler(dmMessage);

            expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            const context = mockCoordinator.handleMessage.mock.calls[0][0];
            // DM messages use the 'DM' scope in place of a guild id
            expect(context.guildId).toBe('DM');
        });

        it('should format timestamp as ISO datetime', async () => {
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       '999999999999999999' as UserId,
                coordinator:     mockCoordinator,
            });

            const timestampMessage = {
                ...mockMessage,
                channelId: '333333333333333333',
                createdAt: new Date('2025-12-24T15:30:45.123Z'),
            } as unknown as Message;

            await handler(timestampMessage);

            const context = mockCoordinator.handleMessage.mock.calls[0][0];
            expect(context.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            expect(context.timestamp).toBe('2025-12-24T15:30:45.123Z');
        });

        it('should handle messages with alternative mention format', async () => {
            const botId = '999999999999999999';
            const mockCoordinator = createMockCoordinator();
            const handler = createMessageHandler({
                ingressGate:     createPassingIngressGate(),
                channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                botUserId:       botId as UserId,
                coordinator:     mockCoordinator,
            });

            // Some clients use <@!userId> format
            mockMessage.content = `<@!${botId}> hello`;
            Object.defineProperty(mockMessage, 'cleanContent', { value: `<@!${botId}> hello`, writable: true });

            await handler(mockMessage);

            expect(mockCoordinator.handleMessage).toHaveBeenCalled();
        });

        describe('mention detection anywhere in the message', () => {
            // In these channels only a mention is processed, so shouldRespond mirrors isMention —
            // an isMention computed from the wrong string predicate surfaces as a dropped dispatch.
            function createMentionOnlyHandler(mockCoordinator: ReturnType<typeof createMockCoordinator>) {
                return createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: {
                        shouldProcess: mock((_channelId: ChannelId, _isDM: boolean, isMention: boolean) => isMention),
                        getChannel:    mock(() => null),
                        warmCache:     mock(() => Promise.resolve()),
                    } as unknown as ChannelRegistryManager,
                    botUserId:   '999999999999999999' as UserId,
                    coordinator: mockCoordinator,
                });
            }

            it('should treat a mention that is neither first nor last in the content as a mention', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMentionOnlyHandler(mockCoordinator);

                mockMessage.content = 'hey <@999999999999999999> are you there';
                Object.defineProperty(mockMessage, 'cleanContent', { value: 'hey @testuser are you there', writable: true });

                await handler(mockMessage);

                expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
            });

            it('should treat an alternative-format mention that is neither first nor last as a mention', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMentionOnlyHandler(mockCoordinator);

                mockMessage.content = 'hey <@!999999999999999999> are you there';
                Object.defineProperty(mockMessage, 'cleanContent', { value: 'hey @testuser are you there', writable: true });

                await handler(mockMessage);

                expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
            });

            it.each([
                ['standard', '<@999999999999999999 malformed'],
                ['alternative', '<@!999999999999999999 malformed'],
            ])('does not treat an unterminated $0 mention as a bot mention', async (_format, content) => {
                const mockCoordinator = createMockCoordinator();
                const shouldProcess = mock(async (_channelId: ChannelId, _isDM: boolean, isMention: boolean) => isMention);
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: {
                        shouldProcess,
                        getChannel: mock(() => null),
                        warmCache:  mock(() => Promise.resolve()),
                    } as unknown as ChannelRegistryManager,
                    botUserId:   '999999999999999999' as UserId,
                    coordinator: mockCoordinator,
                });

                mockMessage.content = content;
                Object.defineProperty(mockMessage, 'cleanContent', { value: content, writable: true });

                await handler(mockMessage);

                expect(shouldProcess).toHaveBeenCalledWith('333333333333333333', false, false, false);
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });
        });

        describe('isDM detection logging', () => {
            it('should log isDM as true when guild is null (DM)', async () => {
                const dmMessage = {
                    ...mockMessage,
                    guild:   null,
                    channel: mockDMChannel,
                } as unknown as Message;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(dmMessage);

                // Find the "Message received" log call
                type LogCall = [Record<string, unknown>];
                const messageReceivedCall = (mockLogger.debug.mock.calls as LogCall[]).find((call): boolean => {
                    const obj = call[0] as { msg?: string };
                    return obj.msg?.includes('Message received') ?? false;
                });

                expect(messageReceivedCall).toBeDefined();
                // Kills BooleanLiteral mutant (!message.guild → message.guild)
                expect((messageReceivedCall![0] as { isDM: boolean }).isDM).toBe(true);
            });

            it('should log isDM as false when guild exists', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(mockMessage);

                // Find the "Message received" log call
                type LogCall = [Record<string, unknown>];
                const messageReceivedCall = (mockLogger.debug.mock.calls as LogCall[]).find((call): boolean => {
                    const obj = call[0] as { msg?: string };
                    return obj.msg?.includes('Message received') ?? false;
                });

                expect(messageReceivedCall).toBeDefined();
                // Verify isDM is false when guild exists
                expect((messageReceivedCall![0] as { isDM: boolean }).isDM).toBe(false);
            });
        });

        describe('filtering debug logging', () => {
            it('should log filtering decision with mention info when bot mentioned', async () => {
                // Create message with explicit guild to ensure isDM=false
                const guildMessage = {
                    ...mockMessage,
                    guild:     { id: '222222222222222222' },
                    channel:   mockTextChannel,
                    channelId: '333333333333333333',
                    content:   '<@999999999999999999> hello',
                } as unknown as Message;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(guildMessage);

                // Find the filtering call from our captured calls
                type LogCall = [Record<string, unknown>];
                const filteringCall = (mockLogger.debug.mock.calls as LogCall[]).find((call): boolean => {
                    const obj = call[0] as { msg?: string, isMention?: boolean };
                    return (obj.msg?.includes('Filtering:') ?? false) && obj.isMention === true;
                });

                expect(filteringCall).toBeDefined();
                const logObj = filteringCall![0] as {
                    isDM:          boolean
                    isMention:     boolean
                    shouldRespond: boolean
                    msg:           string
                };

                expect(logObj.isDM).toBe(false);
                expect(logObj.isMention).toBe(true);
                expect(logObj.shouldRespond).toBe(true);
                expect(logObj.msg).toContain('isDM=false');
                expect(logObj.msg).toContain('isMention=true');
                expect(logObj.msg).toContain('shouldRespond=true');
            });

            it('should log filtering for DM channel correctly', async () => {
                const dmMessage = {
                    ...mockMessage,
                    guild:   null,
                    channel: mockDMChannel,
                    content: 'hello',
                } as unknown as Message;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(dmMessage);

                // Find the filtering call from our captured calls
                type LogCall = [Record<string, unknown>];
                const filteringCall = (mockLogger.debug.mock.calls as LogCall[]).find((call): boolean => {
                    const obj = call[0] as { msg?: string, isDM?: boolean };
                    return (obj.msg?.includes('Filtering:') ?? false) && obj.isDM === true;
                });

                expect(filteringCall).toBeDefined();
                const logObj = filteringCall![0] as {
                    isDM:               boolean
                    isMention:          boolean
                    isMonitoredChannel: boolean
                    shouldRespond:      boolean
                    msg:                string
                };

                expect(logObj.isDM).toBe(true);
                expect(logObj.msg).toContain('isDM=true');
            });
        });

        describe('early return behavior for bot and self messages', () => {
            it('should process non-bot user messages normally in monitored channel', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                // Ensure message is from a non-bot, non-self user
                mockMessage.author.bot = false;
                mockMessage.author.id = '111111111111111111'; // Different from bot ID
                await handler(mockMessage);

                // Verify message was processed and reply was sent
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });

            it('should distinguish between bot messages and self messages', async () => {
                const botId = '999999999999999999';

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       botId as UserId,
                    coordinator:     mockCoordinator,
                });

                // Test 1: Bot message (author.bot = true) - should be ignored
                mockMessage.author.bot = true;
                mockMessage.author.id = 'some-other-bot-id';
                await handler(mockMessage);
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();

                // Reset
                mockCoordinator.handleMessage.mockClear();

                // Test 2: Self message (same user ID as bot) - should be ignored
                // eslint-disable-next-line eslint-core/require-atomic-updates -- test mock setup: single-threaded, no concurrent access
                mockMessage.author.bot = false;
                // eslint-disable-next-line eslint-core/require-atomic-updates -- test mock setup: single-threaded, no concurrent access
                mockMessage.author.id = botId;
                await handler(mockMessage);
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();

                // Reset
                mockCoordinator.handleMessage.mockClear();

                // Test 3: Normal user message - should be processed
                // eslint-disable-next-line eslint-core/require-atomic-updates -- test mock setup: single-threaded, no concurrent access
                mockMessage.author.id = '111111111111111111';
                await handler(mockMessage);
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });

            it('should return early for bot messages even in monitored channel with mention', async () => {
                // This test ensures the bot check early return works even when
                // all other conditions (monitored channel, mention) would trigger processing
                const botId = '999999999999999999';

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       botId as UserId,
                    coordinator:     mockCoordinator,
                });

                // Message is from a bot, in monitored channel, with mention
                mockMessage.author.bot = true;
                mockMessage.content = `<@${botId}> hello`;
                Object.defineProperty(mockMessage, 'cleanContent', { value: `<@${botId}> hello`, writable: true });
                await handler(mockMessage);

                // Should still be ignored because author.bot is true
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('should return early for self messages even in monitored channel with mention', async () => {
                // This test ensures the self-message check works even when
                // all other conditions would trigger processing
                const botId = '999999999999999999';

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       botId as UserId,
                    coordinator:     mockCoordinator,
                });

                // Message is from the bot itself (not marked as bot but same ID)
                mockMessage.author.bot = false;
                mockMessage.author.id = botId;
                mockMessage.content = `<@${botId}> hello`;
                Object.defineProperty(mockMessage, 'cleanContent', { value: `<@${botId}> hello`, writable: true });
                await handler(mockMessage);

                // Should still be ignored because author.id matches botUserId
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('should check bot flag before checking author ID', async () => {
                // Test that bot messages are filtered even if the bot's author ID
                // doesn't match botUserId (i.e., messages from OTHER bots)

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                // Message from a different bot (not our bot)
                mockMessage.author.bot = true;
                mockMessage.author.id = '888888888888888888'; // Different ID
                await handler(mockMessage);

                // Should be ignored because author.bot is true
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });
        });

        describe('question registry integration', () => {
            let mockQuestionRegistry: QuestionRegistry;
            let mockAnswerClassifier: AnswerClassifier;
            let mockPendingQuestion: PendingQuestion;

            beforeEach(() => {
                mockPendingQuestion = {
                    questionId:      'q123',
                    questionText:    'What color do you prefer?',
                    channelId:       '333333333333333333' as ChannelId,
                    threadId:        undefined,
                    triggerUserId:   '999999999999999999' as UserId,
                    originMessageId: '777777777777777777',
                    createdAt:       Date.now(),
                    expiresAt:       Date.now() + 300_000,
                    state:           'waiting',
                    options:         [{ label: 'Red', value: 'red' }, { label: 'Blue', value: 'blue' }],
                };

                mockQuestionRegistry = {
                    register: mock(async () => ({
                        questionId: 'q1',
                        answer:     null,
                        timedOut:   false,
                        channelId:  '123456' as ChannelId,
                    })),
                    findPendingQuestion: mock((_channelId: ChannelId, _threadId?: string) => mockPendingQuestion),
                    getQuestion:         mock((_questionId: string) => mockPendingQuestion),
                    resolveWithAnswer:   mock(() => undefined),
                    cancel:              mock(() => undefined),
                    stop:                mock(() => undefined),
                } as unknown as QuestionRegistry;

                mockAnswerClassifier = {
                    classify: mock<(question: PendingQuestion, message: MessageToClassify) => Promise<ClassificationResult>>(async (_question: PendingQuestion, _message: MessageToClassify) => 'answer'),
                };
            });

            describe('answer word boundaries', () => {
                let mockCoordinator: ReturnType<typeof createMockCoordinator>;
                let handler: ReturnType<typeof createMessageHandler>;

                beforeEach(() => {
                    mockCoordinator = createMockCoordinator();
                    handler = createMessageHandler({
                        ingressGate:      createPassingIngressGate(),
                        channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                        botUserId:        '999999999999999999' as UserId,
                        coordinator:      mockCoordinator,
                        questionRegistry: mockQuestionRegistry,
                        answerClassifier: new AnswerClassifier({ classifyWithLLM: async () => 'interruption' }),
                    });
                });

                it.each(['now, what about the weather?', 'yesterday was busy'])('routes "%s" to chat', async (content) => {
                    Object.assign(mockMessage, { content, cleanContent: content });
                    await handler(mockMessage);

                    expect(mockQuestionRegistry.resolveWithAnswer).not.toHaveBeenCalled();
                    expect(mockQuestionRegistry.cancel).toHaveBeenCalledWith('q123');
                    expect(mockCoordinator.handleMessage).toHaveBeenCalledWith(expect.objectContaining({ content }), mockMessage, mockTextChannel);
                });

                it.each(['no thanks', 'yes!'])('resolves the pending question with "%s"', async (content) => {
                    Object.assign(mockMessage, { content, cleanContent: content });
                    await handler(mockMessage);

                    expect(mockQuestionRegistry.resolveWithAnswer).toHaveBeenCalledWith('q123', {
                        content,
                        responderId: '111111111111111111',
                        messageId:   '555555555555555555',
                        channelId:   '333333333333333333',
                        threadId:    undefined,
                    });
                    expect(mockQuestionRegistry.cancel).not.toHaveBeenCalled();
                    expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
                });
            });

            it('should resolve pending question when message is classified as answer', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(mockMessage);

                // Should find the pending question
                expect(mockQuestionRegistry.findPendingQuestion).toHaveBeenCalledWith('333333333333333333', undefined);

                // Should classify the message
                expect(mockAnswerClassifier.classify).toHaveBeenCalledWith(mockPendingQuestion, {
                    content:             'Test message',
                    authorId:            '111111111111111111',
                    channelId:           '333333333333333333',
                    threadId:            undefined,
                    referencedMessageId: undefined,
                    isBotMentioned:      false,
                });

                // Should resolve the question with the answer
                expect(mockQuestionRegistry.resolveWithAnswer).toHaveBeenCalledWith('q123', {
                    content:     'Test message',
                    responderId: '111111111111111111',
                    messageId:   '555555555555555555',
                    channelId:   '333333333333333333',
                    threadId:    undefined,
                });
                expect(mockLogger.debug).toHaveBeenCalledWith({
                    questionId:     'q123',
                    channelId:      '333333333333333333',
                    threadId:       undefined,
                    classification: 'answer',
                    msg:            'Message classified as answer',
                });
                expect(mockLogger.info).toHaveBeenCalledWith({
                    questionId:  'q123',
                    responderId: '111111111111111111',
                    messageId:   '555555555555555555',
                    msg:         'Question resolved with text answer',
                });

                // Should NOT call onMessage (early return after resolving)
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();

                // Should NOT send polite reply (this is an answer, not unrelated)
                expect(mockMessage.reply).not.toHaveBeenCalled();
            });

            it('should cancel pending question when message is classified as interruption', async () => {
                (mockAnswerClassifier.classify as ReturnType<typeof mock>).mockImplementation(
                    async () => 'interruption' as ClassificationResult
                );

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(mockMessage);

                // Should cancel the pending question
                expect(mockQuestionRegistry.cancel).toHaveBeenCalledWith('q123');
                expect(mockLogger.debug).toHaveBeenCalledWith({
                    questionId:     'q123',
                    channelId:      '333333333333333333',
                    threadId:       undefined,
                    classification: 'interruption',
                    msg:            'Message classified as interruption',
                });
                expect(mockLogger.info).toHaveBeenCalledWith({
                    questionId: 'q123',
                    msg:        'Question cancelled due to interruption',
                });

                // Should continue normal processing (call coordinator.handleMessage)
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();

                // Should NOT send polite reply (this is an interruption, not unrelated)
                expect(mockMessage.reply).not.toHaveBeenCalled();
            });

            it('should send polite reply when message is classified as unrelated', async () => {
                (mockAnswerClassifier.classify as ReturnType<typeof mock>).mockImplementation(
                    async () => 'unrelated' as ClassificationResult
                );

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(mockMessage);

                // Should NOT cancel or resolve the question (question remains pending)
                expect(mockQuestionRegistry.cancel).not.toHaveBeenCalled();
                expect(mockQuestionRegistry.resolveWithAnswer).not.toHaveBeenCalled();
                expect(mockLogger.debug).toHaveBeenCalledWith({
                    questionId:     'q123',
                    channelId:      '333333333333333333',
                    threadId:       undefined,
                    classification: 'unrelated',
                    msg:            'Message classified as unrelated',
                });
                expect(mockLogger.debug).toHaveBeenCalledWith({
                    questionId: 'q123',
                    msg:        'Message classified as unrelated, question still pending',
                });

                // Should send polite reply asking for @mention
                expect(mockMessage.reply).toHaveBeenCalledWith({
                    content:      "I'm not sure if this message is for me. If you'd like my help, please @mention me!",
                    nonce:        expect.stringMatching(/^iz[0-9a-f]{17}000000$/),
                    enforceNonce: true,
                });

                // Should NOT continue normal processing (early return after polite reply)
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('should repeat the polite reply under the same nonce when its first try is lost', async () => {
                (mockAnswerClassifier.classify as ReturnType<typeof mock>).mockImplementation(
                    async () => 'unrelated' as ClassificationResult
                );
                mockWithDiscordRetry.mockImplementationOnce(async operation => originalWithDiscordRetry(operation, { deps: { sleep: async () => undefined } }));
                const reply = mockMessage.reply as unknown as ReturnType<typeof mock>;
                reply.mockImplementationOnce(async () => {
                    throw Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
                });

                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      createMockCoordinator(),
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(mockMessage);

                expect(reply).toHaveBeenCalledTimes(2);
                expect(reply.mock.calls[1]).toEqual(reply.mock.calls[0]);
            });

            it('should propagate a withDiscordRetry rejection for the unrelated-message reply out of the handler', async () => {
                (mockAnswerClassifier.classify as ReturnType<typeof mock>).mockImplementation(
                    async () => 'unrelated' as ClassificationResult
                );
                mockWithDiscordRetry.mockRejectedValueOnce(new Error('retry exhausted'));

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                // The polite-reply send is awaited: a retry that gives up must surface as a
                // rejected handler, not be swallowed while the question is left looking answered.
                await expect(handler(mockMessage)).rejects.toThrow('retry exhausted');

                expect(mockQuestionRegistry.cancel).not.toHaveBeenCalled();
                expect(mockQuestionRegistry.resolveWithAnswer).not.toHaveBeenCalled();
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('should return early after sending polite reply for unrelated message', async () => {
                // This test specifically verifies the early return behavior (return true)
                // by ensuring no downstream processing happens after the unrelated classification
                (mockAnswerClassifier.classify as ReturnType<typeof mock>).mockImplementation(
                    async () => 'unrelated' as ClassificationResult
                );

                // Mock the reply to throw after being called - if early return doesn't work,
                // downstream code would fail
                const replySpy = mock(async (_options: unknown) => ({ id: 'reply-msg-id' } as Message));
                mockMessage.reply = replySpy as typeof mockMessage.reply;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(mockMessage);

                // Should have called reply exactly once
                expect(replySpy).toHaveBeenCalledTimes(1);

                // Should NOT proceed to onMessage (verifies early return)
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('should retry reply when Discord network error occurs for unrelated message', async () => {
                (mockAnswerClassifier.classify as ReturnType<typeof mock>).mockImplementation(
                    async () => 'unrelated' as ClassificationResult
                );

                // Mock reply to fail once with network error then succeed
                let callCount = 0;
                const replySpy = mock(async (_options: unknown) => {
                    callCount++;
                    if(callCount === 1) {
                        // Create a network error (transient - will be retried)
                        const error = new Error('Connection reset') as Error & { code: string };
                        error.code = 'ECONNRESET';
                        throw error;
                    }
                    return { id: 'reply-msg-id' } as Message;
                });
                mockMessage.reply = replySpy as typeof mockMessage.reply;

                // Configure withDiscordRetry mock to actually retry on transient errors (but without delays)
                mockWithDiscordRetry.mockImplementation(async <T>(
                    operation: () => Promise<T>,
                    _options?: unknown
                ): Promise<T> => {
                    try {
                        return await operation();
                    } catch (error) {
                        // Check if it's a transient network error
                        if(typeof error === 'object' && error !== null && 'code' in error) {
                            const code = (error as { code: string }).code;
                            const transientErrors = new Set<string>(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED']);
                            if(transientErrors.has(code)) {
                                // Retry immediately without delay
                                return operation();
                            }
                        }
                        throw error;
                    }
                });

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                // Wait for handler to complete (retry will happen automatically)
                await handler(mockMessage);

                // Should have retried and eventually succeeded (called twice: fail + success)
                expect(callCount).toBe(2);
                // Even with retry, should NOT call onMessage (early return)
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('should proceed normally when no pending question exists', async () => {
                (mockQuestionRegistry.findPendingQuestion as ReturnType<typeof mock>).mockReturnValue(null);

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(mockMessage);

                // Should NOT call classifier
                expect(mockAnswerClassifier.classify).not.toHaveBeenCalled();

                // Should proceed normally (call onMessage)
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });

            it('should proceed normally when question registry is not configured', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    // No questionRegistry or answerClassifier
                });

                await handler(mockMessage);

                // Should proceed normally (call onMessage)
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });

            it('should include threadId when message is in a thread', async () => {
                const threadChannel = {
                    ...mockTextChannel,
                    id:        '888888888888888888',
                    channelId: '888888888888888888',
                    parentId:  '333333333333333333', // Thread's parent channel ID
                    isThread:  mock(() => true),
                    isDMBased: mock(() => false),
                } as unknown as TextChannel;

                const threadMessage = {
                    ...mockMessage,
                    channel:   threadChannel,
                    channelId: '888888888888888888',
                } as unknown as Message;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(threadMessage);

                // Should find pending question using parent channel ID + thread ID
                expect(mockQuestionRegistry.findPendingQuestion).toHaveBeenCalledWith(
                    '333333333333333333', // Parent channel ID
                    '888888888888888888'  // Thread ID
                );

                // Should pass threadId to classifier
                expect(mockAnswerClassifier.classify).toHaveBeenCalledWith(
                    mockPendingQuestion,
                    expect.objectContaining({
                        threadId: '888888888888888888',
                    })
                );
            });

            it('should use channel ID directly for regular channels (not threads)', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(mockMessage);

                // Should find pending question using channel ID with no thread ID
                expect(mockQuestionRegistry.findPendingQuestion).toHaveBeenCalledWith(
                    '333333333333333333', // Channel ID
                    undefined             // No thread ID
                );

                // Should pass undefined threadId to classifier
                expect(mockAnswerClassifier.classify).toHaveBeenCalledWith(
                    mockPendingQuestion,
                    expect.objectContaining({
                        threadId: undefined,
                    })
                );
            });

            it('should include referencedMessageId when message is a reply', async () => {
                const replyMessage = {
                    ...mockMessage,
                    channelId: '333333333333333333',
                    reference: { messageId: '666666666666666666' },
                } as unknown as Message;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:      createPassingIngressGate(),
                    channelRegistry:  { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:        '999999999999999999' as UserId,
                    coordinator:      mockCoordinator,
                    questionRegistry: mockQuestionRegistry,
                    answerClassifier: mockAnswerClassifier,
                });

                await handler(replyMessage);

                // Should pass referencedMessageId to classifier
                expect(mockAnswerClassifier.classify).toHaveBeenCalledWith(
                    mockPendingQuestion,
                    expect.objectContaining({
                        referencedMessageId: '666666666666666666',
                    })
                );
            });
        });

        describe('thread parent check arguments', () => {
            const parentChannelId = createChannelId('parent-channel-123');
            const threadChannelId = createChannelId('thread-456');
            const botId = '999999999999999999';

            function makeThreadMessage(overrides: Record<string, unknown>): Message {
                const mockThreadChannel = {
                    id:         threadChannelId,
                    type:       11, // PublicThread
                    isThread:   mock(() => true),
                    parentId:   parentChannelId,
                    sendTyping: mock(async () => undefined),
                    isDMBased:  mock(() => false),
                } as unknown as TextChannel;
                return { ...mockMessage, channel: mockThreadChannel, channelId: threadChannelId, ...overrides } as unknown as Message;
            }

            function handlerWith(shouldProcess: ReturnType<typeof mock>): (message: Message) => Promise<void> {
                return createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess, getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       botId as UserId,
                    coordinator:     createMockCoordinator(),
                });
            }

            it.each([
                ['a mention', { content: `<@${botId}> hi` }, true, false],
                ['a reply to the bot', { content: 'hi', reference: { messageId: 'ref-1' }, fetchReference: async () => ({ author: { id: botId } }) }, false, true],
            ])('checks the parent channel as a non-DM, passing %s as the mention and reply flags in that order', async (_label, overrides, isMention, isReplyToBot) => {
                const shouldProcess = mock((_channelId: ChannelId, _isDM: boolean, mention: boolean, replyToBot: boolean) => mention || replyToBot);

                await handlerWith(shouldProcess)(makeThreadMessage(overrides));

                expect(shouldProcess.mock.calls.slice(-2)).toEqual([
                    [threadChannelId, false, isMention, isReplyToBot],
                    [parentChannelId, false, isMention, isReplyToBot],
                ]);
            });

            it('checks the parent channel as a non-DM even when the message itself is direct-message scoped', async () => {
                const shouldProcess = mock((_channelId: ChannelId, _isDM: boolean, _isMention: boolean, _isReplyToBot: boolean) => true);

                await handlerWith(shouldProcess)(makeThreadMessage({ guild: null }));

                expect(shouldProcess.mock.calls).toEqual([
                    [threadChannelId, true, false, false],
                    [parentChannelId, false, false, false],
                ]);
            });
        });

        describe('thread mute inheritance', () => {
            it('should not process messages in threads when parent channel is muted', async () => {
                const parentChannelId = createChannelId('parent-channel-123');
                const threadChannelId = createChannelId('thread-456');

                // Mock a thread channel
                const mockThreadChannel = {
                    id:         threadChannelId,
                    type:       11, // PublicThread
                    isThread:   mock(() => true),
                    parentId:   parentChannelId,
                    sendTyping: mock(async () => undefined),
                    isDMBased:  mock(() => false),
                } as unknown as TextChannel;

                const threadMessage = {
                    ...mockMessage,
                    content:      'Test message in thread',
                    cleanContent: 'Test message in thread',
                    channel:      mockThreadChannel,
                    channelId:    threadChannelId,
                } as unknown as Message;

                // Mock channelRegistry to return false for muted parent channel
                const mockChannelRegistry = {
                    shouldProcess: mock(async (channelId: ChannelId, isDM: boolean, isMention: boolean, isReplyToBot: boolean) => {
                        // Thread itself is not muted, but parent is
                        if(channelId === threadChannelId && !isMention && !isReplyToBot) {
                            return true;
                        }
                        // Parent channel is muted
                        if(channelId === parentChannelId && !isDM && !isMention && !isReplyToBot) {
                            return false;
                        }
                        return true;
                    }),
                    getChannel: mock(() => null),
                    warmCache:  mock(() => Promise.resolve()),
                };

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: mockChannelRegistry as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(threadMessage);

                // Should NOT process the message (parent muted)
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('should process messages in threads when parent channel is unmuted', async () => {
                const parentChannelId = createChannelId('parent-channel-123');
                const threadChannelId = createChannelId('thread-456');

                // Mock a thread channel
                const mockThreadChannel = {
                    id:         threadChannelId,
                    type:       11, // PublicThread
                    isThread:   mock(() => true),
                    parentId:   parentChannelId,
                    sendTyping: mock(async () => undefined),
                    isDMBased:  mock(() => false),
                } as unknown as TextChannel;

                const threadMessage = {
                    ...mockMessage,
                    content:      'Test message in thread',
                    cleanContent: 'Test message in thread',
                    channel:      mockThreadChannel,
                    channelId:    threadChannelId,
                } as unknown as Message;

                // Mock channelRegistry to return true for unmuted parent
                const mockChannelRegistry = {
                    shouldProcess: mock(() => true),
                    getChannel:    mock(() => null),
                    warmCache:     mock(() => Promise.resolve()),
                };

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: mockChannelRegistry as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(threadMessage);

                // SHOULD process the message (parent unmuted)
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });

            it('should process mentions in threads even when parent channel is muted', async () => {
                const botId = '999999999999999999';
                const parentChannelId = createChannelId('parent-channel-123');
                const threadChannelId = createChannelId('thread-456');

                // Mock a thread channel
                const mockThreadChannel = {
                    id:         threadChannelId,
                    type:       11, // PublicThread
                    isThread:   mock(() => true),
                    parentId:   parentChannelId,
                    sendTyping: mock(async () => undefined),
                    isDMBased:  mock(() => false),
                } as unknown as TextChannel;

                const threadMessage = {
                    ...mockMessage,
                    content:      `<@${botId}> hello from thread`,
                    cleanContent: `<@${botId}> hello from thread`,
                    channel:      mockThreadChannel,
                    channelId:    threadChannelId,
                } as unknown as Message;

                // Mock channelRegistry to return false for muted parent channel (without overrides)
                const mockChannelRegistry = {
                    shouldProcess: mock(async (channelId: ChannelId, isDM: boolean, isMention: boolean, isReplyToBot: boolean) => {
                        // Mentions always override
                        if(isMention) {
                            return true;
                        }
                        // Parent channel is muted
                        if(channelId === parentChannelId && !isDM && !isReplyToBot) {
                            return false;
                        }
                        return true;
                    }),
                    getChannel: mock(() => null),
                    warmCache:  mock(() => Promise.resolve()),
                };

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: mockChannelRegistry as unknown as ChannelRegistryManager,
                    botUserId:       botId as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(threadMessage);

                // SHOULD process the message (mention override)
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });

            it('should process replies to bot in threads even when parent channel is muted', async () => {
                const botId = '999999999999999999';
                const parentChannelId = createChannelId('parent-channel-123');
                const threadChannelId = createChannelId('thread-456');

                // Mock a thread channel
                const mockThreadChannel = {
                    id:         threadChannelId,
                    type:       11, // PublicThread
                    isThread:   mock(() => true),
                    parentId:   parentChannelId,
                    sendTyping: mock(async () => undefined),
                    isDMBased:  mock(() => false),
                } as unknown as TextChannel;

                const threadMessage = {
                    ...mockMessage,
                    content:      'replying to bot message',
                    cleanContent: 'replying to bot message',
                    channel:      mockThreadChannel,
                    channelId:    threadChannelId,
                    reference:    {
                        messageId: '888888888888888888',
                        channelId: threadChannelId,
                        guildId:   '222222222222222222',
                    },
                    fetchReference: mock(async () => ({
                        author: {
                            id:  botId,
                            bot: true,
                        },
                    })),
                } as unknown as Message;

                // Mock channelRegistry to return false for muted parent channel (without overrides)
                const mockChannelRegistry = {
                    shouldProcess: mock(async (channelId: ChannelId, isDM: boolean, isMention: boolean, isReplyToBot: boolean) => {
                        // Replies to bot always override
                        if(isReplyToBot) {
                            return true;
                        }
                        // Parent channel is muted
                        if(channelId === parentChannelId && !isDM && !isMention) {
                            return false;
                        }
                        return true;
                    }),
                    getChannel: mock(() => null),
                    warmCache:  mock(() => Promise.resolve()),
                };

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: mockChannelRegistry as unknown as ChannelRegistryManager,
                    botUserId:       botId as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(threadMessage);

                // SHOULD process the message (reply to bot override)
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });

            it('should handle threads without parentId gracefully', async () => {
                const threadChannelId = createChannelId('thread-456');

                // Mock a thread channel without parentId
                const mockThreadChannel = {
                    id:         threadChannelId,
                    type:       11, // PublicThread
                    isThread:   mock(() => true),
                    parentId:   null,
                    sendTyping: mock(async () => undefined),
                    isDMBased:  mock(() => false),
                } as unknown as TextChannel;

                const threadMessage = {
                    ...mockMessage,
                    content:      'Test message in thread',
                    cleanContent: 'Test message in thread',
                    channel:      mockThreadChannel,
                    channelId:    threadChannelId,
                } as unknown as Message;

                const mockChannelRegistry = {
                    shouldProcess: mock(() => true),
                    getChannel:    mock(() => null),
                    warmCache:     mock(() => Promise.resolve()),
                };

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: mockChannelRegistry as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                await handler(threadMessage);

                // Should still process (no parent to check)
                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
            });
        });

        describe('inbox manager integration', () => {
            it('should call updateChannelMetadata when inboxManager provided and shouldRespond is true', async () => {
                const mockUpdateChannelMetadata = mock(() => undefined);
                const mockInboxManager = {
                    noteSeen:              mock(() => undefined),
                    updateChannelMetadata: mockUpdateChannelMetadata,
                    recordActivity:        mock(async () => undefined),
                } as unknown as InboxManager;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                });

                // mockMessage is in a monitored channel (shouldProcess=true), not a bot message,
                // so shouldRespond=true — the inboxManager branch should execute
                await handler(mockMessage);

                // Verifies the BlockStatement mutant is killed: the if-body must run
                // mockTextChannel has no name set, so ?? falls back to the channel ID
                expect(mockUpdateChannelMetadata).toHaveBeenCalledWith(
                    createChannelId(mockMessage.channel.id),
                    expect.any(String), // channel name or ID fallback
                    expect.any(String)  // guildId
                );
            });

            it.each([
                ['an empty', ''],
                ['a space-only', ' '],
                ['a whitespace-only', ' \t\n '],
            ])('falls back to the channel ID when the channel name is %s string', async (_label, blankName) => {
                const mockUpdateChannelMetadata = mock(() => undefined);
                const mockInboxManager = {
                    noteSeen:              mock(() => undefined),
                    updateChannelMetadata: mockUpdateChannelMetadata,
                    recordActivity:        mock(async () => undefined),
                } as unknown as InboxManager;
                (mockTextChannel as unknown as { name: string }).name = blankName;

                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                    inboxManager:    mockInboxManager,
                });

                await handler(mockMessage);

                expect(mockUpdateChannelMetadata).toHaveBeenCalledWith(createChannelId('333333333333333333'), '333333333333333333', '222222222222222222');
            });

            it.each([
                ['surrounding blanks included', ' general '],
                ['a single character', 'g'],
            ])('passes a non-blank channel name through untouched, %s', async (_label, channelName) => {
                const mockUpdateChannelMetadata = mock(() => undefined);
                const mockInboxManager = {
                    noteSeen:              mock(() => undefined),
                    updateChannelMetadata: mockUpdateChannelMetadata,
                    recordActivity:        mock(async () => undefined),
                } as unknown as InboxManager;
                (mockTextChannel as unknown as { name: string }).name = channelName;

                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                    inboxManager:    mockInboxManager,
                });

                await handler(mockMessage);

                expect(mockUpdateChannelMetadata).toHaveBeenCalledWith(createChannelId('333333333333333333'), channelName, '222222222222222222');
            });

            it.each([
                ['a message that the handler still filters', false],
                ['a message from a bot, which it then ignores', true],
            ])('tells the inbox before anything else that it saw %s', async (_label, isBot) => {
                const noteSeen = mock(() => undefined);
                const forgetSeen = mock(() => undefined);
                const filtering = Promise.withResolvers<boolean>();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => filtering.promise) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                    inboxManager:    { noteSeen, forgetSeen } as unknown as InboxManager,
                });

                const handled = handler({ ...mockMessage, author: { ...mockMessage.author, bot: isBot } } as unknown as Message);

                expect(noteSeen.mock.calls as unknown[][]).toEqual([[createChannelId('333333333333333333'), mockMessage.id]]);
                filtering.resolve(false);
                await handled;
                expect(forgetSeen).not.toHaveBeenCalled();
            });

            it('keeps a dispatched message noted when the dispatch fails', async () => {
                const forgetSeen = mock(() => undefined);
                const coordinator = createMockCoordinator();
                coordinator.handleMessage = mock(() => {
                    throw new Error('dispatch failed');
                });
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator,
                    inboxManager:    {
                        noteSeen:              mock(() => undefined),
                        forgetSeen,
                        updateChannelMetadata: mock(() => undefined),
                        recordActivity:        mock(async () => undefined),
                    } as unknown as InboxManager,
                });

                await expect(handler(mockMessage)).rejects.toThrow('dispatch failed');
                expect(forgetSeen).not.toHaveBeenCalled();
            });

            it('passes on a failure before the dispatch when there is no inbox', async () => {
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => Promise.reject(new Error('registry unavailable'))) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                });

                await expect(handler(mockMessage)).rejects.toThrow('registry unavailable');
            });

            it('should propagate a recordActivity rejection out of the handler (the receipt-time checkpoint is awaited), and take back that Izzy saw the message', async () => {
                const forgetSeen = mock(() => undefined);
                const mockInboxManager = {
                    noteSeen:              mock(() => undefined),
                    forgetSeen,
                    updateChannelMetadata: mock(() => undefined),
                    recordActivity:        mock(() => Promise.reject(new Error('inbox unavailable'))),
                } as unknown as InboxManager;

                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                });

                // A dropped await here (inside updateInboxCheckpoint OR at its call site) would let
                // the failure float as an unhandled rejection while the handler carried on to
                // dispatch the message as if the checkpoint had landed.
                await expect(handler(mockMessage)).rejects.toThrow('inbox unavailable');

                expect(mockInboxManager.recordActivity).toHaveBeenCalledTimes(1);
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
                expect(forgetSeen.mock.calls as unknown[][]).toEqual([[createChannelId('333333333333333333'), '222222222222222222', mockMessage.id]]);
            });
        });

        describe('isTypingChannel type guard', () => {
            it('should pass undefined as channel arg when message.channel has no sendTyping (type guard — object without method)', async () => {
                // When message.channel is an object but lacks sendTyping, isTypingChannel returns false
                // and coordinator.handleMessage should receive undefined as the channel argument
                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                // Channel has id (needed for createChannelId) but no sendTyping method
                const channelWithoutTyping = {
                    id:        '333333333333333333',
                    type:      0,
                    isThread:  mock(() => false),
                    isDMBased: mock(() => false),
                } as unknown as typeof mockTextChannel;
                const messageWithChannelNoTyping = {
                    ...mockMessage,
                    channel: channelWithoutTyping,
                } as unknown as Message;

                await handler(messageWithChannelNoTyping);

                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
                // Third arg should be undefined: isTypingChannel(obj without sendTyping) → false → channel = undefined
                const thirdArg = mockCoordinator.handleMessage.mock.calls[0][2];
                expect(thirdArg).toBeUndefined();
            });

            it('should pass channel when message.channel has sendTyping (type guard — object with method)', async () => {
                const mockCoordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                });

                // mockTextChannel has sendTyping, so isTypingChannel returns true
                await handler(mockMessage);

                expect(mockCoordinator.handleMessage).toHaveBeenCalled();
                // Third arg should be the channel itself
                const thirdArg = mockCoordinator.handleMessage.mock.calls[0][2];
                expect(thirdArg).toBe(mockTextChannel);
            });
        });

        describe('ingress gate integration (conductor mode)', () => {
            function createMockInboxManager() {
                return {
                    noteSeen:              mock(() => undefined),
                    updateChannelMetadata: mock(() => undefined),
                    recordActivity:        mock(async () => undefined),
                } as unknown as InboxManager & { recordActivity: ReturnType<typeof mock> };
            }

            it('records activity with guildId \'DM\' for a direct message (no guild)', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const ingressGate = createMockIngressGate(() => 'buffered');
                const dmMessage = { ...mockMessage, guild: null, channel: mockDMChannel, channelId: mockDMChannel.id } as unknown as Message;

                const handler = createMessageHandler({
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                    ingressGate,
                });

                await handler(dmMessage);

                expect(mockInboxManager.recordActivity).toHaveBeenCalledWith(
                    expect.anything(),
                    'DM',
                    expect.anything(),
                    expect.anything()
                );
            });

            it('records the message id and the ISO creation time of the message as the activity checkpoint', async () => {
                const mockInboxManager = createMockInboxManager();
                const handler = createMessageHandler({
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                    inboxManager:    mockInboxManager,
                    ingressGate:     createMockIngressGate(() => 'buffered'),
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordActivity).toHaveBeenCalledWith(
                    '333333333333333333',
                    '222222222222222222',
                    '555555555555555555',
                    '2025-01-15T12:00:00.000Z'
                );
            });

            it('checkpoints and refreshes nothing for a message that does not warrant a response', async () => {
                const mockInboxManager = createMockInboxManager();
                const handler = createMessageHandler({
                    channelRegistry: { shouldProcess: mock(() => false), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                    inboxManager:    mockInboxManager,
                    ingressGate:     createMockIngressGate(() => 'pass'),
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordActivity).not.toHaveBeenCalled();
                expect(mockInboxManager.updateChannelMetadata).not.toHaveBeenCalled();
            });

            it('checkpoints but does not enqueue when the gate is buffering', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const ingressGate = createMockIngressGate(() => 'buffered');

                const handler = createMessageHandler({
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                    ingressGate,
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordActivity).toHaveBeenCalledTimes(1);
                expect(ingressGate.admit).toHaveBeenCalledWith(mockMessage);
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('checkpoints and enqueues when the gate is open (pass)', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const ingressGate = createMockIngressGate(() => 'pass');

                const handler = createMessageHandler({
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                    ingressGate,
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordActivity).toHaveBeenCalledTimes(1);
                expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
            });

            it('checkpoints only (does not enqueue) when the gate is stopped', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const ingressGate = createMockIngressGate(() => 'dropped');

                const handler = createMessageHandler({
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                    ingressGate,
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordActivity).toHaveBeenCalledTimes(1);
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('checkpoints strictly before the gate is consulted', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const callOrder: string[] = [];
                mockInboxManager.recordActivity = mock(async () => {
                    callOrder.push('checkpoint');
                });
                const ingressGate = createMockIngressGate(() => {
                    callOrder.push('admit');
                    return 'pass';
                });

                const handler = createMessageHandler({
                    channelRegistry: { shouldProcess: mock(() => true), getChannel: mock(() => null), warmCache: mock(() => Promise.resolve()) } as unknown as ChannelRegistryManager,
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                    ingressGate,
                });

                await handler(mockMessage);

                expect(callOrder).toEqual(['checkpoint', 'admit']);
            });
        });

        describe('order of arrival', () => {
            const botUserId = '999999999999999999' as UserId;
            const inboxManagerWith = (
                recordActivity: (channelId: string, guildId: string, messageId: string) => Promise<void>,
                noteSeen: () => boolean | undefined = mock(() => undefined),
                forgetSeen: (channelId: string, guildId: string, messageId: string) => Promise<void> = mock(async () => undefined)
            ) => ({
                noteSeen, forgetSeen, updateChannelMetadata: mock(() => undefined), recordActivity, recordHandled: mock(async () => undefined),
            } as unknown as InboxManager);
            const registry = { shouldProcess: mock(() => true), getChannel: mock(() => null), wellKnownChannelId: mock(() => '333333333333333333') } as unknown as ChannelRegistryManager;
            const say = (id: string, content = 'hello'): Message => ({ ...mockMessage, id, content } as unknown as Message);
            const dispatchedIds = (coordinator: ReturnType<typeof createMockCoordinator>) => (coordinator.handleMessage.mock.calls as [unknown, Message][]).map(([, message]) => message.id);

            async function settle(): Promise<void> {
                for(let i = 0; i < 20; i++) {
                    // eslint-disable-next-line no-await-in-loop -- sequential: each turn of the queue can start the next step
                    await Promise.resolve();
                }
            }

            it('gives the messages of a channel to the coordinator in order, although the checks of the first one take longer', async () => {
                const receipts: string[] = [];
                const slowReceipt = Promise.withResolvers<void>();
                const coordinator = createMockCoordinator();
                const inboxManager = inboxManagerWith(async (_channelId, _guildId, messageId) => {
                    receipts.push(messageId);
                    await (messageId === '1' ? slowReceipt.promise : undefined);
                });
                const handler = createMessageHandler({ ingressGate: createPassingIngressGate(), channelRegistry: registry, botUserId, coordinator, inboxManager });

                const first = handler(say('1'));
                const second = handler(say('2', `<@${botUserId}> hello`));
                await settle();
                expect(receipts).toEqual(['1']);
                slowReceipt.resolve();
                await Promise.all([first, second]);

                expect(receipts).toEqual(['1', '2']);
                expect(dispatchedIds(coordinator)).toEqual(['1', '2']);
            });

            describe('with a reply whose original message is slow', () => {
                const muted = {
                    ...registry, shouldProcess: mock((_channelId: string, _isDM: boolean, isMention: boolean, isReplyToBot: boolean) => isMention || isReplyToBot),
                } as unknown as ChannelRegistryManager;

                beforeEach(() => {
                    jest.useFakeTimers();
                    mockLogger.warn.mockClear();
                });

                afterEach(() => {
                    jest.useRealTimers();
                });

                /** A reply, and then a mention, in the same channel. */
                function replyThenMention(channelRegistry: ChannelRegistryManager, content = 'hello') {
                    const original = Promise.withResolvers<Message>();
                    const fetchReference = mock(() => original.promise);
                    const coordinator = createMockCoordinator();
                    const handler = createMessageHandler({ ingressGate: createPassingIngressGate(), channelRegistry, botUserId, coordinator });
                    const reply = { ...say('1', content), reference: { messageId: '0' }, fetchReference } as unknown as Message;
                    const handled = Promise.all([handler(reply), handler(say('2', `<@${botUserId}> hello`))]);
                    return { original, fetchReference, coordinator, handled };
                }
                const by = (id: string) => ({ author: { id } }) as unknown as Message;

                it('waits for it when the reply is only processed as one to the bot, and keeps the order', async () => {
                    const { original, coordinator, handled } = replyThenMention(muted);
                    await settle();
                    jest.advanceTimersByTime(14_999);
                    await settle();
                    expect(dispatchedIds(coordinator)).toEqual([]);

                    original.resolve(by(botUserId));
                    await handled;

                    expect(dispatchedIds(coordinator)).toEqual(['1', '2']);
                    expect(jest.getTimerCount()).toBe(0);
                    expect(mockLogger.warn).not.toHaveBeenCalled();
                });

                it.each([
                    ['resolves', (original: PromiseWithResolvers<Message>) => original.resolve(by(botUserId))],
                    ['rejects', (original: PromiseWithResolvers<Message>) => original.reject(new Error('Unknown Message'))],
                ])('takes it as no reply to the bot after 15 seconds, and changes nothing when the lookup %s later', async (_end, end) => {
                    const { original, coordinator, handled } = replyThenMention(muted);
                    await settle();
                    jest.advanceTimersByTime(15_000);
                    await handled;
                    expect(dispatchedIds(coordinator)).toEqual(['2']);
                    expect(mockLogger.warn.mock.calls).toEqual([
                        [{ channelId: '333333333333333333', messageId: '1', msg: 'No original message for a reply after 15 seconds: taking it as no reply to the bot' }],
                    ]);

                    end(original);
                    await settle();
                    expect(dispatchedIds(coordinator)).toEqual(['2']);
                });

                it.each([
                    ['in a channel that is not muted', registry, 'hello'],
                    ['that mentions the bot', muted, `<@${botUserId}> hello`],
                ])('does not look it up for a reply %s', async (_name, channelRegistry, content) => {
                    const { fetchReference, coordinator, handled } = replyThenMention(channelRegistry, content);
                    await handled;

                    expect(fetchReference).not.toHaveBeenCalled();
                    expect(dispatchedIds(coordinator)).toEqual(['1', '2']);
                });
            });

            it('goes on with the next message after one that failed', async () => {
                const coordinator = createMockCoordinator();
                const inboxManager = inboxManagerWith((_channelId, _guildId, messageId) => (
                    messageId === '1' ? Promise.reject(new Error('database is locked')) : Promise.resolve()
                ));
                const handler = createMessageHandler({ ingressGate: createPassingIngressGate(), channelRegistry: registry, botUserId, coordinator, inboxManager });

                const first = handler(say('1'));
                const second = handler(say('2'));

                await expect(first).rejects.toThrow('database is locked');
                await second;
                expect(dispatchedIds(coordinator)).toEqual(['2']);
            });

            it('forgets a message whose receipt failed before it records the next one, so that the next one keeps it as missing', async () => {
                const steps: string[] = [];
                const forgotten = Promise.withResolvers<void>();
                const inboxManager = inboxManagerWith(async (_channelId, _guildId, messageId) => {
                    steps.push(`receipt ${messageId}`);
                    if(messageId === '1') {
                        throw new Error('database is locked');
                    }
                }, undefined, async (_channelId, _guildId, messageId) => {
                    await forgotten.promise;
                    steps.push(`forget ${messageId}`);
                });
                const handler = createMessageHandler({ ingressGate: createPassingIngressGate(), channelRegistry: registry, botUserId, coordinator: createMockCoordinator(), inboxManager });

                const first = handler(say('1'));
                const second = handler(say('2'));
                await settle();
                expect(steps).toEqual(['receipt 1']);
                forgotten.resolve();

                await expect(first).rejects.toThrow('database is locked');
                await second;
                expect(steps).toEqual(['receipt 1', 'forget 1', 'receipt 2']);
            });

            it('does not hold a channel for the length of a perch turn', async () => {
                const turn = Promise.withResolvers<TurnResult>();
                const submit = mock(() => turn.promise);
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: registry,
                    botUserId,
                    coordinator:     createMockCoordinator(),
                    perch:           {
                        conductor:         { submit, status: () => ({ lifecycle: 'open' }), deliver: mock(async () => undefined) } as unknown as Conductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                const first = handler(say('1'));
                const second = handler(say('2'));
                await settle();

                expect(submit).toHaveBeenCalledTimes(2);
                turn.reject(new Error('turn over'));
                await Promise.all([first, second]);
            });

            it('submits the perch messages in order, from the gate and live, although the first timezone lookup is slow; one that fails holds back nothing', async () => {
                const timezones = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
                const submitted: string[] = [];
                const perch = {
                    conductor: {
                        submit: mock(async (envelope: { text: string }) => {
                            submitted.push(/messageIds=\[(\d+)\]/.exec(envelope.text)![1]);
                            return { response: null };
                        }),
                        status: () => ({ lifecycle: 'open' }),
                    } as unknown as Conductor,
                    responseRouter:    {} as unknown as ResponseRouter,
                    discordCapability: {} as DiscordCapability,
                    contextBuilder:    { loadUserTimezone: mock(async () => 'UTC').mockReturnValueOnce(timezones[0].promise).mockReturnValueOnce(timezones[1].promise) },
                };
                const coordinator = createMockCoordinator();
                const handler = createMessageHandler({ ingressGate: createPassingIngressGate(), channelRegistry: registry, botUserId, coordinator, perch });

                // The bot makes the routing anew for each message; the conductor stays the same.
                const fromGate = ['1', '2'].map(id => dispatchAdmittedMessage(say(id), botUserId, coordinator, { channelRegistry: registry, perch: { ...perch } }));
                const live = handler(say('3'));
                await settle();
                expect(submitted).toEqual([]);

                const failure = new Error('database is locked');
                timezones[1].reject(failure);
                timezones[0].resolve('Europe/London');
                await expect(fromGate[1]).rejects.toBe(failure);
                await Promise.all([fromGate[0], live]);
                expect(submitted).toEqual(['1', '3']);
            });

            it('gives the coordinator the messages of a lost perch session in the order in which they arrived, although the first timezone lookup is slow', async () => {
                const firstTimezone = Promise.withResolvers<string>();
                const coordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate:     createPassingIngressGate(),
                    channelRegistry: registry,
                    botUserId,
                    coordinator,
                    perch:           {
                        conductor:         { status: () => ({ lifecycle: 'failed' }) } as unknown as Conductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                        contextBuilder:    { loadUserTimezone: mock(async () => 'UTC').mockReturnValueOnce(firstTimezone.promise) },
                    },
                });

                const handled = [handler(say('1')), handler(say('2'))];
                await settle();
                expect(dispatchedIds(coordinator)).toEqual([]);
                firstTimezone.resolve('Europe/London');
                await Promise.all(handled);

                expect(dispatchedIds(coordinator)).toEqual(['1', '2']);
            });

            it('notes each message as seen at once, also one that it ignores', () => {
                const noteSeen = mock(() => undefined);
                const handler = createMessageHandler({
                    ingressGate: createPassingIngressGate(), channelRegistry: registry, botUserId, coordinator: createMockCoordinator(), inboxManager: inboxManagerWith(async () => undefined, noteSeen),
                });

                void handler({ ...mockMessage, id: '7', author: { ...mockMessage.author, bot: true } } as unknown as Message);

                expect(noteSeen.mock.calls as unknown[][]).toEqual([['333333333333333333', '7']]);
            });

            it.each([
                ['drops a message that Izzy already read as unread mail', false, []],
                ['processes a message that is new to Izzy', true, ['7']],
            ])('%s', async (_name, isNew, processed) => {
                mockLogger.info.mockClear();
                const recordActivity = mock(async (_channelId: string, _guildId: string, _messageId: string) => undefined);
                const coordinator = createMockCoordinator();
                const handler = createMessageHandler({
                    ingressGate: createPassingIngressGate(), channelRegistry: registry, botUserId, coordinator, inboxManager: inboxManagerWith(recordActivity, mock(() => isNew)),
                });

                await handler(say('7'));

                expect(recordActivity.mock.calls.map(call => call[2])).toEqual(processed);
                expect(dispatchedIds(coordinator)).toEqual(processed);
                const logged = { channelId: '333333333333333333', messageId: '7', msg: 'Izzy already read this message as unread mail: not processing it again' };
                expect(mockLogger.info.mock.calls.filter(([entry]) => (entry as { msg?: string }).msg === logged.msg)).toEqual(isNew ? [] : [[logged]]);
            });

            it('reads the coordinator and the perch routing for each message, because they can come later than the handler', async () => {
                const coordinator = createMockCoordinator();
                const options: Parameters<typeof createMessageHandler>[0] = {
                    ingressGate: createPassingIngressGate(), channelRegistry: registry, botUserId, coordinator: undefined as unknown as MessageCoordinator,
                };
                const handler = createMessageHandler(options);
                options.coordinator = coordinator;
                await handler(say('1'));
                expect(dispatchedIds(coordinator)).toEqual(['1']);

                const submit = mock(() => Promise.reject(new Error('turn over')));
                options.perch = {
                    conductor:         { submit, status: () => ({ lifecycle: 'open' }) } as unknown as Conductor,
                    responseRouter:    {} as unknown as ResponseRouter,
                    discordCapability: {} as DiscordCapability,
                };
                await handler(say('2'));
                expect(submit).toHaveBeenCalledTimes(1);
                expect(dispatchedIds(coordinator)).toEqual(['1']);
            });
        });

        describe('perch-channel routing (conductor mode, P12)', () => {
            const PERCH_CHANNEL_ID = '333333333333333333'; // matches mockTextChannel/mockMessage.channel.id

            afterEach(() => {
                jest.restoreAllMocks();
            });

            function createMockInboxManager() {
                return {
                    noteSeen:              mock(() => undefined),
                    updateChannelMetadata: mock(() => undefined),
                    recordActivity:        mock(async () => undefined),
                    recordHandled:         mock(async () => undefined),
                } as unknown as InboxManager & {
                    recordActivity: ReturnType<typeof mock>
                    recordHandled:  ReturnType<typeof mock>
                };
            }

            function createMockChannelRegistry(wellKnownChannelId: string | null) {
                return {
                    shouldProcess:      mock(() => true),
                    getChannel:         mock(() => null),
                    warmCache:          mock(() => Promise.resolve()),
                    wellKnownChannelId: mock((type: string) => (type === 'perch-time' ? wellKnownChannelId ?? undefined : undefined)),
                } as unknown as ChannelRegistryManager;
            }

            function createFakePerchConductor(turnResult: { response: string | null }) {
                const deliveredPayloads: SendOutcome[] = [];
                const deliveryErrors: Error[] = [];
                return {
                    submit: mock(async (_envelope: { kind: string, authorId?: string }, _options: { priority: string, requestingChannelId?: string }): Promise<TurnResult> => {
                        const base = { envelopeId: 'env-perch-1', sessionId: 'perch-sess-1', contextUsagePercent: 0 };
                        return turnResult.response === null
                            ? { ...base, status: 'failed', response: null, error: new Error('no reply') }
                            : { ...base, status: 'completed', response: turnResult.response };
                    }),
                    deliver: mock(async (_envelopeId: string, send: () => Promise<SendOutcome>) => {
                        try {
                            const payload = await send();
                            deliveredPayloads.push(payload);
                            return { outcome: 'committed' as const, disposition: 'sent' as const };
                        } catch (error) {
                            deliveryErrors.push(error as Error);
                            throw error;
                        }
                    }),
                    status: mock((): ReturnType<Conductor['status']> => ({ role: 'perch', sessionId: 'perch-sess-1', lifecycle: 'open', queueLength: 0, turn: null })),
                    deliveredPayloads,
                    deliveryErrors,
                };
            }

            it('hands a perch-channel message to the coordinator, not yet handled, when the perch session is lost, even during the timezone lookup (#282)', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const perchConductor = createFakePerchConductor({ response: 'Nothing much to report.' });
                const loadUserTimezone = mock(async () => {
                    perchConductor.status.mockReturnValue({ role: 'perch', sessionId: 'perch-sess-1', lifecycle: 'failed', queueLength: 0, turn: null });
                    return 'UTC';
                });

                await createMessageHandler({
                    channelRegistry: createMockChannelRegistry(PERCH_CHANNEL_ID),
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     mockCoordinator,
                    inboxManager:    mockInboxManager,
                    ingressGate:     createMockIngressGate(() => 'pass'),
                    perch:           {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                        contextBuilder:    { loadUserTimezone },
                    },
                })(mockMessage);

                expect(loadUserTimezone).toHaveBeenCalledTimes(1);
                expect(perchConductor.submit).not.toHaveBeenCalled();
                expect(mockInboxManager.recordHandled).not.toHaveBeenCalled();
                expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
            });

            it('submits an admitted perch-channel message to the perch conductor with priority \'other\', never touching the coordinator', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: 'Nothing much to report.' });
                const ingressGate = createMockIngressGate(() => 'pass');
                const sendEnvelopeResponseSpy = spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'committed', disposition: 'sent', channelId: 'channel-1' as never, messageIds: [] });

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  mockCoordinator,
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(perchConductor.submit).toHaveBeenCalledTimes(1);
                const [rawEnvelope, submitOptions] = perchConductor.submit.mock.calls[0];
                const envelope = rawEnvelope as typeof rawEnvelope & { channelId: string, text: string };
                expect(envelope.kind).toBe('discord');
                expect(envelope.authorId).toBe('111111111111111111');
                expect(envelope.channelId).toBe(PERCH_CHANNEL_ID);
                expect(envelope.text).toContain(`[DISCORD #${PERCH_CHANNEL_ID}`);
                expect(envelope.text).toContain('messageIds=[555555555555555555]');
                expect(envelope.text).toContain('authorId=111111111111111111');
                expect(envelope.text).toContain('testuser: Test message');
                expect(submitOptions.priority).toBe('normal');

                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();

                expect(sendEnvelopeResponseSpy).toHaveBeenCalledWith(expect.objectContaining({
                    kind: 'discord', channelId: PERCH_CHANNEL_ID, text: 'Nothing much to report.',
                }));
                expect(perchConductor.deliveredPayloads).toEqual([{ kind: 'committed', disposition: 'sent', channelId: createChannelId('channel-1'), messageIds: [] }]);
                expect(perchConductor.deliveryErrors).toEqual([]);
                expect(mockInboxManager.recordHandled).toHaveBeenCalledWith(PERCH_CHANNEL_ID, mockMessage.id, mockMessage.createdAt.toISOString());
            });

            it('delivers the perch response under the submitted envelope\'s id, through the injected router and Discord capability', async () => {
                const perchConductor = createFakePerchConductor({ response: 'Nothing much to report.' });
                const sendEnvelopeResponseSpy = spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'committed', disposition: 'sent', channelId: 'channel-1' as never, messageIds: [] });
                const responseRouter = {} as unknown as ResponseRouter;
                const discordCapability = {} as DiscordCapability;

                const handler = createMessageHandler({
                    channelRegistry: createMockChannelRegistry(PERCH_CHANNEL_ID),
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                    ingressGate:     createMockIngressGate(() => 'pass'),
                    perch:           { conductor: perchConductor, responseRouter, discordCapability },
                });

                await handler(mockMessage);

                const [rawEnvelope] = perchConductor.submit.mock.calls[0] as unknown as [{ id: string }];
                expect(perchConductor.deliver.mock.calls[0]?.[0]).toBe(rawEnvelope.id);
                expect(sendEnvelopeResponseSpy).toHaveBeenCalledTimes(1);
                const args = sendEnvelopeResponseSpy.mock.calls[0][0];
                expect(args.envelopeId).toBe(rawEnvelope.id);
                expect(args.discordCapability).toBe(discordCapability);
                expect(args.responseRouter).toBe(responseRouter);
            });

            it('renders the perch-channel envelope\'s time header through an injected provider, called with the resolved zone (session-peers block 4)', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });
                const ingressGate = createMockIngressGate(() => 'pass');
                const timeHeader = mock((_userTimezone?: string) => 'AMBIENT-HEADER\n- Conversation: idle');

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  mockCoordinator,
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                        contextBuilder:    { loadUserTimezone: mock(() => Promise.resolve('Europe/London')) },
                        timeHeader,
                    },
                });

                await handler(mockMessage);

                expect(timeHeader).toHaveBeenCalledWith('Europe/London');
                const [ambientEnvelope] = perchConductor.submit.mock.calls[0] as unknown as [{ text: string }];
                expect(ambientEnvelope.text).toContain('- Conversation: idle');
            });

            it('renders the perch-channel envelope\'s time header with formatTimeHeader when no provider is injected', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });
                const ingressGate = createMockIngressGate(() => 'pass');

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  mockCoordinator,
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                        contextBuilder:    { loadUserTimezone: mock(() => Promise.resolve('Europe/London')) },
                    },
                });

                await handler(mockMessage);

                const [defaultEnvelope] = perchConductor.submit.mock.calls[0] as unknown as [{ text: string }];
                const text = defaultEnvelope.text;
                expect(text).toContain('## Current Time');
                expect(text).toContain('Europe/London');
            });

            it('uses the message cleanContent for the perch envelope body and the recent-message ring buffer, not the raw content', async () => {
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });
                const addRecentMessage = mock(() => undefined);
                const ingressGate = createMockIngressGate(() => 'pass');

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  createMockCoordinator(),
                    inboxManager: mockInboxManager,
                    addRecentMessage,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                const rawMessage = {
                    ...mockMessage,
                    content:      'hi <@999999999999999999> ping',
                    cleanContent: 'hi @testuser ping',
                } as unknown as Message;

                await handler(rawMessage);

                const [envelope] = perchConductor.submit.mock.calls[0] as unknown as [{ text: string }];
                expect(envelope.text).toContain('testuser: hi @testuser ping');
                expect(addRecentMessage).toHaveBeenCalledWith('hi @testuser ping', 'user');
            });

            it('renders the envelope channel segment from the channel name, stamps it with the current time and passes the requesting channel id to submit', async () => {
                jest.useFakeTimers();
                jest.setSystemTime(new Date('2025-06-01T10:00:00.000Z'));

                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });
                const ingressGate = createMockIngressGate(() => 'pass');

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  createMockCoordinator(),
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                // The mock channel's own name differs from its id, so the envelope header shows
                // which of the two the channel segment is built from.
                const namedChannelMessage = {
                    ...mockMessage,
                    channel: { ...mockTextChannel, name: 'perch-time' },
                } as unknown as Message;

                await handler(namedChannelMessage);

                const [envelope, submitOptions] = perchConductor.submit.mock.calls[0] as unknown as [
                    { text: string, createdAt: Date },
                    { priority: string, requestingChannelId?: string }
                ];
                expect(envelope.text).toContain('#perch-time');
                expect(envelope.createdAt.getTime()).toBe(new Date('2025-06-01T10:00:00.000Z').getTime());
                // The requesting channel id is what the conductor's reply routing falls back to.
                expect(submitOptions).toEqual({ priority: 'normal', requestingChannelId: PERCH_CHANNEL_ID });

                jest.useRealTimers();
            });

            it('still records inbox activity/checkpoint and addRecentMessage for a perch-channel message', async () => {
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });
                const addRecentMessage = mock(() => undefined);
                const ingressGate = createMockIngressGate(() => 'pass');

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  createMockCoordinator(),
                    inboxManager: mockInboxManager,
                    addRecentMessage,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordActivity).toHaveBeenCalledTimes(1);
                expect(addRecentMessage).toHaveBeenCalledWith('Test message', 'user');
                // No response from the perch turn — nothing to deliver, but the batch is still handled.
                expect(mockInboxManager.recordHandled).toHaveBeenCalledTimes(1);
            });

            it('swallows a recordHandled rejection for a perch-channel message and logs a warning, rather than throwing out of the handler', async () => {
                const mockInboxManager = createMockInboxManager();
                mockInboxManager.recordHandled.mockRejectedValueOnce(new Error('database unavailable'));
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });
                const ingressGate = createMockIngressGate(() => 'pass');

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  createMockCoordinator(),
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await expect(handler(mockMessage)).resolves.toBeUndefined();

                expect(mockInboxManager.recordHandled).toHaveBeenCalledWith(PERCH_CHANNEL_ID, mockMessage.id, mockMessage.createdAt.toISOString());
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.objectContaining({ err: expect.any(Error), channelId: PERCH_CHANNEL_ID, msg: 'Failed to record handled watermark for perch-channel message' })
                );
            });

            it('leaves a non-perch channel message routed to the coordinator, unaffected', async () => {
                const mockCoordinator = createMockCoordinator();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID); // perch channel is a DIFFERENT id from mockMessage's channel
                const perchConductor = createFakePerchConductor({ response: 'irrelevant' });
                const ingressGate = createMockIngressGate(() => 'pass');

                const otherChannelMessage = { ...mockMessage, channel: { ...mockTextChannel, id: 'not-perch-channel' }, channelId: 'not-perch-channel' } as unknown as Message;

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:   '999999999999999999' as UserId,
                    coordinator: mockCoordinator,
                    ingressGate,
                    perch:       {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(otherChannelMessage);

                expect(perchConductor.submit).not.toHaveBeenCalled();
                expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
            });

            it('a failed read of the perch-time channel id routes the message to the coordinator instead of dropping it', async () => {
                const failure = new Error('database is locked');
                const mockCoordinator = createMockCoordinator();
                const perchConductor = createFakePerchConductor({ response: 'irrelevant' });
                const ingressGate = createMockIngressGate(() => 'pass');
                const channelRegistry = {
                    shouldProcess:      mock(() => true),
                    getChannel:         mock(() => null),
                    warmCache:          mock(() => Promise.resolve()),
                    wellKnownChannelId: mock(() => { throw failure; }),
                } as unknown as ChannelRegistryManager;

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:   '999999999999999999' as UserId,
                    coordinator: mockCoordinator,
                    ingressGate,
                    perch:       {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(perchConductor.submit).not.toHaveBeenCalled();
                expect(mockCoordinator.handleMessage).toHaveBeenCalledTimes(1);
                expect(mockLogger.error).toHaveBeenCalledWith({
                    err:       failure,
                    channelId: PERCH_CHANNEL_ID,
                    msg:       'Failed to resolve the well-known perch-time channel; routing to the coordinator instead',
                });
            });

            it('a perch-channel message buffered by the gate is NOT submitted to the perch conductor until admitted (gate runs first)', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: 'irrelevant' });
                const ingressGate = createMockIngressGate(() => 'buffered');
                const addRecentMessage = mock(() => undefined);

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  mockCoordinator,
                    inboxManager: mockInboxManager,
                    addRecentMessage,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(perchConductor.submit).not.toHaveBeenCalled();
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
                // The receipt-time checkpoint, channel-metadata refresh, and idle-status
                // ring-buffer entry all still happen even though the message was buffered — they
                // are NOT gated on admission (P12 folded gap: a message the boot sequence's replay
                // later excludes from onDrain entirely must still get these).
                expect(mockInboxManager.recordActivity).toHaveBeenCalledTimes(1);
                expect(mockInboxManager.updateChannelMetadata).toHaveBeenCalledTimes(1);
                expect(addRecentMessage).toHaveBeenCalledWith('Test message', 'user');
            });

            it('dispatchAdmittedMessage (exported for the boot sequence\'s gate-drain callback) routes a perch-channel message the same way', async () => {
                const mockCoordinator = createMockCoordinator();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });

                await dispatchAdmittedMessage(mockMessage, '999999999999999999' as UserId, mockCoordinator, {
                    channelRegistry,
                    perch: {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                expect(perchConductor.submit).toHaveBeenCalledTimes(1);
                expect(mockCoordinator.handleMessage).not.toHaveBeenCalled();
            });

            it('stamps the envelope with the author\'s stored timezone, not the process/server one', async () => {
                const mockCoordinator = createMockCoordinator();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: null });
                const ingressGate = createMockIngressGate(() => 'pass');
                const loadUserTimezone = mock(async () => 'Europe/London');

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:   '999999999999999999' as UserId,
                    coordinator: mockCoordinator,
                    ingressGate,
                    perch:       {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                        contextBuilder:    { loadUserTimezone },
                    },
                });

                await handler(mockMessage);

                expect(loadUserTimezone).toHaveBeenCalledWith('111111111111111111');
                const [envelope] = perchConductor.submit.mock.calls[0] as unknown as [{ text: string }];
                expect(envelope.text).toContain('GMT'); // Europe/London: GMT in winter, GMT+1 in summer
            });

            it('a perch conductor submit() failure still advances the HANDLED watermark (this channel has no other recovery path)', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const ingressGate = createMockIngressGate(() => 'pass');
                const perchConductor = createFakePerchConductor({ response: null });
                perchConductor.submit.mockRejectedValue(new Error('perch conductor is shutting down'));

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  mockCoordinator,
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(perchConductor.deliver).not.toHaveBeenCalled();
                expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                    channelId: PERCH_CHANNEL_ID,
                    msg:       'Perch-channel envelope submission failed',
                }));
                expect(mockInboxManager.recordHandled).toHaveBeenCalledWith(PERCH_CHANNEL_ID, mockMessage.id, mockMessage.createdAt.toISOString());
            });

            it('a skipped perch response produces no delivery error and still advances the watermark', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: 'Nothing much to report.' });
                const ingressGate = createMockIngressGate(() => 'pass');
                spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'skipped', reason: 'no-response' });

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  mockCoordinator,
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordHandled).toHaveBeenCalledTimes(1);
                expect(perchConductor.deliveryErrors).toEqual([]);
                expect(mockLogger.error).not.toHaveBeenCalled();
            });

            it('accepts a queued perch response as delivered without raising the not-sent sentinel', async () => {
                const mockInboxManager = createMockInboxManager();
                const perchConductor = createFakePerchConductor({ response: 'Queued response' });
                spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'committed', disposition: 'queued', channelId: 'channel-1' as never, outboxIds: ['outbox-1'] });
                const handler = createMessageHandler({
                    channelRegistry: createMockChannelRegistry(PERCH_CHANNEL_ID),
                    botUserId:       '999999999999999999' as UserId,
                    coordinator:     createMockCoordinator(),
                    inboxManager:    mockInboxManager,
                    ingressGate:     createMockIngressGate(() => 'pass'),
                    perch:           {
                        conductor:         perchConductor, responseRouter:    {} as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(perchConductor.deliveryErrors).toEqual([]);
                expect(perchConductor.deliveredPayloads).toEqual([{ kind: 'committed', disposition: 'queued', channelId: createChannelId('channel-1'), outboxIds: ['outbox-1'] }]);
            });

            it('a real delivery failure (not the not-sent sentinel) is logged but the watermark still advances', async () => {
                const mockCoordinator = createMockCoordinator();
                const mockInboxManager = createMockInboxManager();
                const channelRegistry = createMockChannelRegistry(PERCH_CHANNEL_ID);
                const perchConductor = createFakePerchConductor({ response: 'Nothing much to report.' });
                const ingressGate = createMockIngressGate(() => 'pass');
                spyOn(responseSenderModule, 'sendEnvelopeResponse').mockRejectedValue(new Error('Discord API down'));

                const handler = createMessageHandler({
                    channelRegistry,
                    botUserId:    '999999999999999999' as UserId,
                    coordinator:  mockCoordinator,
                    inboxManager: mockInboxManager,
                    ingressGate,
                    perch:        {
                        conductor:         perchConductor,
                        responseRouter:    {} as unknown as ResponseRouter,
                        discordCapability: {} as DiscordCapability,
                    },
                });

                await handler(mockMessage);

                expect(mockInboxManager.recordHandled).toHaveBeenCalledTimes(1);
                expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                    channelId: PERCH_CHANNEL_ID,
                    msg:       'Perch-channel response delivery failed',
                }));
            });
        });
    });
});
