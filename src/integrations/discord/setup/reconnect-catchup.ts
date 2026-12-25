import { logger } from '@hughescr/logger';
import { GatewayDispatchEvents, type Client } from 'discord.js';
import type { ChannelRegistryManager } from '../channel-registry';
import type { InboxManager } from '../inbox';
import { raceDeadline } from '@/services';

/** How long a catch-up waits for the new channel list: one lookup that hangs must not hold up the search of the other channels. */
const REFRESH_LIMIT_MS = 15_000;

/** Parameters for {@link setupReconnectCatchUp}. */
interface SetupReconnectCatchUpParams {
    client:          Pick<Client, 'on' | 'ws'>
    inboxManager:    Pick<InboxManager, 'noteConnectionLost' | 'noteConnectionResumed' | 'noteConnectionReplaced' | 'loadUnread' | 'hasUnreported' | 'recordUnreadReported'>
    channelRegistry: Pick<ChannelRegistryManager, 'warmCache'>
    /** Resolves when the boot recovery has ended; a catch-up waits for it, so that the two do not handle one message twice. */
    recovered:       Promise<void>
    /** Tells Izzy about the unread mail. */
    submitCatchUp:   () => Promise<void>
}

/**
 * Finds the messages that were sent while the connection to Discord was lost. Call it once the
 * client is ready, so that it does not see the first session: what was sent before that one is the
 * boot recovery's work.
 *
 * `discord.js` repairs a lost connection by itself. Either it resumes the old session
 * (`shardResume`), and Discord then sends the missed events; or it starts a new one, and the missed
 * messages must be searched. The health record of Discord does not show this: it stays `online`
 * unless `discord.js` gives up (`shardDisconnect`).
 *
 * The inbox is told of a new session when the gateway's own `READY` arrives. `shardReady` is too
 * late: it waits for the servers, and the session delivers live messages meanwhile. The search
 * itself starts when the session is ready, or when it resumes after a loss before that. If it
 * fails, or never runs, the next one or the next start still finds the messages.
 */
export function setupReconnectCatchUp({ client, inboxManager, channelRegistry, recovered, submitCatchUp }: SetupReconnectCatchUpParams): void {
    // One catch-up at a time, so that Izzy is not told twice about the same mail.
    let catchUps = recovered;

    async function refreshChannels(): Promise<void> {
        try {
            if(await raceDeadline(channelRegistry.warmCache(), REFRESH_LIMIT_MS) === undefined) {
                logger.warn({ limitMs: REFRESH_LIMIT_MS, msg: 'The refresh of the channel list after a new connection to Discord is slow: searching the known channels' });
            }
        } catch (err) {
            logger.warn({ err, msg: 'Cannot refresh the channel list after a new connection to Discord: searching the known channels' });
        }
    }

    async function catchUp(): Promise<void> {
        await refreshChannels();
        try {
            await inboxManager.loadUnread();
            // Without this test, every new connection would cost a turn.
            await (inboxManager.hasUnreported ? submitCatchUp() : inboxManager.recordUnreadReported([]));
        } catch (err) {
            logger.warn({ err, msg: 'Catch-up after a new connection to Discord failed' });
        }
    }

    function onLoss(): void {
        inboxManager.noteConnectionLost();
    }
    client.on('shardReconnecting', onLoss);
    client.on('shardDisconnect', onLoss);

    // Whether there is a new session whose search has not been started yet.
    let isSearchDue = false;
    client.ws.on(GatewayDispatchEvents.Ready, () => {
        inboxManager.noteConnectionReplaced();
        isSearchDue = true;
    });
    function startDueSearch(): void {
        if(isSearchDue) {
            isSearchDue = false;
            catchUps = catchUps.then(catchUp);
        }
    }
    client.on('shardReady', startDueSearch);
    client.on('shardResume', () => {
        inboxManager.noteConnectionResumed().catch((err: unknown) => {
            logger.warn({ err, msg: 'Cannot record that the connection to Discord resumed: a later search can list answered messages again' });
        });
        startDueSearch();
    });
}
