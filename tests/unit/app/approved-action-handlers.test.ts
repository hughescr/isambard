import { describe, expect, mock, test } from 'bun:test';
import { createApprovedActionHandlers } from '@/app/approved-action-handlers';
import { EmailFolder } from '@/config';
import type { BlueskyClient } from '@/integrations/bsky';
import type { WildDuckClient } from '@/integrations/email';

const SINCE = new Date('2026-09-23T12:00:00.000Z');
const UNTIL = new Date('2026-09-23T12:01:00.000Z');
const PARENT = { uri: 'at://did:plc:a/app.bsky.feed.post/parent', cid: 'bafyparent' };
const ROOT = { uri: 'at://did:plc:a/app.bsky.feed.post/root', cid: 'bafyroot' };
const REPLY_PARAMS = { text: 'Hi', parentUri: PARENT.uri, parentCid: PARENT.cid };
const DM_PARAMS = { text: 'Hey', convoId: 'convo-1' };
const EMAIL_PARAMS = { uid: 42, messageId: '<d@x>', draftDate: '2026-09-23T12:00:00.000Z' };
const TYPES = ['bsky_reply', 'bsky_dm', 'email_send'] as const;

function makeBskyClient() {
    return {
        replyToPost:        mock(async () => ({})),
        sendDirectMessage:  mock(async () => ({})),
        listOwnPostRecords: mock(async () => ({ records: [] })),
        getMessageLog:      mock(async () => ({ messages: [] })),
        ownDid:             'did:plc:izzy',
    };
}

function makeWildDuckClient() {
    return {
        getMessage:             mock(async () => ({ id: 42, draft: true, messageId: '<d@x>', date: '2026-09-23T12:00:00.000Z', metaData: {} })),
        findMessageByMessageId: mock(async () => ({ id: 7 })),
        submitMessage:          mock(async () => undefined),
    };
}

function makeHandlers(clients: { bsky?: ReturnType<typeof makeBskyClient>, wildDuck?: ReturnType<typeof makeWildDuckClient> } = {}) {
    return createApprovedActionHandlers({
        bskyClient: clients.bsky as unknown as BlueskyClient | undefined, // boundary cast: only what the handlers call
        emailSetup: clients.wildDuck && { wildDuckClient: clients.wildDuck as unknown as WildDuckClient }, // boundary cast: only what the handlers call
    });
}

describe('createApprovedActionHandlers — executors', () => {
    const attempt = { actionId: 'action-1', firstSend: true };

    test('a Bluesky reply is sent with its text, its parent and its root', async () => {
        const bsky = makeBskyClient();
        const { signal } = new AbortController();
        await makeHandlers({ bsky }).executors.bsky_reply({ ...REPLY_PARAMS, rootUri: ROOT.uri, rootCid: ROOT.cid }, signal, attempt);
        expect(bsky.replyToPost.mock.calls as unknown[][]).toEqual([['Hi', { parent: PARENT, root: ROOT }, signal]]);
        expect(bsky.sendDirectMessage).not.toHaveBeenCalled();
    });

    test.each([
        ['no root', {}],
        ['a root without its CID', { rootUri: ROOT.uri }],
        ['a root without its URI', { rootCid: ROOT.cid }],
    ])('a Bluesky reply stored with %s is sent without a root', async (_name, root) => {
        const bsky = makeBskyClient();
        await makeHandlers({ bsky }).executors.bsky_reply({ ...REPLY_PARAMS, ...root }, new AbortController().signal, attempt);
        const [call] = bsky.replyToPost.mock.calls as unknown[][];
        expect(call[1]).toStrictEqual({ parent: PARENT, root: undefined });
    });

    test('a Bluesky message is sent to its conversation', async () => {
        const bsky = makeBskyClient();
        const { signal } = new AbortController();
        await makeHandlers({ bsky }).executors.bsky_dm(DM_PARAMS, signal, attempt);
        expect(bsky.sendDirectMessage.mock.calls as unknown[][]).toEqual([['convo-1', 'Hey', signal]]);
        expect(bsky.replyToPost).not.toHaveBeenCalled();
    });

    // Without this, a post that Bluesky refused would be recorded as sent.
    test.each([
        ['bsky_reply', 'replyToPost', REPLY_PARAMS],
        ['bsky_dm', 'sendDirectMessage', DM_PARAMS],
    ] as const)('%s fails when Bluesky refuses the send', async (type, method, params) => {
        const bsky = makeBskyClient();
        bsky[method].mockRejectedValue(new Error('refused'));
        await expect(makeHandlers({ bsky }).executors[type](params, new AbortController().signal, attempt)).rejects.toThrow('refused');
    });

    test('an email whose draft no longer carries the approval is read, and not submitted', async () => {
        const wildDuck = makeWildDuckClient();
        await expect(makeHandlers({ wildDuck }).executors.email_send(EMAIL_PARAMS, new AbortController().signal, attempt))
            .rejects.toThrow('its approval marker is missing or names another approval');
        expect(wildDuck.getMessage).toHaveBeenCalledTimes(1);
        expect(wildDuck.submitMessage).not.toHaveBeenCalled();
    });

    test.each([
        ['bsky_reply', 'Bluesky client not available'],
        ['bsky_dm', 'Bluesky client not available'],
        ['email_send', 'Email not available'],
    ] as const)('%s rejects when its service was never set up', async (type, invariant) => {
        await expect(makeHandlers().executors[type]({}, new AbortController().signal, attempt))
            .rejects.toMatchObject({ context: { location: `approvedActionExecutor.${type}`, invariant } });
    });
});

