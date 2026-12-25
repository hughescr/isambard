/**
 * Tests for event-handler-setup.ts
 *
 * Covers:
 * - initializeChannelRegistry: what it starts, and that it waits for nothing
 * - setupChannelCleanupHandlers: channelDelete and guildDelete event handling
 */

import { describe, test, expect, mock, spyOn, afterEach, jest } from 'bun:test';
import type { Client, Message } from 'discord.js';
import { flushMicrotasks } from '../../../../helpers/event-loop';
import * as channelRegistryModule from '@/integrations/discord/channel-registry/discovery';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import * as handlersModule from '@/integrations/discord/handlers';
import type { IngressGate } from '@/integrations/discord/ingress-gate';
import type { MessageCoordinator } from '@/integrations/discord/message-coordinator';
import { initializeChannelRegistry, setupChannelCleanupHandlers, setupMessageProcessing } from '@/integrations/discord/setup/event-handler-setup';
import { createChannelId, createGuildId } from '@/integrations/discord/types';
import * as utilsModule from '@/utils';

// ============================================================================
// initializeChannelRegistry
// ============================================================================

describe('initializeChannelRegistry', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('listens for changes, stores the channels that the client knows, and starts the lookup of direct channels without a wait', () => {
        const never = Promise.withResolvers<never>().promise;
        const steps: unknown[][] = [];
        const client = {} as Client;
        const channelRegistry = { lookUpDirectChannels: async () => {
            steps.push(['direct channels']);
            await never;
        } } as unknown as ChannelRegistryManager;
        spyOn(channelRegistryModule, 'setupChannelEventHandlers').mockImplementation((...args) => {
            steps.push(['events', ...args]);
        });
        spyOn(channelRegistryModule, 'discoverAllChannels').mockImplementation((...args) => {
            steps.push(['discovery', ...args]);
        });

        initializeChannelRegistry(client, channelRegistry);

        expect(steps).toEqual([['events', client, channelRegistry], ['discovery', client, channelRegistry], ['direct channels']]);
    });
});

// ============================================================================
// setupChannelCleanupHandlers
// ============================================================================

// Helper to build a minimal Client mock that captures event handlers
function makeClientMock() {
    const handlers: Partial<Record<string, ((...args: unknown[]) => unknown)[]>> = {};

    const client = {
        on: mock((event: string, handler: (...args: unknown[]) => unknown) => {
            const eventHandlers = handlers[event] ??= [];
            eventHandlers.push(handler);
            return client;
        }),
    } as unknown as Client;

    const emit = (event: string, ...args: unknown[]): void => {
        for(const handler of (handlers[event] ?? [])) {
            handler(...args);
        }
    };

    const emitAsync = async (event: string, ...args: unknown[]): Promise<void> => {
        for(const handler of (handlers[event] ?? [])) {
            handler(...args);
        }
        // Flush microtasks so async safeAsyncHandler bodies complete
        flushMicrotasks();
    };

    return { client, emit, emitAsync };
}

describe('setupChannelCleanupHandlers', () => {
    test('labels the guild cleanup safe handler for error reporting', () => {
        const safeAsyncHandlerSpy = spyOn(utilsModule, 'safeAsyncHandler');
        const { client } = makeClientMock();
        setupChannelCleanupHandlers({ client, coordinator: undefined, channelRegistry: {} as ChannelRegistryManager });
        expect(safeAsyncHandlerSpy).toHaveBeenCalledWith(expect.any(Function), expect.anything(), 'guildDelete handler');
    });

    describe('channelDelete handler', () => {
        test('calls coordinator.removeChannel() with channel id when channel has id', () => {
            const mockRemoveChannel = mock(() => undefined);
            const mockCoordinator = { removeChannel: mockRemoveChannel } as unknown as MessageCoordinator;
            const mockRegistry = {} as ChannelRegistryManager;
            const { client, emit } = makeClientMock();

            setupChannelCleanupHandlers({ client, coordinator: mockCoordinator, channelRegistry: mockRegistry });

            const channelId = '123456789012345678';
            emit('channelDelete', { id: channelId });

            expect(mockRemoveChannel).toHaveBeenCalledTimes(1);
            expect(mockRemoveChannel).toHaveBeenCalledWith(createChannelId(channelId));
        });

        test('does NOT call coordinator.removeChannel() when channel lacks id property', () => {
            // This test kills the ConditionalExpression mutant (if(!('id' in channel)) → if(false))
            // With the mutant, the guard is skipped, then channel.id access would throw or produce wrong result
            const mockRemoveChannel = mock(() => undefined);
            const mockCoordinator = { removeChannel: mockRemoveChannel } as unknown as MessageCoordinator;
            const mockRegistry = {} as ChannelRegistryManager;
            const { client, emit } = makeClientMock();

            setupChannelCleanupHandlers({ client, coordinator: mockCoordinator, channelRegistry: mockRegistry });

            // Channel without 'id' property (e.g. PartialGroupDMChannel in some Discord.js versions)
            emit('channelDelete', { name: 'some-channel' });

            // Guard should trigger early return — coordinator.removeChannel should NOT be called
            expect(mockRemoveChannel).not.toHaveBeenCalled();
        });

        test('does not throw when coordinator is undefined', () => {
            const mockRegistry = {} as ChannelRegistryManager;
            const { client, emit } = makeClientMock();

            setupChannelCleanupHandlers({ client, coordinator: undefined, channelRegistry: mockRegistry });

            expect(() => emit('channelDelete', { id: '123456789012345678' })).not.toThrow();
        });
    });

    describe('guildDelete handler', () => {
        test.each([
            ['all channels of that server', [createChannelId('1'), createChannelId('2')]],
            ['nothing when it has no channels', []],
        ])('makes the coordinator forget %s', async (_what, channelIds) => {
            const removeGuildChannels = mock(() => undefined);
            const channelIdsInScope = mock(() => channelIds);
            const { client, emitAsync } = makeClientMock();
            setupChannelCleanupHandlers({
                client,
                coordinator:     { removeGuildChannels } as unknown as MessageCoordinator,
                channelRegistry: { channelIdsInScope } as unknown as ChannelRegistryManager,
            });

            await emitAsync('guildDelete', { id: '111222333444555666' });

            expect(channelIdsInScope.mock.calls as unknown[][]).toEqual([[createGuildId('111222333444555666')]]);
            expect(removeGuildChannels.mock.calls as unknown[][]).toEqual([[channelIds]]);
        });

        test('does nothing without a coordinator', async () => {
            const channelIdsInScope = mock(() => []);
            const { client, emitAsync } = makeClientMock();
            setupChannelCleanupHandlers({ client, coordinator: undefined, channelRegistry: { channelIdsInScope } as unknown as ChannelRegistryManager });

            await emitAsync('guildDelete', { id: '111222333444555666' });

            expect(channelIdsInScope).not.toHaveBeenCalled();
        });
    });
});

