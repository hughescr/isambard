import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { MessageFlags, type ButtonInteraction, type InteractionUpdateOptions } from 'discord.js';
import { mockLogger } from '../../../../setup';
import { EmailFolder } from '@/config';
import { EmailError, WildDuckError } from '@/errors';
import type { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { EmailReviewHandler } from '@/integrations/discord/approvals/email-review-handler';
import type { EmailMetadata } from '@/integrations/email/types';
import type { WildDuckClient } from '@/integrations/email/wildduck-client';
import { encodeCustomId } from '@/utils';
// Craig's Discord user ID used in tests
const CRAIG_ID = '111111111111111111';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

function makeEmail(overrides: Partial<EmailMetadata> = {}): EmailMetadata {
    return {
        uid:            42,
        messageId:      '<test@example.com>',
        from:           { name: 'Alice Sender', address: 'alice@example.com' },
        to:             [{ address: 'me@rungie.com' }],
        cc:             [],
        subject:        'Hello there',
        date:           new Date('2025-01-15T10:00:00Z'),
        bodyText:       'Test body.',
        hasAttachments: false,
        headers:        {},
        attachments:    [],
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function makeInteraction(customId: string, userId: string = CRAIG_ID): {
    interaction: ButtonInteraction
    deferUpdate: ReturnType<typeof mock>
    editReply:   ReturnType<typeof mock>
    followUp:    ReturnType<typeof mock>
    reply:       ReturnType<typeof mock>
} {
    const deferUpdate = mock(async () => ({}));
    const editReply   = mock(async () => ({}));
    const followUp    = mock(async () => ({}));
    const reply       = mock(async () => ({}));
    const interaction = {
        customId,
        user: { id: userId },
        deferUpdate,
        editReply,
        followUp,
        reply,
    } as unknown as ButtonInteraction;
    return { interaction, deferUpdate, editReply, followUp, reply };
}

function makeWildDuck(email?: EmailMetadata): {
    conn:           WildDuckClient
    moveMessage:    ReturnType<typeof mock>
    getFullMessage: ReturnType<typeof mock>
} {
    const moveMessage    = mock(async () => undefined);
    const getFullMessage = mock(async () => email ?? makeEmail());
    return {
        conn: { moveMessage, getFullMessage } as unknown as WildDuckClient,
        moveMessage,
        getFullMessage,
    };
}

function makeAllowlistInteractionHandler(): AllowlistInteractionHandler {
    return {
        startFromApproval: mock(async () => ({ allowlistSuffix: '' })),
        handleButton:      mock(async () => {}),
        handleModalSubmit: mock(async () => {}),
    } as unknown as AllowlistInteractionHandler;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('EmailReviewHandler.handleButton()', () => {
    beforeEach(() => {
        mockLogger.error.mockClear();
        mockLogger.info.mockClear();
    });

    // -------------------------------------------------------------------------
    // M4 - Auth check
    // -------------------------------------------------------------------------

    describe('auth check', () => {
        test('rejects non-Craig user with ephemeral reply and no WildDuck calls', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, reply, editReply, deferUpdate } = makeInteraction('email-trash:42:Review', 'other-user-id');

            await handler.handleButton(interaction);

            expect(reply).toHaveBeenCalledTimes(1);
            const replyArg = reply.mock.calls[0]?.[0] as { content: string, flags: MessageFlags };
            expect(replyArg.content).toBe('Only the admin can review emails.');
            expect(replyArg.flags).toBe(MessageFlags.Ephemeral);
            expect(wildDuck.moveMessage).not.toHaveBeenCalled();
            expect(deferUpdate).not.toHaveBeenCalled();
            expect(editReply).not.toHaveBeenCalled();
        });

        test('allows Craig user to proceed normally', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, reply, deferUpdate } = makeInteraction('email-trash:42:Review', CRAIG_ID);

            await handler.handleButton(interaction);

            expect(reply).not.toHaveBeenCalled();
            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(wildDuck.moveMessage).toHaveBeenCalled();
        });

        test('uses the configured adminDiscordUserId, not a hardcoded constant', async () => {
            const customUserId = 'custom-user-id-99999';
            const wildDuck     = makeWildDuck();
            const handler      = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: customUserId, allowlistInteractionHandler: makeAllowlistInteractionHandler() });

            // Custom configured user should be allowed
            const { interaction: allowedInteraction, reply: allowedReply } = makeInteraction('email-trash:42:Review', customUserId);
            await handler.handleButton(allowedInteraction);
            expect(allowedReply).not.toHaveBeenCalled();
            expect(wildDuck.moveMessage).toHaveBeenCalled();

            // Default CRAIG_ID should be rejected since different user configured
            wildDuck.moveMessage.mockClear();
            const { interaction: rejectedInteraction, reply: rejectedReply } = makeInteraction('email-trash:42:Review', CRAIG_ID);
            await handler.handleButton(rejectedInteraction);
            expect(rejectedReply).toHaveBeenCalledTimes(1);
            expect(wildDuck.moveMessage).not.toHaveBeenCalled();
        });
    });

    // -------------------------------------------------------------------------
    // email-trash button
    // -------------------------------------------------------------------------

    describe('email-trash button', () => {
        test('moves email from Review to Trash', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-trash:42:Review');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Review', 42, 'Trash');
        });

        test('moves email from Quarantine to Trash', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-trash:42:Quarantine');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Quarantine', 42, 'Trash');
        });

        test('calls deferUpdate immediately and updates embed with red color and Trashed title', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, deferUpdate, editReply } = makeInteraction('email-trash:42:Review');

            await handler.handleButton(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(editReply).toHaveBeenCalledTimes(1);
            const callArg  = editReply.mock.calls[0]?.[0] as InteractionUpdateOptions;
            expect(callArg.components).toEqual([]);
            const embedData = (callArg.embeds![0] as { toJSON(): { title: string, color: number } }).toJSON();
            expect(embedData.title).toBe('Trashed');
            expect(embedData.color).toBe(0xFF_00_00);
        });

        test('does not start the allowlist flow', async () => {
            const wildDuck  = makeWildDuck();
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction } = makeInteraction('email-trash:42:Review');

            await handler.handleButton(interaction);

            expect(allowlistHandler.startFromApproval).not.toHaveBeenCalled();
        });
    });

    // -------------------------------------------------------------------------
    // email-junk button
    // -------------------------------------------------------------------------

    describe('email-junk button', () => {
        test('moves email from Review to Junk', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-junk:42:Review');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Review', 42, 'Junk');
        });

        test('calls deferUpdate immediately and updates embed with red color and Junked title', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, deferUpdate, editReply } = makeInteraction('email-junk:42:Review');

            await handler.handleButton(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(editReply).toHaveBeenCalledTimes(1);
            const callArg  = editReply.mock.calls[0]?.[0] as InteractionUpdateOptions;
            expect(callArg.components).toEqual([]);
            const embedData = (callArg.embeds![0] as { toJSON(): { title: string, color: number } }).toJSON();
            expect(embedData.title).toBe('Junked');
            expect(embedData.color).toBe(0xFF_00_00);
        });

        test('does not start the allowlist flow', async () => {
            const wildDuck  = makeWildDuck();
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction } = makeInteraction('email-junk:42:Review');

            await handler.handleButton(interaction);

            expect(allowlistHandler.startFromApproval).not.toHaveBeenCalled();
        });
    });

    // -------------------------------------------------------------------------
    // email-allow button
    // -------------------------------------------------------------------------

    describe('email-allow button', () => {
        test('moves email from Review to CleanInbox', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-allow:42:Review');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Review', 42, 'CleanInbox');
        });

        test('moves email from Quarantine to CleanInbox', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-allow:42:Quarantine');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Quarantine', 42, 'CleanInbox');
        });

        test('calls deferUpdate immediately and updates embed with green color and Allowed title', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, deferUpdate, editReply } = makeInteraction('email-allow:42:Review');

            await handler.handleButton(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(editReply).toHaveBeenCalledTimes(1);
            const callArg  = editReply.mock.calls[0]?.[0] as InteractionUpdateOptions;
            expect(callArg.components).toEqual([]);
            const embedData = (callArg.embeds![0] as { toJSON(): { title: string, color: number } }).toJSON();
            expect(embedData.title).toBe('Allowed');
            expect(embedData.color).toBe(0x00_AA_00);
        });

        test('does not start the allowlist flow', async () => {
            const wildDuck  = makeWildDuck();
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction } = makeInteraction('email-allow:42:Review');

            await handler.handleButton(interaction);

            expect(allowlistHandler.startFromApproval).not.toHaveBeenCalled();
        });
    });

    // -------------------------------------------------------------------------
    // email-allowlist button
    // -------------------------------------------------------------------------

    describe('email-allowlist button', () => {
        test('fetches email to get sender address from Review folder', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            expect(wildDuck.getFullMessage).toHaveBeenCalledWith('Review', 42);
        });

        test('moves email from Review to CleanInbox', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Review', 42, 'CleanInbox');
        });

        test('moves message to CleanInbox and shows success embed', async () => {
            const email     = makeEmail({ from: { name: 'Alice Sender', address: 'alice@example.com' } });
            const wildDuck  = makeWildDuck(email);
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Review', 42, 'CleanInbox');
            expect(editReply).toHaveBeenCalledTimes(1);
        });

        test('does NOT call addPerson (PersonAllowlist write deferred to saga flow)', async () => {
            const email     = makeEmail({ from: { address: 'alice@example.com' } });
            const wildDuck  = makeWildDuck(email);
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            // The handler uses allowlistInteractionHandler.startFromApproval for the saga flow — not a direct allowlist write
            expect((allowlistHandler.startFromApproval as ReturnType<typeof mock>)).toHaveBeenCalledTimes(1);
        });

        test('calls deferUpdate immediately and updates embed with green color and allowlist title', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, deferUpdate, editReply } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(editReply).toHaveBeenCalledTimes(1);
            const callArg  = editReply.mock.calls[0]?.[0] as InteractionUpdateOptions;
            expect(callArg.components).toEqual([]);
            const embedData = (callArg.embeds![0] as { toJSON(): { title: string, color: number } }).toJSON();
            expect(embedData.title).toBe('Allowed \u2713');
            expect(embedData.color).toBe(0x00_AA_00);
        });

        test('allowlist handler moves message and shows success embed (allowlist addition is a separate saga flow)', async () => {
            const email    = makeEmail({ from: { name: 'Alice Sender', address: 'alice@example.com' } });
            const wildDuck = makeWildDuck(email);
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            // move happened
            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Review', 42, 'CleanInbox');
            // editReply called with success embed
            expect(editReply).toHaveBeenCalledTimes(1);
            const callArg = editReply.mock.calls[0]?.[0] as InteractionUpdateOptions & { content?: string };
            expect(callArg.components).toEqual([]);
            expect(callArg.embeds).toHaveLength(1);
        });

        test('passes sender name as display name hint to startFromApproval (non-empty name)', async () => {
            const email     = makeEmail({ from: { name: 'Alice Sender', address: 'alice@example.com' } });
            const wildDuck  = makeWildDuck(email);
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            const startCall = (allowlistHandler.startFromApproval as ReturnType<typeof mock>).mock.calls[0] as [unknown, string, string, string | undefined];
            // 4th argument is the display name hint — should be the sender name, not undefined
            expect(startCall[3]).toBe('Alice Sender');
        });

        test('passes undefined as display name hint when sender name is empty', async () => {
            const email     = makeEmail({ from: { name: '', address: 'alice@example.com' } });
            const wildDuck  = makeWildDuck(email);
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            const startCall = (allowlistHandler.startFromApproval as ReturnType<typeof mock>).mock.calls[0] as [unknown, string, string, string | undefined];
            // empty name should be coerced to undefined so the saga doesn't use '' as a hint
            expect(startCall[3]).toBeUndefined();
        });
    });

    // -------------------------------------------------------------------------
    // Folder validation
    // -------------------------------------------------------------------------

    describe('invalid folder in customId', () => {
        test('replies with error for invalid folder and no WildDuck calls', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, reply, editReply, deferUpdate } = makeInteraction('email-trash:42:InvalidFolder');

            await handler.handleButton(interaction);

            expect(reply).toHaveBeenCalledTimes(1);
            const replyArg = reply.mock.calls[0]?.[0] as { content: string, flags: MessageFlags };
            expect(replyArg.content).toBe('Invalid folder in button interaction.');
            expect(replyArg.flags).toBe(MessageFlags.Ephemeral);
            expect(wildDuck.moveMessage).not.toHaveBeenCalled();
            expect(deferUpdate).not.toHaveBeenCalled();
            expect(editReply).not.toHaveBeenCalled();
        });

        test('replies with error when folder part is missing', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, reply, editReply, deferUpdate } = makeInteraction('email-trash:42');

            await handler.handleButton(interaction);

            expect(reply).toHaveBeenCalledTimes(1);
            const replyArg = reply.mock.calls[0]?.[0] as { content: string, flags: MessageFlags };
            expect(replyArg.content).toBe('Invalid folder in button interaction.');
            expect(replyArg.flags).toBe(MessageFlags.Ephemeral);
            expect(wildDuck.moveMessage).not.toHaveBeenCalled();
            expect(deferUpdate).not.toHaveBeenCalled();
            expect(editReply).not.toHaveBeenCalled();
        });
    });

    // -------------------------------------------------------------------------
    // Folder value containing a space (encodeCustomId/parseCustomId end-to-end)
    // -------------------------------------------------------------------------

    describe('folder value with a space', () => {
        test('allows a customId built through encodeCustomId with the "Sent Mail" folder value', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const customId  = encodeCustomId({ prefix: 'email-allow', id: '42', value: EmailFolder.Sent });
            const { interaction } = makeInteraction(customId);

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).toHaveBeenCalledWith(EmailFolder.Sent, 42, EmailFolder.CleanInbox);
        });
    });

    // -------------------------------------------------------------------------
    // Invalid UID in customId
    // -------------------------------------------------------------------------

    describe('invalid UID in customId', () => {
        test('ignores email-trash button with missing UID part', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply } = makeInteraction('email-trash');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).not.toHaveBeenCalled();
            expect(editReply).not.toHaveBeenCalled();
        });

        test('ignores email-allow button with non-numeric UID', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply } = makeInteraction('email-allow:notanumber:Review');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).not.toHaveBeenCalled();
            expect(editReply).not.toHaveBeenCalled();
        });

        test('parses UID with explicit base-10 radix (hex-looking UID is not auto-detected as hex)', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-trash:0x10:Review');

            await handler.handleButton(interaction);

            // Number.parseInt('0x10', 10) stops at 'x' and yields 0 (base-10 parse of "0"),
            // whereas an auto-detected/base-0 parse would read '0x10' as hex 16.
            expect(wildDuck.moveMessage).toHaveBeenCalledWith('Review', 0, 'Trash');
        });
    });

    // -------------------------------------------------------------------------
    // Unknown button prefix
    // -------------------------------------------------------------------------

    describe('unknown button prefix', () => {
        test('ignores buttons that do not match email-* pattern', async () => {
            const wildDuck  = makeWildDuck();
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction, editReply } = makeInteraction('question:abc:opt1');

            await handler.handleButton(interaction);

            expect(wildDuck.moveMessage).not.toHaveBeenCalled();
            expect(allowlistHandler.startFromApproval).not.toHaveBeenCalled();
            expect(editReply).not.toHaveBeenCalled();
        });

        test('ignores email-unknown button', async () => {
            const wildDuck  = makeWildDuck();
            const handler   = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply } = makeInteraction('email-unknown:42:Review');

            await handler.handleButton(interaction);

            expect(editReply).not.toHaveBeenCalled();
        });
    });

    describe('public completion and ordering boundaries', () => {
        test.each([
            ['non-admin rejection', 'email-trash:42:Review', 'other-user-id'],
            ['invalid-folder rejection', 'email-trash:42:InvalidFolder', CRAIG_ID],
        ])('waits for the %s reply before completing', async (_label, customId, userId) => {
            const replyStarted = Promise.withResolvers<void>();
            const replyGate    = Promise.withResolvers<object>();
            const wildDuck     = makeWildDuck();
            const handler      = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction(customId, userId);
            // eslint-disable-next-line typescript/no-deprecated -- discord.js marks the fetchReply overload deprecated; this test gates the method mock without using fetchReply
            interaction.reply = mock(() => {
                replyStarted.resolve();
                return replyGate.promise;
            }) as typeof interaction.reply; // eslint-disable-line typescript/no-deprecated -- method type includes the deprecated fetchReply overload; this mock does not use fetchReply
            let completed = false;
            const operation = handler.handleButton(interaction).then((): void => {
                completed = true;
                return undefined;
            });

            try {
                await replyStarted.promise;
                await drainMicrotasks();
                expect(completed).toBeFalse();
            } finally {
                replyGate.resolve({});
                await operation;
            }
        });

        test('acknowledges the interaction before starting the review action', async () => {
            const deferStarted = Promise.withResolvers<void>();
            const deferGate    = Promise.withResolvers<object>();
            const wildDuck     = makeWildDuck();
            const handler      = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction('email-trash:42:Review');
            // eslint-disable-next-line typescript/no-deprecated -- discord.js marks the fetchReply overload deprecated; this test gates the method mock without using fetchReply
            interaction.deferUpdate = mock(() => {
                deferStarted.resolve();
                return deferGate.promise;
            }) as typeof interaction.deferUpdate; // eslint-disable-line typescript/no-deprecated -- method type includes the deprecated fetchReply overload; this mock does not use fetchReply
            const operation = handler.handleButton(interaction);

            try {
                await deferStarted.promise;
                expect(wildDuck.moveMessage).not.toHaveBeenCalled();
            } finally {
                deferGate.resolve({});
                await operation;
            }
        });

        test.each([
            ['junk', 'email-junk:42:Review'],
            ['allow', 'email-allow:42:Review'],
        ])('waits for the %s move before completing', async (_label, customId) => {
            const moveStarted = Promise.withResolvers<void>();
            const moveGate    = Promise.withResolvers<void>();
            const wildDuck    = makeWildDuck();
            wildDuck.moveMessage.mockImplementation(() => {
                moveStarted.resolve();
                return moveGate.promise;
            });
            const handler = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply } = makeInteraction(customId);
            let completed = false;
            const operation = handler.handleButton(interaction).then((): void => {
                completed = true;
                return undefined;
            });

            try {
                await moveStarted.promise;
                await drainMicrotasks();
                expect(completed).toBeFalse();
                expect(editReply).not.toHaveBeenCalled();
            } finally {
                moveGate.resolve();
                await operation;
            }
        });

        test.each([
            ['trash', 'email-trash:42:Review'],
            ['junk', 'email-junk:42:Review'],
            ['allow', 'email-allow:42:Review'],
            ['allowlist', 'email-allowlist:42:Review'],
        ])('waits for the %s terminal edit before completing', async (_label, customId) => {
            const editStarted = Promise.withResolvers<void>();
            const editGate    = Promise.withResolvers<object>();
            const wildDuck    = makeWildDuck();
            const handler     = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction } = makeInteraction(customId);
            interaction.editReply = mock(() => {
                editStarted.resolve();
                return editGate.promise;
            }) as typeof interaction.editReply;
            let completed = false;
            const operation = handler.handleButton(interaction).then((): void => {
                completed = true;
                return undefined;
            });

            try {
                await editStarted.promise;
                await drainMicrotasks();
                expect(completed).toBeFalse();
            } finally {
                editGate.resolve({});
                await operation;
            }
        });

        test('moves an allowlist-reviewed message before starting its approval saga', async () => {
            const moveStarted = Promise.withResolvers<void>();
            const moveGate    = Promise.withResolvers<void>();
            const wildDuck    = makeWildDuck();
            wildDuck.moveMessage.mockImplementation(() => {
                moveStarted.resolve();
                return moveGate.promise;
            });
            const allowlistHandler = makeAllowlistInteractionHandler();
            const handler = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction } = makeInteraction('email-allowlist:42:Review');
            const operation = handler.handleButton(interaction);

            try {
                await moveStarted.promise;
                expect(allowlistHandler.startFromApproval).not.toHaveBeenCalled();
            } finally {
                moveGate.resolve();
                await operation;
            }
        });

        test('finishes the approval saga before sending the allowlist success edit', async () => {
            const approvalStarted = Promise.withResolvers<void>();
            const approvalGate    = Promise.withResolvers<{ allowlistSuffix: string }>();
            const wildDuck        = makeWildDuck();
            const allowlistHandler = makeAllowlistInteractionHandler();
            allowlistHandler.startFromApproval = mock(() => {
                approvalStarted.resolve();
                return approvalGate.promise;
            });
            const handler = new EmailReviewHandler({ wildDuckClient: wildDuck.conn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: allowlistHandler });
            const { interaction, editReply } = makeInteraction('email-allowlist:42:Review');
            const operation = handler.handleButton(interaction);

            try {
                await approvalStarted.promise;
                expect(editReply).not.toHaveBeenCalled();
            } finally {
                approvalGate.resolve({ allowlistSuffix: '' });
                await operation;
            }
        });
    });

    // -------------------------------------------------------------------------
    // Error handling
    // -------------------------------------------------------------------------

    describe('a message that is no longer in its folder', () => {
        const GONE = { status: 404, kind: 'http' } as const;

        /** A handler whose mail server answers a move with `failure`. */
        function failingHandler(failure: Error): { handler: EmailReviewHandler, startFromApproval: ReturnType<typeof mock> } {
            const allowlistInteractionHandler = makeAllowlistInteractionHandler();
            const wildDuckClient = {
                moveMessage: mock(async () => {
                    throw failure;
                }),
                getFullMessage: mock(async () => makeEmail()),
            } as unknown as WildDuckClient;
            return {
                handler:           new EmailReviewHandler({ wildDuckClient, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler }),
                startFromApproval: allowlistInteractionHandler.startFromApproval as unknown as ReturnType<typeof mock>,
            };
        }

        /** What the card was edited to, its embeds as JSON. */
        function edits(editReply: ReturnType<typeof mock>): unknown[] {
            return editReply.mock.calls.map((call) => {
                const options = call[0] as { embeds: { toJSON: () => unknown }[] };
                return { ...options, embeds: options.embeds.map(embed => embed.toJSON()) };
            });
        }

        const notice = (folder: string): unknown => ({
            embeds: [{
                title:       `Message no longer in ${folder}`,
                description: 'It may have been moved or already handled. Nothing was changed.',
                color:       0x99_AA_B5,
            }],
            components: [],
        });

        test.each([
            ['email-trash', 'Review'],
            ['email-junk', 'Quarantine'],
            ['email-allow', 'INBOX'],
            ['email-allowlist', 'Review'],
        ])('%s says so on the card and logs it at info when WildDuck answers 404', async (prefix, folder) => {
            const { handler, startFromApproval } = failingHandler(new WildDuckError('no', undefined, GONE));
            const { interaction, editReply } = makeInteraction(`${prefix}:42:${folder}`);

            await handler.handleButton(interaction);

            expect(edits(editReply)).toEqual([notice(folder)]);
            expect(startFromApproval).not.toHaveBeenCalled();
            expect(mockLogger.error).not.toHaveBeenCalled();
            expect(mockLogger.info.mock.calls).toEqual([[{ uid: 42, folder, prefix, msg: 'Reviewed message is no longer in its folder' }]]);
        });

        test('allow + allowlist says so, moving and allowlisting nothing, when the message cannot be found to read', async () => {
            const moveMessage = mock(async () => undefined);
            const allowlistInteractionHandler = makeAllowlistInteractionHandler();
            const wildDuckClient = { moveMessage, getFullMessage: mock(async () => null) } as unknown as WildDuckClient;
            const handler = new EmailReviewHandler({ wildDuckClient, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler });
            const { interaction, editReply } = makeInteraction('email-allowlist:42:Review');

            await handler.handleButton(interaction);

            expect(edits(editReply)).toEqual([notice('Review')]);
            expect(moveMessage).not.toHaveBeenCalled();
            expect(allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            expect(mockLogger.error).not.toHaveBeenCalled();
            expect(mockLogger.info.mock.calls).toEqual([[{ uid: 42, folder: 'Review', prefix: 'email-allowlist', msg: 'Reviewed message is no longer in its folder' }]]);
        });

        test.each(['move', 'read'] as const)('waits for the gone-card edit after a missing message on %s', async (action) => {
            const wildDuckClient = {
                moveMessage: mock(async () => {
                    throw new WildDuckError('no', undefined, GONE);
                }),
                getFullMessage: mock(async () => null),
            } as unknown as WildDuckClient;
            const handler = new EmailReviewHandler({ wildDuckClient, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply } = makeInteraction(action === 'move' ? 'email-trash:42:Review' : 'email-allowlist:42:Review');
            const editGate = Promise.withResolvers<object>();
            editReply.mockReturnValue(editGate.promise);
            let completed = false;
            const operation = handler.handleButton(interaction).then((): void => {
                completed = true;
                return undefined;
            });

            try {
                await drainMicrotasks();
                expect(edits(editReply)).toEqual([notice('Review')]);
                expect(completed).toBe(false);
            } finally {
                editGate.resolve({});
                await operation;
            }
        });

        test('logs an error when the card cannot be edited to say so', async () => {
            const { handler } = failingHandler(new WildDuckError('no', undefined, GONE));
            const { interaction, editReply } = makeInteraction('email-trash:42:Review');
            const failure = new Error('editReply failure');
            editReply.mockRejectedValue(failure);

            await handler.handleButton(interaction);

            expect(editReply).toHaveBeenCalledTimes(1);
            expect(mockLogger.error.mock.calls).toEqual([[{ err: failure, msg: 'Failed to send error editReply' }]]);
        });

        test.each([
            ['another status', new WildDuckError('WildDuck API error: 500 (was 404)', undefined, { status: 500, kind: 'http' })],
            ['a 404 from logging in', new WildDuckError('no', undefined, { status: 404, kind: 'auth' })],
            ['no status', new WildDuckError('WildDuck API error: 404 Not Found')],
            ['a 404 that is not WildDuck\'s', new EmailError('404', undefined, GONE)],
        ])('keeps the general error for a failure with %s', async (_label, failure) => {
            const { handler } = failingHandler(failure);
            const { interaction, editReply } = makeInteraction('email-trash:42:Review');

            await handler.handleButton(interaction);

            expect(editReply.mock.calls).toEqual([[{ content: 'An error occurred processing your request. Please try again.', embeds: [], components: [] }]]);
            expect(mockLogger.error.mock.calls).toEqual([[{ err: failure, uid: 42, prefix: 'email-trash', msg: 'Review button handler failed' }]]);
            expect(mockLogger.info).not.toHaveBeenCalled();
        });
    });

    describe('error handling', () => {
        test('logs error and sends editReply when move throws', async () => {
            const moveMessage    = mock(async () => {
                throw new Error('WildDuck failure');
            });
            const getFullMessage = mock(async () => makeEmail());
            const wildDuckConn   = { moveMessage, getFullMessage } as unknown as WildDuckClient;
            const handler        = new EmailReviewHandler({ wildDuckClient: wildDuckConn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const { interaction, editReply, deferUpdate } = makeInteraction('email-trash:42:Review');

            await handler.handleButton(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith({
                err:    expect.objectContaining({ message: 'WildDuck failure' }),
                uid:    42,
                prefix: 'email-trash',
                msg:    'Review button handler failed',
            });
            expect(editReply).toHaveBeenCalledTimes(1);
            const editReplyArg = editReply.mock.calls[0]?.[0] as { content: string };
            expect(editReplyArg.content).toContain('error');
        });

        test('logs error when editReply also throws', async () => {
            const moveMessage    = mock(async () => {
                throw new Error('WildDuck failure');
            });
            const getFullMessage = mock(async () => makeEmail());
            const wildDuckConn   = { moveMessage, getFullMessage } as unknown as WildDuckClient;
            const handler        = new EmailReviewHandler({ wildDuckClient: wildDuckConn, adminDiscordUserId: CRAIG_ID, allowlistInteractionHandler: makeAllowlistInteractionHandler() });
            const deferUpdate    = mock(async () => ({}));
            const editReply      = mock(async () => {
                throw new Error('editReply failure');
            });
            const followUp    = mock(async () => ({}));
            const reply       = mock(async () => ({}));
            const interaction = {
                customId: 'email-trash:42:Review',
                user:     { id: CRAIG_ID },
                deferUpdate,
                editReply,
                followUp,
                reply,
            } as unknown as ButtonInteraction;

            await handler.handleButton(interaction);

            expect(mockLogger.error).toHaveBeenCalledTimes(2);
            expect(mockLogger.error).toHaveBeenNthCalledWith(1, {
                err:    expect.objectContaining({ message: 'WildDuck failure' }),
                uid:    42,
                prefix: 'email-trash',
                msg:    'Review button handler failed',
            });
            expect(mockLogger.error).toHaveBeenNthCalledWith(2, {
                err: expect.objectContaining({ message: 'editReply failure' }),
                msg: 'Failed to send error editReply',
            });
        });
    });
});
