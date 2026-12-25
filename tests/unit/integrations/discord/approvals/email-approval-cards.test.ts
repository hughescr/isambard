import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { APIButtonComponentWithCustomId, Message } from 'discord.js';
import { inspectCardEditGate } from '../../../../helpers/card-edit-gate';
import { mockLogger } from '../../../../setup';
import { ApprovalCardEditGate, approvalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import type { EmailApprovalCard } from '@/integrations/discord/approvals/email-approval-card';
import { EmailApprovalCardPresenter, type ApprovalCardMessage, type EmailApprovalCardPresenterDeps } from '@/integrations/discord/approvals/email-approval-cards';
import type { SendResult } from '@/integrations/discord/capability';
import { htmlMarker, type WildDuckMessage } from '@/integrations/email';
import type { OutboxCompletion } from '@/services';
import { appendDeliveryCode } from '@/utils';

const OLD_UID = 42;
const NEW_UID = 55;
const SUPERSEDED = {
    title:       'Superseded by a newer card',
    description: 'This draft was amended. Use the newer approval card below; nothing on this one acts any more.',
    color:       0x99_AA_B5,
};
const NOT_GREY = 'Could not turn the old approval card grey';

function draft(uid: number, metaData: Record<string, unknown> = {}): WildDuckMessage {
    return { id: uid, draft: true, subject: 'Hello', from: { address: 'izzy@example.com' }, to: [{ address: 'a@example.com' }], text: 'Body', metaData };
}

function controls(uid: number | undefined): unknown[] {
    return uid === undefined ? [] : [{ components: [{ customId: `email-send-approve:${uid}` }, { customId: `email-send-reject:${uid}` }] }];
}

type CardEdit = EmailApprovalCard & { content: string };

/** A posted card whose live controls act on `uid` (none when undefined); only a fresh read finds `content`. */
function cardMessage(id: string, uid: number | undefined, content = '') {
    const edit = mock(async (_payload: CardEdit): Promise<unknown> => undefined);
    const fetch = mock(async (_force: boolean): Promise<ApprovalCardMessage> => ({ id, content, components: controls(uid), fetch, edit }));
    return { id, content: 'content of an old read', components: controls(uid), fetch, edit };
}

function customIdsOf(card: EmailApprovalCard): string[] {
    return card.components.flatMap(row => row.toJSON().components.map(c => (c as APIButtonComponentWithCustomId).custom_id));
}

/** The URLs of a card's link buttons. */
function linkUrlsOf(card: EmailApprovalCard): string[] {
    return card.components.flatMap(row => row.toJSON().components.flatMap(c => ('url' in c ? [c.url] : [])));
}

async function drainMicrotasks(): Promise<void> {
    for(let i = 0; i < 20; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

function makeHarness(stored: WildDuckMessage | null, recent: ApprovalCardMessage[] = [], overrides: Partial<EmailApprovalCardPresenterDeps> = {}) {
    const gate = new ApprovalCardEditGate();
    const deps = {
        getMessage:           mock(async (_folder: string, _uid: number): Promise<WildDuckMessage | null> => stored),
        markSupersededLocked: mock(async (_oldUid: number, _newUid: number): Promise<boolean> => true),
        isDraftObsolete:      mock(async (_uid: number): Promise<boolean> => false),
        postCard:             mock(async (_card: EmailApprovalCard, _completion: OutboxCompletion): Promise<SendResult> => ({ status: 'sent', message: {} as Message })), // boundary cast: the presenter reads only the status
        recentMessages:       mock(async (): Promise<readonly ApprovalCardMessage[]> => recent),
    };
    const presenter = new EmailApprovalCardPresenter({
        wildDuckClient: { getMessage: deps.getMessage },
        draftMeta:      { markSupersededLocked: deps.markSupersededLocked, isDraftObsolete: deps.isDraftObsolete },
        postCard:       deps.postCard,
        recentMessages: deps.recentMessages,
        cardEdits:      gate,
        ...overrides,
    });
    return { ...deps, presenter, gate };
}

describe('EmailApprovalCardPresenter', () => {
    beforeEach(() => {
        mockLogger.warn.mockClear();
    });

    describe('present', () => {
        test('renders the stored draft on a new card and looks for no old one', async () => {
            const h = makeHarness(draft(NEW_UID));

            expect(await h.presenter.present(NEW_UID)).toBe('posted');

            expect(h.getMessage.mock.calls).toEqual([['Drafts', NEW_UID]]);
            expect(h.postCard).toHaveBeenCalledTimes(1);
            const [card, completion] = h.postCard.mock.calls[0];
            expect(card.embeds[0].toJSON()).toMatchObject({ title: 'Outbound Email Approval Required', description: 'Body' });
            expect(customIdsOf(card)).toEqual(['email-send-approve:55', 'email-send-approveallowlist:55', 'email-send-reject:55']);
            expect(completion).toStrictEqual({ kind: 'email_approval_card', draftUid: NEW_UID });
            expect(h.recentMessages).not.toHaveBeenCalled();
        });

        test('reports missing, posting nothing, when the draft is not found', async () => {
            const h = makeHarness(null);

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe('missing');
            expect(h.postCard).not.toHaveBeenCalled();
            expect(h.recentMessages).not.toHaveBeenCalled();
        });

        test('a draft read failure propagates', async () => {
            const h = makeHarness(draft(NEW_UID));
            h.getMessage.mockImplementation(async () => {
                throw new Error('wildduck down');
            });

            await expect(h.presenter.present(NEW_UID)).rejects.toThrow('wildduck down');
        });

        test('posts a new card for an amended draft first, and then turns the old card into a grey notice without buttons', async () => {
            const old = cardMessage('card-1', OLD_UID);
            const h = makeHarness(draft(NEW_UID), [cardMessage('other', 7), old]);

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe('posted');

            expect(customIdsOf(h.postCard.mock.calls[0][0])[0]).toBe('email-send-approve:55');
            expect(h.postCard.mock.invocationCallOrder[0]).toBeLessThan(h.recentMessages.mock.invocationCallOrder[0]);
            expect(old.fetch.mock.calls).toEqual([[true]]);
            expect(old.edit).toHaveBeenCalledTimes(1);
            const [notice] = old.edit.mock.calls[0];
            expect(notice.embeds.map(embed => embed.toJSON())).toEqual([SUPERSEDED]);
            expect(notice.components).toEqual([]);
            expect(notice.content).toBe('');
            expect(inspectCardEditGate(h.gate).pendingEdit('card-1')).toBeUndefined();
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test.each([
            ['keeps the delivery code of the old card, which proves to a replay that it was posted', appendDeliveryCode('', 'iz1'), appendDeliveryCode('', 'iz1')],
            ['keeps only the delivery code when there is text before it', appendDeliveryCode('Select recipients', 'iz1'), appendDeliveryCode('', 'iz1')],
            ['removes the instruction of the allowlist menu, which has no delivery code', 'Select recipients', ''],
        ])('%s', async (_name, content, kept) => {
            const old = cardMessage('card-1', OLD_UID, content);
            const h = makeHarness(draft(NEW_UID), [old]);

            await h.presenter.present(NEW_UID, OLD_UID);

            expect(old.edit.mock.calls.map(([notice]) => notice.content)).toEqual([kept]);
        });

        test('leaves a card alone that acts on another draft', async () => {
            const other = cardMessage('other', 7);
            const h = makeHarness(draft(NEW_UID), [other]);

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe('posted');

            expect(other.fetch).not.toHaveBeenCalled();
            expect(other.edit).not.toHaveBeenCalled();
        });

        test('turns every card of the old draft grey, when an unclear post left two', async () => {
            const cards = [cardMessage('card-1', OLD_UID), cardMessage('card-2', OLD_UID)];
            const h = makeHarness(draft(NEW_UID), cards);

            await h.presenter.present(NEW_UID, OLD_UID);

            expect(cards.map(card => card.edit.mock.calls.length)).toEqual([1, 1]);
        });

        test('leaves an old card alone whose controls are gone in the fresh read', async () => {
            const old = { ...cardMessage('card-1', OLD_UID) };
            const decided = cardMessage('card-1', undefined);
            old.fetch = mock(async () => decided);
            const h = makeHarness(draft(NEW_UID), [old]);

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe('posted');

            expect(old.edit).not.toHaveBeenCalled();
            expect(decided.edit).not.toHaveBeenCalled();
            expect(inspectCardEditGate(h.gate).pendingEdit('card-1')).toBeUndefined();
        });

        test('waits for a click that holds the old card before reading it', async () => {
            const old = cardMessage('card-1', OLD_UID);
            const h = makeHarness(draft(NEW_UID), [old]);
            const releaseClick = inspectCardEditGate(h.gate).hold('card-1');

            const presenting = h.presenter.present(NEW_UID, OLD_UID);
            await drainMicrotasks();
            expect(h.postCard).toHaveBeenCalledTimes(1);
            expect(old.fetch).not.toHaveBeenCalled();

            releaseClick();
            expect(await presenting).toBe('posted');
            expect(old.edit).toHaveBeenCalledTimes(1);
        });

        test('a failed look for the old card is logged and the new card stays posted', async () => {
            const h = makeHarness(draft(NEW_UID));
            const failure = new Error('Discord unavailable');
            h.recentMessages.mockImplementation(async () => {
                throw failure;
            });

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe('posted');
            expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, uid: OLD_UID, msg: NOT_GREY }]]);
        });

        test.each(['fetch', 'edit'] as const)('a failed %s of the old card is logged and releases it, and the new card stays posted', async (step) => {
            const old = cardMessage('card-1', OLD_UID);
            const failure = new Error('refused');
            old[step].mockImplementation(async () => {
                throw failure;
            });
            const h = makeHarness(draft(NEW_UID), [old]);

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe('posted');
            expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, uid: OLD_UID, msg: NOT_GREY }]]);
            expect(inspectCardEditGate(h.gate).pendingEdit('card-1')).toBeUndefined();
        });

        test.each([
            ['queued', { status: 'queued', outboxId: 'o1' }],
            ['failed', { status: 'unavailable' }],
        ] as const)('reports a new card that was not posted as %s, and leaves the old card alone', async (presentation, result) => {
            const h = makeHarness(draft(NEW_UID), [cardMessage('card-1', OLD_UID)]);
            h.postCard.mockImplementation(async () => result);

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe(presentation);
            expect(h.recentMessages).not.toHaveBeenCalled();
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('a post that throws is logged and reported failed, and leaves the old card alone', async () => {
            const h = makeHarness(draft(NEW_UID), [cardMessage('card-1', OLD_UID)]);
            const failure = new Error('channel gone');
            h.postCard.mockImplementation(async () => {
                throw failure;
            });

            expect(await h.presenter.present(NEW_UID, OLD_UID)).toBe('failed');
            expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, uid: NEW_UID, msg: 'Failed to post the outbound email approval card' }]]);
            expect(h.recentMessages).not.toHaveBeenCalled();
        });
    });

    describe('the preview link', () => {
        const TOKEN = 't'.repeat(43);
        const previewUrlFor = (uid: number, token: string): string => `https://mac.ts.net/d/${uid}/${token}`;

        test.each([
            ['links to the draft\'s preview when preview is on and the draft has a token', { previewToken: TOKEN }, previewUrlFor, [`https://mac.ts.net/d/55/${TOKEN}`]],
            ['has no link when the draft has no token', {}, previewUrlFor, []],
            ['has no link when preview is off', { previewToken: TOKEN }, undefined, []],
            ['has no link while the preview is not published on the tailnet', { previewToken: TOKEN }, () => undefined, []],
        ])('%s', async (_name, metaData, previewUrls, expected) => {
            const h = makeHarness(draft(NEW_UID, metaData), [], { previewUrlFor: previewUrls });

            await h.presenter.present(NEW_UID);

            expect(linkUrlsOf(h.postCard.mock.calls[0][0])).toEqual(expected);
        });
    });

    describe('markDeleted', () => {
        test('turns the card of the draft into a deleted card, which keeps the summary and has no buttons', async () => {
            const card = cardMessage('card-1', OLD_UID);
            const h = makeHarness(null, [card]);
            const html = '<p>Rendered</p>';

            expect(await h.presenter.markDeleted({ ...draft(OLD_UID, htmlMarker(html)), html: [html] }, OLD_UID)).toBe(true);

            const [edited] = card.edit.mock.calls[0];
            const embed = edited.embeds[0].toJSON();
            expect(embed.title).toBe('Draft deleted — nothing will be sent');
            expect(embed.fields?.slice(-2)).toEqual([{ name: 'Body', value: 'Has an HTML version (not shown here)' }, { name: 'Draft', value: 'Drafts:42' }]);
            expect(edited.components).toEqual([]);
            expect(edited.content).toBe('');
        });

        test('says that no card was marked when none acts on the draft', async () => {
            const h = makeHarness(null, [cardMessage('card-1', 7)]);

            expect(await h.presenter.markDeleted(draft(OLD_UID), OLD_UID)).toBe(false);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('says that no card was marked when the edit fails', async () => {
            const card = cardMessage('card-1', OLD_UID);
            const failure = new Error('edit refused');
            card.edit.mockImplementation(async () => {
                throw failure;
            });
            const h = makeHarness(null, [card]);

            expect(await h.presenter.markDeleted(draft(OLD_UID), OLD_UID)).toBe(false);
            expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, uid: OLD_UID, msg: NOT_GREY }]]);
        });
    });

    test.each([true, false])('markSuperseded answers as the draft metaData owner\'s held-lock write does (%p)', async (marked) => {
        const h = makeHarness(null);
        h.markSupersededLocked.mockImplementation(async () => marked);

        expect(await h.presenter.markSuperseded(OLD_UID, NEW_UID)).toBe(marked);
        expect(h.markSupersededLocked.mock.calls).toEqual([[OLD_UID, NEW_UID]]);
    });

    test.each([true, false])('isObsolete answers as the draft metaData owner does (%p)', async (obsolete) => {
        const h = makeHarness(null);
        h.isDraftObsolete.mockImplementation(async () => obsolete);

        expect(await h.presenter.isObsolete(OLD_UID)).toBe(obsolete);
        expect(h.isDraftObsolete.mock.calls).toEqual([[OLD_UID]]);
    });

    test('defaults to the process-wide card gate', async () => {
        const old = cardMessage('card-1', OLD_UID);
        const h = makeHarness(draft(NEW_UID), [old], { cardEdits: undefined });
        const releaseClick = inspectCardEditGate(approvalCardEditGate).hold('card-1');

        const presenting = h.presenter.present(NEW_UID, OLD_UID);
        await drainMicrotasks();
        expect(h.recentMessages).toHaveBeenCalledTimes(1);
        expect(old.fetch).not.toHaveBeenCalled();

        releaseClick();
        expect(await presenting).toBe('posted');
        expect(old.fetch).toHaveBeenCalledTimes(1);
    });
});