describe('setupMessageProcessing', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('forwards the ingress gate to createMessageHandler', () => {
        const safeAsyncHandlerSpy = spyOn(utilsModule, 'safeAsyncHandler');
        const createMessageHandlerSpy = spyOn(handlersModule, 'createMessageHandler');
        const { client } = makeClientMock();
        const readyClient = { user: { id: '999999999999999999' } } as unknown as Client;
        const coordinator = {} as unknown as MessageCoordinator;
        const channelRegistry = {} as unknown as ChannelRegistryManager;
        const ingressGate = { admit: mock(), open: mock(), stop: mock(), state: mock() } as unknown as IngressGate<Message>;

        setupMessageProcessing({
            client,
            readyClient,
            channelRegistry,
            addRecentMessage: mock(),
            coordinator,
            questionRegistry: undefined as never,
            answerClassifier: undefined as never,
            inboxManager:     undefined,
            dmTracker:        undefined as never,
            ingressGate,
        });

        expect(createMessageHandlerSpy).toHaveBeenCalledTimes(1);
        const callArgs = createMessageHandlerSpy.mock.calls[0][0];
        expect(callArgs.ingressGate).toBe(ingressGate);
        expect(safeAsyncHandlerSpy).toHaveBeenCalledWith(expect.any(Function), expect.anything(), 'messageCreate handler');
    });

    test('forwards perch routing deps to createMessageHandler when supplied', () => {
        const createMessageHandlerSpy = spyOn(handlersModule, 'createMessageHandler');
        const { client } = makeClientMock();
        const readyClient = { user: { id: '999999999999999999' } } as unknown as Client;
        const coordinator = {} as unknown as MessageCoordinator;
        const channelRegistry = {} as unknown as ChannelRegistryManager;
        const ingressGate = { admit: mock(), open: mock(), stop: mock(), state: mock() } as unknown as IngressGate<Message>;
        const perch = { conductor: {}, responseRouter: {}, discordCapability: {} } as unknown as Parameters<typeof handlersModule.createMessageHandler>[0]['perch'];

        setupMessageProcessing({
            client,
            readyClient,
            channelRegistry,
            addRecentMessage: mock(),
            coordinator,
            questionRegistry: undefined as never,
            answerClassifier: undefined as never,
            inboxManager:     undefined,
            dmTracker:        undefined as never,
            ingressGate,
            perch,
        });

        expect(createMessageHandlerSpy).toHaveBeenCalledTimes(1);
        const callArgs = createMessageHandlerSpy.mock.calls[0][0];
        expect(callArgs.perch).toBe(perch);
    });

    test('omits perch routing deps when not supplied', () => {
        const createMessageHandlerSpy = spyOn(handlersModule, 'createMessageHandler');
        const { client } = makeClientMock();
        const readyClient = { user: { id: '999999999999999999' } } as unknown as Client;
        const coordinator = {} as unknown as MessageCoordinator;
        const channelRegistry = {} as unknown as ChannelRegistryManager;
        const ingressGate = { admit: mock(), open: mock(), stop: mock(), state: mock() } as unknown as IngressGate<Message>;

        setupMessageProcessing({
            client,
            readyClient,
            channelRegistry,
            addRecentMessage: mock(),
            coordinator,
            questionRegistry: undefined as never,
            answerClassifier: undefined as never,
            inboxManager:     undefined,
            dmTracker:        undefined as never,
            ingressGate,
        });

        expect(createMessageHandlerSpy).toHaveBeenCalledTimes(1);
        const callArgs = createMessageHandlerSpy.mock.calls[0][0];
        expect(callArgs.perch).toBeUndefined();
    });
});
