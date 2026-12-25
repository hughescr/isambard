import { logger } from '@hughescr/logger';
import type { Client } from 'discord.js';
import type { ChannelRegistryManager } from '../channel-registry';
import type { ConnectionLoss, InboxManager } from '../inbox';
import { raceDeadline } from '@/services';

/** How long a catch-up waits for the new channel list: one lookup that hangs must not hold up the search of the other channels. */
const REFRESH_LIMIT_MS = 15_000;

/** Parameters for {@link setupReconnectCatchUp}. */
interface SetupReconnectCatchUpParams {
    client:          Pick<Client, 'on'>
    inboxManager:    Pick<InboxManager, 'readPositions' | 'loadUnread' | 'totalUnread'>
    channelRegistry: Pick<ChannelRegistryManager, 'warmCache'>
    /** Resolves when the boot recovery has ended; a catch-up waits for it, so that the two do not handle one message twice. */
    recovered:       Promise<void>
    /** Tells Izzy about the unread mail. */
    submitCatchUp:   () => Promise<void>
}

/**
 * Finds the messages that were sent while the connection to Discord was lost. Call it once the
 * client is ready, so that it does not see the first `shardReady`: that connection is the boot
 * recovery's work.
 *
 * `discord.js` repairs a lost connection by itself. Either it resumes the old session
 * (`shardResume`), and Discord then sends the missed events; or it starts a new one (`shardReady`),
 * and the missed messages must be searched. The health record of Discord does not show this: it
 * stays `online` unless `discord.js` gives up (`shardDisconnect`).
 */
export function setupReconnectCatchUp({ client, inboxManager, channelRegistry, recovered, submitCatchUp }: SetupReconnectCatchUpParams): void {
    // Undefined while there is a connection. The positions are not read later, because a new
    // connection delivers messages before `shardReady`.
    let currentLoss: Promise<ConnectionLoss> | undefined;
    // One catch-up at a time, so that Izzy is not told twice about the same mail.
    let catchUps = recovered;

    async function noteLoss(): Promise<ConnectionLoss> {
        const at = new Date();
        try {
            return { at, positions: await inboxManager.readPositions() };
        } catch (err) {
            logger.error({ err, msg: 'Cannot read the reading positions at the loss of the connection to Discord: the catch-up starts at the loss, or at an earlier saved position' });
            return { at, positions: new Map() };
        }
    }

    async function refreshChannels(): Promise<void> {
        try {
            if(await raceDeadline(channelRegistry.warmCache(), REFRESH_LIMIT_MS) === undefined) {
                logger.warn({ limitMs: REFRESH_LIMIT_MS, msg: 'The refresh of the channel list after a new connection to Discord is slow: searching the known channels' });
            }
        } catch (err) {
            logger.warn({ err, msg: 'Cannot refresh the channel list after a new connection to Discord: searching the known channels' });
        }
    }

    async function catchUp(loss: Promise<ConnectionLoss>): Promise<void> {
        await refreshChannels();
        try {
            await inboxManager.loadUnread(await loss);
            // Without this test, every new connection would cost a turn.
            // Stryker disable next-line llm: totalUnread is a sum of filtered array lengths, so it is never negative and `> 0` and `!== 0` agree.
            if(inboxManager.totalUnread > 0) {
                await submitCatchUp();
            }
        } catch (err) {
            logger.warn({ err, msg: 'Catch-up after a new connection to Discord failed' });
        }
    }

    function onLoss(): void {
        // A new connection can fail again before it is ready: the first loss counts.
        currentLoss ??= noteLoss();
    }
    client.on('shardReconnecting', onLoss);
    client.on('shardDisconnect', onLoss);
    client.on('shardResume', () => {
        currentLoss = undefined;
    });
    client.on('shardReady', () => {
        // A socket that was already closing is replaced without a loss event.
        const loss = currentLoss ?? noteLoss();
        currentLoss = undefined;
        catchUps = catchUps.then(() => catchUp(loss));
    });
}
