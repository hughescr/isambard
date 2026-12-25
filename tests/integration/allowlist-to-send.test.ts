/**
 * Who gets a message without approval: the tools that send ask the allowlist, and the allowlist
 * answers from the database, also just after an admin's click changed a contact. The store, the
 * tools and the click handler are the real ones; only the clients and Discord are fake.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ButtonInteraction, ChatInputCommandInteraction, ModalSubmitInteraction } from 'discord.js';
import { callSdkTool } from '../helpers/sdk-mcp-client';
import { createTestDatabase } from '../helpers/sqlite-test-db';
import { createBskyMCPServer } from '@/agent/bsky-mcp-server';
import { createEmailMCPServer } from '@/agent/email-mcp-server';
import { ContactNotFoundError } from '@/errors';
import type { BlueskyClient } from '@/integrations/bsky';
import { AllowlistCommandHandler, buildAllowlistCommand } from '@/integrations/discord/allowlist-commands';
import { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { ContactApprovalHandler, ContactCommandHandler } from '@/integrations/discord/contact-commands';
import type { WildDuckClient } from '@/integrations/email';
import { AllowlistSagaBackend, AllowlistSagaExecutor } from '@/services';
import { ContactBackend, PersonAllowlist, createPersonId, type Contact, type ContactIdentifier } from '@/storage';

const ALICE_ID = createPersonId('alice');
const HOME = { platform: 'email', value: 'alice@home.example' } as const;
const WORK = { platform: 'email', value: 'alice@work.example' } as const;
const HANDLE = { platform: 'bsky', value: 'alice.bsky.social' } as const;
const POST = { uri: 'at://did:plc:alice/app.bsky.feed.post/1', cid: 'bafyalice' };

let db: Database;
let contacts: ContactBackend;
let allowlist: PersonAllowlist;
/** What left without approval, and what asked for it. */
let sent: string[];
let asked: string[];

beforeEach(() => {
    db = createTestDatabase();
    contacts = new ContactBackend(db);
    allowlist = new PersonAllowlist(db);
    sent = [];
    asked = [];
});

afterEach(() => {
    db.close();
});

