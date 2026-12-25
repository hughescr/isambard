import { describe, expect, mock, test } from 'bun:test';
import { EmbedBuilder, MessageFlags, type ButtonInteraction } from 'discord.js';
import { mockLogger } from '../../../../setup';
import { CLICK_FAILED, replyPrivately } from '@/integrations/discord/approvals/private-reply';

describe('replyPrivately()', () => {
    test('sends the text in a message only the clicker sees', async () => {
        const followUp = mock(async () => ({}));

        await replyPrivately({ followUp }, CLICK_FAILED);

        expect(followUp.mock.calls as unknown[][]).toEqual([[{
            content: 'An error occurred processing your request. Please try again.',
            flags:   MessageFlags.Ephemeral,
        }]]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('cuts the text to Discord\'s 2000-character limit', async () => {
        const followUp = mock(async (_reply: { content: string }) => ({}));

        await replyPrivately({ followUp } as unknown as ButtonInteraction, 'x'.repeat(2001));

        expect(followUp.mock.calls[0]?.[0].content).toBe(`${'x'.repeat(1999)}…`);
    });

    test('sends an embed as it is, without text', async () => {
        const followUp = mock(async () => ({}));
        const embed = new EmbedBuilder().setTitle('Done');

        await replyPrivately({ followUp }, embed);

        expect(followUp.mock.calls as unknown[][]).toEqual([[{ embeds: [embed], flags: MessageFlags.Ephemeral }]]);
    });

    test('only logs a reply that could not be sent', async () => {
        const failure = new Error('Unknown interaction');
        const followUp = mock(async () => {
            throw failure;
        });

        await replyPrivately({ followUp }, 'text');

        expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, msg: 'Failed to send a private reply to an approval click' }]]);
    });
});