describe('createApprovedActionHandlers — verifiers', () => {
    const inputFor = (params: Record<string, unknown>) => ({ params, since: SINCE, until: UNTIL, signal: new AbortController().signal });

    test('two replies are alike by parent and text, two messages by conversation and text, and two emails never', () => {
        const { verifiers } = makeHandlers();
        const params = { ...REPLY_PARAMS, ...DM_PARAMS, ...EMAIL_PARAMS };
        expect(TYPES.map(type => verifiers[type].contentKey(params))).toEqual([JSON.stringify([PARENT.uri, 'Hey']), JSON.stringify(['convo-1', 'Hey']), undefined]);
    });

    test('a Bluesky reply is looked for among the posts of the account', async () => {
        const bsky = makeBskyClient();
        expect(await makeHandlers({ bsky }).verifiers.bsky_reply.check(inputFor(REPLY_PARAMS))).toEqual({ verdict: 'not-delivered' });
        expect(bsky.listOwnPostRecords).toHaveBeenCalledTimes(1);
        expect(bsky.getMessageLog).not.toHaveBeenCalled();
    });

    test('a Bluesky message is looked for in its conversation', async () => {
        const bsky = makeBskyClient();
        expect(await makeHandlers({ bsky }).verifiers.bsky_dm.check(inputFor(DM_PARAMS))).toEqual({ verdict: 'not-delivered' });
        expect(bsky.getMessageLog).toHaveBeenCalledWith('convo-1', expect.anything());
        expect(bsky.listOwnPostRecords).not.toHaveBeenCalled();
    });

    test('an email is looked for in Sent Mail by its Message-ID', async () => {
        const wildDuck = makeWildDuckClient();
        const input = inputFor(EMAIL_PARAMS);
        expect(await makeHandlers({ wildDuck }).verifiers.email_send.check(input)).toEqual({ verdict: 'delivered' });
        expect(wildDuck.findMessageByMessageId).toHaveBeenCalledWith(EmailFolder.Sent, '<d@x>', input.signal);
    });

    test.each([
        ['bsky_reply', 'Bluesky client not available'],
        ['bsky_dm', 'Bluesky client not available'],
        ['email_send', 'Email not available'],
    ] as const)('the check of %s rejects when its service was never set up', async (type, invariant) => {
        await expect(makeHandlers().verifiers[type].check(inputFor({})))
            .rejects.toMatchObject({ context: { location: `approvedActionExecutor.verifiers.${type}`, invariant } });
    });
});