/** Stores Alice under `identifiers`, on the allowlist. */
async function allowAlice(...identifiers: ContactIdentifier[]): Promise<void> {
    await contacts.putContact({ personId: ALICE_ID, displayName: 'Alice', identifiers, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    await allowlist.addPerson(ALICE_ID, { addedBy: 'test' });
}

function emailServer() {
    const wildDuckClient = {
        getUserAddresses:      async () => [{ id: '1', address: 'izzy@example.com', name: 'Izzy', main: true, tags: ['formal'] }],
        getMailboxId:          () => 'mailbox-1',
        uploadMessage:         async () => 7,
        getMessage:            async (_folder: string, id: number) => ({ id, messageId: '<m@x>', date: '2026-11-17T10:00:00.000Z', draft: true, from: { address: HOME.value }, to: [], subject: 'Hi' }),
        updateMessageMetadata: async () => undefined,
        updateMessageFlags:    async () => undefined,
        submitMessage:         async () => void sent.push('email'),
    } as unknown as WildDuckClient; // boundary cast: only what a send uses
    const present = async (): Promise<'posted'> => {
        asked.push('email');
        return 'posted';
    };
    return createEmailMCPServer({ wildDuckClient, allowlist, approvalCards: { present } as unknown as NonNullable<Parameters<typeof createEmailMCPServer>[0]['approvalCards']> }); // boundary cast: only what a send uses
}

function bskyServer() {
    const client = {
        ownHandle:                 'izzy.bsky.social',
        getPost:                   async () => ({ author: { handle: HANDLE.value } }),
        getProfile:                async (handle: string) => ({ did: `did:plc:${handle}`, handle }),
        getConversationForMembers: async () => ({ id: 'convo-1' }),
        validatePostText:          async () => undefined,
        validateDMText:            async () => undefined,
        replyToPost:               async () => {
            sent.push('reply');
            return { uri: 'at://sent' };
        },
        sendDirectMessage: async () => void sent.push('message'),
    } as unknown as BlueskyClient; // boundary cast: only what a send uses
    return createBskyMCPServer({
        client,
        allowlist,
        sendApprovalRequest:   async () => void asked.push('reply'),
        sendDMApprovalRequest: async () => void asked.push('message'),
    });
}

const EMAIL = { subject: 'Hi', body: 'Hello' };
const sendTo = async (...to: string[]) => callSdkTool(emailServer(), 'sendEmail', { ...EMAIL, to });
const messageTo = async (...recipients: string[]) => callSdkTool(bskyServer(), 'sendDirectMessage', { recipients, text: 'Hello' });

/** Every tool call that can send to a person without approval, with an identifier of Alice. */
const SENDS = [
    ['email', HOME, async () => sendTo(HOME.value)],
    ['email', HOME, async () => callSdkTool(emailServer(), 'replyToEmail', { message: 'CleanInbox:3', body: 'Hello', mode: 'reply' })],
    ['reply', HANDLE, async () => callSdkTool(bskyServer(), 'replyToPost', { text: 'Hello', parent: POST })],
    ['message', HANDLE, async () => messageTo(HANDLE.value)],
] as const;

describe('a send', () => {
    test.each(SENDS)('that is an %s to %p goes out only while the database allows the person', async (kind, identifier, send) => {
        await contacts.findOrCreate(identifier.platform, identifier.value, 'Alice');
        await send();
        expect({ sent, asked }).toEqual({ sent: [], asked: [kind] });

        await allowAlice(identifier, { platform: 'name', value: 'Alice' });
        await send();
        expect({ sent, asked }).toEqual({ sent: [kind], asked: [kind] });

        await contacts.removeIdentifier(ALICE_ID, identifier.platform, identifier.value);
        await send();
        expect({ sent, asked }).toEqual({ sent: [kind], asked: [kind, kind] });
    });

    test.each(SENDS)('that is an %s to %p asks for approval when the allowlist cannot be read', async (kind, identifier, send) => {
        await allowAlice(identifier);
        db.run("UPDATE contacts SET created_at = 'not a date'");

        await send();

        expect({ sent, asked }).toEqual({ sent: [], asked: [kind] });
    });

    test('to several people goes out when all are allowed, asks when one is not, and reads the allowlist once', async () => {
        await allowAlice(HOME, WORK, HANDLE, { platform: 'bsky', value: 'alice2.bsky.social' });
        const load = mock(allowlist.load.bind(allowlist));
        allowlist.load = load;

        await sendTo(HOME.value, WORK.value);
        await messageTo(HANDLE.value, 'alice2.bsky.social');
        expect({ sent, asked }).toEqual({ sent: ['email', 'message'], asked: [] });
        expect(load).toHaveBeenCalledTimes(2);

        await sendTo(HOME.value, 'bob@example.com');
        await messageTo(HANDLE.value, 'bob.bsky.social');
        expect({ sent, asked }).toEqual({ sent: ['email', 'message'], asked: ['email', 'message'] });
        expect(load).toHaveBeenCalledTimes(4);
    });
});

describe('an approved contact change', () => {
    async function approve(request: { addIdentifiers?: ContactIdentifier[], removeIdentifiers?: ContactIdentifier[], notes?: string }): Promise<void> {
        const handler = new ContactApprovalHandler(contacts);
        handler.storePendingRequest('u1', { action: 'update', personId: ALICE_ID, ...request });
        const discord = async () => undefined;
        await handler.handleButton({ customId: 'contact-approve:u1', deferUpdate: discord, editReply: discord, followUp: discord } as unknown as ButtonInteraction); // boundary cast: only what a click uses
    }

    test('that is refused half-way saves nothing, so the contact and who needs approval stay as they were', async () => {
        await allowAlice(HOME, WORK);
        const before = await contacts.getContact(ALICE_ID);

        await approve({ removeIdentifiers: [HOME, WORK], notes: 'gone' });

        expect(await contacts.getContact(ALICE_ID)).toEqual(before);
        await sendTo(HOME.value, WORK.value);
        expect({ sent, asked }).toEqual({ sent: ['email'], asked: [] });
    });

    test('decides about the next send at once', async () => {
        await allowAlice(HOME);

        await approve({ addIdentifiers: [WORK], removeIdentifiers: [HOME] });

        await sendTo(WORK.value);
        expect({ sent, asked }).toEqual({ sent: ['email'], asked: [] });
        await sendTo(HOME.value);
        expect({ sent, asked }).toEqual({ sent: ['email'], asked: ['email'] });
    });
});

describe('a card about a contact whose id another contact has taken', () => {
    const NEW_REQUEST_NEEDED = 'Nothing was changed: the contact that this card was made for has changed or no longer exists. If you still want this, a new request is needed.';
    let approvals: ContactApprovalHandler;
    let replies: string[];
    /** What the clicks changed on the card. */
    let edits: { embeds?: unknown, components: unknown[] }[];

    beforeEach(async () => {
        approvals = new ContactApprovalHandler(contacts);
        replies = [];
        edits = [];
        await allowAlice(HOME);
    });

    async function click(customId: string): Promise<void> {
        await approvals.handleButton({
            customId, deferUpdate: async () => undefined, editReply: async (edit: typeof edits[number]) => void edits.push(edit), followUp: async ({ content }: { content: string }) => void replies.push(content),
        } as unknown as ButtonInteraction); // boundary cast: only what a click uses
    }

    /** Asks for a deletion with the command, and gives the id of its confirmation button. */
    async function askToDelete(): Promise<string> {
        let confirm = '';
        await new ContactCommandHandler(contacts, 'admin', approvals).handle({
            user:       { id: 'admin' },
            options:    { getSubcommand: () => 'delete', getString: () => ALICE_ID },
            deferReply: async () => undefined,
            editReply:  async ({ components }: { components: { components: { data: { custom_id: string } }[] }[] }) => {
                confirm = components[0].components[0].data.custom_id;
            },
        } as unknown as ChatInputCommandInteraction); // boundary cast: only what the command uses
        return confirm;
    }

    /** Asks for one more address, and gives the id of the card's approval button. */
    async function askToAdd(): Promise<string> {
        approvals.storePendingRequest('u1', { action: 'update', personId: ALICE_ID, addIdentifiers: [WORK] });
        return 'contact-approve:u1';
    }

    const REQUESTS = [['change', askToAdd], ['deletion', askToDelete]] as const;

    test.each(REQUESTS)('changes nothing of the other contact for a %s, and says that a new request is needed', async (_kind, ask) => {
        const button = await ask();
        await contacts.deleteContact(ALICE_ID);
        contacts.createWithFreeId(ALICE_ID, { displayName: 'Alice', identifiers: [HOME], createdAt: '2026-01-01T00:00:00.001Z', updatedAt: '2026-01-01T00:00:00.000Z' });
        const replacement = await contacts.listContacts();

        await click(button);

        expect(await contacts.listContacts()).toEqual(replacement);
        expect(replies).toEqual([NEW_REQUEST_NEEDED]);
        expect(edits).toEqual([{ components: [] }]);
    });

    test.each(REQUESTS)('says for a %s of a contact that is gone that a new request is needed', async (_kind, ask) => {
        const button = await ask();
        await contacts.deleteContact(ALICE_ID);

        await click(button);

        expect(await contacts.listContacts()).toEqual([]);
        expect(replies).toEqual([NEW_REQUEST_NEEDED]);
    });

    test('still makes a change after an unrelated edit of the same contact, because its card shows only the change', async () => {
        const button = await askToAdd();
        await contacts.updateContact(ALICE_ID, { notes: 'edited meanwhile' });

        await click(button);

        expect(await contacts.getContact(ALICE_ID)).toMatchObject({ identifiers: [HOME, WORK], notes: 'edited meanwhile' });
        expect(replies).toEqual([]);
    });

    test('does not delete a contact that was edited meanwhile, because its card shows the whole contact', async () => {
        const button = await askToDelete();
        await contacts.addIdentifier(ALICE_ID, WORK);

        await click(button);

        expect(await contacts.getContact(ALICE_ID)).toMatchObject({ identifiers: [HOME, WORK] });
        expect(replies).toEqual([NEW_REQUEST_NEEDED]);
    });

    test.each(REQUESTS)('carries out a %s of the contact that it was made for', async (kind, ask) => {
        await click(await ask());

        expect(await contacts.listContacts()).toEqual(kind === 'deletion' ? [] : [expect.objectContaining({ identifiers: [HOME, WORK] })]);
        expect(replies).toEqual([]);
    });

    test('makes no request for a contact that does not exist', () => {
        expect(() => approvals.storePendingRequest('u1', { action: 'update', personId: createPersonId('nobody'), notes: 'x' })).toThrow(ContactNotFoundError);
    });
});

describe('an approval that allowlists a known contact', () => {
    type Starter = Parameters<AllowlistInteractionHandler['startFromApproval']>[0];

    /** Approves for `address`; gives the fields of the private reply by name. */
    async function approveAndAllow(address: ContactIdentifier & { platform: 'email' | 'bsky' }): Promise<Record<string, string>> {
        const handler = new AllowlistInteractionHandler({
            executor:       new AllowlistSagaExecutor({ db, contactBackend: contacts, personAllowlist: allowlist, allowlistSagaBackend: new AllowlistSagaBackend(db) }),
            contactBackend: contacts,
        });
        const replies: { data: { fields?: { name: string, value: string }[] } }[] = [];
        const followUp: Starter['followUp'] = async ({ embeds }) => void replies.push(...embeds ?? []);
        await handler.startFromApproval({ followUp }, address.platform, address.value);
        expect(replies).toHaveLength(1);
        return Object.fromEntries((replies[0].data.fields ?? []).map(({ name, value }) => [name, value]));
    }

    test.each([HOME, HANDLE])('through %p lists all that it allows, and the command that it names takes all of it back', async (address) => {
        await contacts.putContact({ personId: ALICE_ID, displayName: 'Alice', identifiers: [HOME, WORK, HANDLE], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });

        const reply = await approveAndAllow(address);

        expect(reply['Now allowed']).toBe('email: alice@home.example\nemail: alice@work.example\nbsky: alice.bsky.social');
        expect(allowlist.isAllowed('email', HOME.value, WORK.value)).toBe(true);
        expect(allowlist.isAllowed('bsky', HANDLE.value)).toBe(true);

        const [, command, subcommand, option, value] = /`\/([a-z]+) ([a-z]+) ([a-z]+):([a-z-]+)`/u.exec(reply['To undo this']) ?? [];
        expect(command).toBe(buildAllowlistCommand().name);
        await new AllowlistCommandHandler(allowlist, contacts, 'admin').handle({
            user:       { id: 'admin' },
            options:    { getSubcommand: () => subcommand, getString: (name: string) => (name === option ? value : null) },
            deferReply: async () => undefined,
            editReply:  async () => undefined,
        } as unknown as ChatInputCommandInteraction); // boundary cast: only what the command uses

        expect(allowlist.isAllowed('email', HOME.value)).toBe(false);
        expect(allowlist.isAllowed('email', WORK.value)).toBe(false);
        expect(allowlist.isAllowed('bsky', HANDLE.value)).toBe(false);
        expect(await contacts.getContact(ALICE_ID)).toMatchObject({ identifiers: [HOME, WORK, HANDLE] });
    });

    test('gives no row to an address that only stands inside another one and is not allowed', async () => {
        const odd = { platform: 'email', value: 'odd@home.example\nbsky: ghost.bsky.social' } as const;
        await contacts.putContact({ personId: ALICE_ID, displayName: 'Alice', identifiers: [HOME, odd], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });

        const reply = await approveAndAllow(HOME);

        expect(reply['Now allowed'].split('\n')).toEqual(['email: alice@home.example', 'email: odd@home.example↵bsky: ghost.bsky.social']);
        expect(allowlist.isAllowed('email', HOME.value, odd.value)).toBe(true);
        expect(allowlist.isAllowed('bsky', 'ghost.bsky.social')).toBe(false);
    });
});

describe('a review of who gets a new address', () => {
    const LATER = '2026-02-01T00:00:00.000Z';
    const BOB = { personId: createPersonId('bob'), displayName: 'Bob', identifiers: [WORK, { platform: 'email', value: 'bob@home.example' }], createdAt: LATER, updatedAt: LATER } satisfies Contact;
    const ADDRESS_TAKEN = 'Nobody was added to the allowlist: this address is already linked to the person on the card. To give it to somebody else, unlink it from them first.';
    let handler: AllowlistInteractionHandler;
    /** The buttons on the card that Discord shows now, by label, and what the admin read privately. */
    let buttons: Record<string, string>;
    let title: string | undefined;
    let fields: Record<string, string>;
    let cardText: string | undefined;
    let replies: string[];

    beforeEach(() => {
        handler = new AllowlistInteractionHandler({
            executor:       new AllowlistSagaExecutor({ db, contactBackend: contacts, personAllowlist: allowlist, allowlistSagaBackend: new AllowlistSagaBackend(db) }),
            contactBackend: contacts,
        });
        buttons = {};
        title   = undefined;
        replies = [];
    });

    interface Card {
        content?:    string
        embeds?:     { data: { title?: string, fields?: { name: string, value: string }[] } }[]
        components?: { components: { data: { label?: string, custom_id?: string } }[] }[]
    }

    async function draw(card: Card): Promise<void> {
        cardText = card.content;
        title = card.embeds?.[0]?.data.title;
        fields = Object.fromEntries((card.embeds?.[0]?.data.fields ?? []).map(({ name, value }) => [name, value]));
        buttons = Object.fromEntries((card.components ?? []).flatMap(row => row.components.map(({ data }) => [data.label, data.custom_id])));
    }

    async function click(customId: string | undefined): Promise<void> {
        await handler.handleButton({ customId, deferUpdate: async () => undefined, editReply: draw, followUp: async ({ content }: { content: string }) => void replies.push(content) } as unknown as ButtonInteraction); // boundary cast: only what a click uses
    }

    /** Submits the form behind "Set up allowlist entry"; `edit` is Discord's update of the card. */
    async function submitName(edit: (card: Card) => Promise<void> = draw, name = 'Alice'): Promise<void> {
        const customId = buttons['Set up allowlist entry']?.replace('allowlist-startmodal', 'allowlist-name');
        await handler.handleModalSubmit({
            customId, fields: { getTextInputValue: () => name }, deferUpdate: async () => undefined, editReply: edit, followUp: async ({ content }: { content: string }) => void replies.push(content),
        } as unknown as ModalSubmitInteraction); // boundary cast: only what a form uses
    }

    /** Approves a mail to Alice's new address, which asks who that is. */
    async function askWho(): Promise<void> {
        await handler.startFromApproval({ followUp: draw as unknown as Parameters<typeof handler.startFromApproval>[0]['followUp'] }, 'email', WORK.value); // boundary cast: the card is read structurally
    }

    async function putAlice(identifier: ContactIdentifier, at: string): Promise<void> {
        await contacts.putContact({ personId: ALICE_ID, displayName: 'Alice', identifiers: [identifier], createdAt: at, updatedAt: at });
    }

    test.each(['Yes, this person', 'No, show next'])('refuses "%s" when another contact has taken the id of the displayed one, and shows that contact', async (label) => {
        await putAlice(HOME, '2026-01-01T00:00:00.000Z');
        await askWho();
        await submitName();
        const shown = buttons[label];
        await contacts.deleteContact(ALICE_ID);
        await putAlice({ platform: 'email', value: 'other@alice.example' }, LATER);
        const replacement = await contacts.listContacts();

        await click(shown);

        expect(await contacts.listContacts()).toEqual(replacement);
        expect(allowlist.isPersonAllowed(ALICE_ID)).toBe(false);
        expect(title).toBe('Is this the same person?');
        expect(replies).toHaveLength(1);

        await click(buttons['Yes, this person']);
        expect(allowlist.isAllowed('email', WORK.value, 'other@alice.example')).toBe(true);
        expect(replies).toHaveLength(1);
    });

    test.each(['Yes, this person', 'Create new person'])('"%s" changes nothing when the review cannot be closed, and works when repeated', async (label) => {
        await putAlice(HOME, LATER);
        const before = await contacts.listContacts();
        await askWho();
        await submitName();
        db.run("CREATE TRIGGER refuse BEFORE UPDATE ON allowlist_sagas WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'refused'); END");

        await click(buttons[label]);

        expect(await contacts.listContacts()).toEqual(before);
        expect(await allowlist.list()).toEqual([]);
        expect(replies).toEqual(['Nobody was added to the allowlist, because this step failed. Your approval still counts. Please try this step again.']);
        expect(title).toBe('Is this the same person?');

        db.run('DROP TRIGGER refuse');
        await click(buttons[label]);
        expect(title).toBe('Added to Allowlist ✓');
        expect(allowlist.isAllowed('email', WORK.value)).toBe(true);
        expect(allowlist.isAllowed('email', HOME.value)).toBe(label === 'Yes, this person');
    });

    test.each([
        ['Yes, this person', true],
        ['No, show next', true],
        ['Create new person', true],
        ['the name alone, without a match', false],
    ])('adds nobody after "%s" when the address was linked to another contact meanwhile, and asks about that contact', async (label, matched) => {
        if(matched) {
            await putAlice(HOME, LATER);
        }
        await askWho();
        if(matched) {
            await submitName();
        }
        await contacts.putContact(BOB);
        const before = await contacts.listContacts();

        await (matched ? click(buttons[label]) : submitName(draw, 'Somebody'));

        expect(await contacts.listContacts()).toEqual(before);
        expect(await allowlist.list()).toEqual([]);
        expect(replies).toEqual([ADDRESS_TAKEN]);
        expect(title).toBe('Is this the same person?');
        expect(fields).toMatchObject({ 'Address to link': 'email: alice@work.example', Name: 'Bob' });

        await click(buttons['Yes, this person']);
        expect(title).toBe('Added to Allowlist ✓');
        const members = await allowlist.list();
        expect(members.map(({ personId }) => personId)).toEqual([BOB.personId]);
    });

    test('goes through every owner of the address, and creates the named person once it belongs to nobody', async () => {
        const second = { ...BOB, personId: createPersonId('carol'), displayName: 'Carol' };
        await askWho();
        await contacts.putContact(BOB);
        await contacts.putContact(second);
        await submitName();
        const shown = [fields.Name];
        for(const label of ['No, show next', 'No, show next', 'Create new person']) {
            // eslint-disable-next-line no-await-in-loop -- one click after another
            await click(buttons[label]);
            shown.push(fields.Name);
        }
        expect(shown).toEqual(['Bob', 'Carol', 'Bob', 'Bob']);
        expect(await allowlist.list()).toEqual([]);

        await contacts.removeIdentifier(BOB.personId, 'email', WORK.value);
        await contacts.removeIdentifier(second.personId, 'email', WORK.value);
        await click(buttons['Create new person']);

        expect(await contacts.getContact(ALICE_ID)).toMatchObject({ displayName: 'Alice', identifiers: [WORK] });
        expect(fields['Now allowed']).toBe('email: alice@work.example');
        expect(allowlist.isAllowed('email', WORK.value)).toBe(true);
        expect(allowlist.isAllowed('email', 'bob@home.example')).toBe(false);
    });

    test('links the address to the displayed person when they are one of its owners', async () => {
        await askWho();
        await contacts.putContact({ ...BOB, personId: createPersonId('aaron') });
        await putAlice(WORK, LATER);
        await submitName();
        expect(fields.Name).toBe('Alice');
        const before = await contacts.listContacts();

        await click(buttons['Yes, this person']);

        expect(await contacts.listContacts()).toEqual(before);
        const members = await allowlist.list();
        expect(members.map(({ personId }) => personId)).toEqual([ALICE_ID]);
    });

    test('names the address on the set-up card and on every review card, also on one drawn again', async () => {
        await contacts.putContact({ ...BOB, displayName: 'Alice too', identifiers: [HANDLE] });
        await putAlice(HOME, LATER);
        await askWho();
        expect(cardText).toBe('Add to allowlist: email: alice@work.example');

        await submitName();
        const first = buttons;
        const shown = [fields['Address to link']];
        await click(first['No, show next']);
        shown.push(fields['Address to link']);
        await click(first['Yes, this person']);
        shown.push(fields['Address to link']);

        expect(replies).toHaveLength(1);
        expect(shown).toEqual(Array.from({ length: 3 }, () => 'email: alice@work.example'));
    });

    test('that is finished but still has its buttons does not claim that a person removed since is allowed', async () => {
        await putAlice(HOME, LATER);
        await askWho();
        await submitName();
        const left = buttons['Yes, this person'];
        await click(left);
        expect(title).toBe('Added to Allowlist ✓');
        await allowlist.removePerson(ALICE_ID);

        await click(left);

        expect(allowlist.isAllowed('email', HOME.value)).toBe(false);
        expect(title).toBe('This click changed nothing');
        expect(fields).toEqual({});
        expect(buttons).toEqual({});
    });

    test('whose first card Discord did not take can be reopened with the control that is still there', async () => {
        await putAlice(HOME, LATER);
        await askWho();
        await submitName(async () => {
            throw new Error('unknown message');
        });

        await submitName();

        expect(title).toBe('Is this the same person?');
        await click(buttons['Yes, this person']);
        expect(allowlist.isAllowed('email', HOME.value, WORK.value)).toBe(true);
    });
});
