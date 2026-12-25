import { describe, test, expect, beforeEach, afterEach, mock, jest, type Mock } from 'bun:test';
import { MessageFlags, type ActionRowBuilder, type ButtonBuilder, type ButtonInteraction, type ChatInputCommandInteraction, type EmbedBuilder } from 'discord.js';
import { z } from 'zod';
import {
    buildContactCommand,
    buildContactApprovalEmbed,
    buildDeleteConfirmationEmbed,
    ContactCommandHandler,
    ContactApprovalHandler
} from '../../../../src/integrations/discord/contact-commands';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { ContactNotFoundError, ContactLastIdentifierError, withReaderText } from '@/errors';
import { ContactBackend, contactFingerprint, createPersonId, type Contact, type ContactChangeRequest, PersonAllowlist, type PersonId } from '@/storage';

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

const ADMIN_USER_ID = '423276934781468692';

const SAMPLE_CONTACT: Contact = {
    personId:    createPersonId('alice-wonderland'),
    displayName: 'Alice Wonderland',
    identifiers: [
        { platform: 'name',  value: 'Alice Wonderland' },
        { platform: 'email', value: 'alice@example.com' },
    ],
    notes:     'Test contact',
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
};

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function createMockBackend(): {
    getContact:        Mock<(...args: unknown[]) => Promise<Contact | undefined>>
    readContact:       Mock<(...args: unknown[]) => Contact | undefined>
    putContact:        Mock<(...args: unknown[]) => Promise<void>>
    createWithFreeId:  Mock<(...args: unknown[]) => PersonId>
    deleteContact:     Mock<(...args: unknown[]) => Promise<void>>
    addIdentifier:     Mock<(...args: unknown[]) => Promise<void>>
    removeIdentifier:  Mock<(...args: unknown[]) => Promise<void>>
    updateContact:     Mock<(...args: unknown[]) => Promise<void>>
    listContacts:      Mock<(...args: unknown[]) => Promise<Contact[]>>
    fuzzyLookup:       Mock<(...args: unknown[]) => Promise<Contact[]>>
    resolveIdentifier: Mock<(...args: unknown[]) => Promise<Contact[]>>
} {
    return {
        getContact:        mock(async (): Promise<Contact | undefined> => undefined),
        // The contact that a requested change is for.
        readContact:       mock((): Contact | undefined => SAMPLE_CONTACT),
        putContact:        mock(async (): Promise<void> => {}),
        // The real method stores under the first free id; the double answers with the id it was asked for.
        createWithFreeId:  mock((baseId: unknown): PersonId => createPersonId(String(baseId))),
        deleteContact:     mock(async (): Promise<void> => {}),
        addIdentifier:     mock(async (): Promise<void> => {}),
        removeIdentifier:  mock(async (): Promise<void> => {}),
        updateContact:     mock(async (): Promise<void> => {}),
        listContacts:      mock(async (): Promise<Contact[]> => []),
        fuzzyLookup:       mock(async (): Promise<Contact[]> => []),
        resolveIdentifier: mock(async (): Promise<Contact[]> => []),
    };
}

/** The base id and the fields of the first `createWithFreeId` call. */
function createdContact(backend: ReturnType<typeof createMockBackend>): { baseId: string, fields: Omit<Contact, 'personId'> } {
    const [baseId, fields] = backend.createWithFreeId.mock.calls[0] as [string, Omit<Contact, 'personId'>];
    return { baseId, fields };
}

interface MockInteraction {
    asChatInput: ChatInputCommandInteraction
    reply:       Mock<(...args: unknown[]) => Promise<void>>
    editReply:   Mock<(...args: unknown[]) => Promise<void>>
    deferReply:  Mock<(...args: unknown[]) => Promise<void>>
}

function createMockInteraction(
    userId:     string,
    subcommand: string,
    options:    Record<string, string | null> = {}
): MockInteraction {
    const replyMock: Mock<(...args: unknown[]) => Promise<void>>     = mock(async () => {});
    const editReplyMock: Mock<(...args: unknown[]) => Promise<void>> = mock(async () => {});
    const deferReplyMock: Mock<(...args: unknown[]) => Promise<void>> = mock(async () => {});

    const interaction = {
        user:    { id: userId },
        options: {
            getSubcommand: mock(() => subcommand),
            getString:     mock((name: string) => options[name] ?? null),
        },
        reply:      replyMock,
        editReply:  editReplyMock,
        deferReply: deferReplyMock,
    } as unknown as ChatInputCommandInteraction;

    return {
        asChatInput: interaction,
        reply:       replyMock,
        editReply:   editReplyMock,
        deferReply:  deferReplyMock,
    };
}

function makeButtonInteraction(customId: string): {
    interaction: ButtonInteraction
    deferUpdate: Mock<(...args: unknown[]) => Promise<void>>
    editReply:   Mock<(...args: unknown[]) => Promise<void>>
    followUp:    Mock<(...args: unknown[]) => Promise<void>>
} {
    const deferUpdate: Mock<(...args: unknown[]) => Promise<void>> = mock(async () => {});
    const editReply: Mock<(...args: unknown[]) => Promise<void>>   = mock(async () => {});
    const followUp: Mock<(...args: unknown[]) => Promise<void>>    = mock(async () => {});
    const interaction = {
        customId,
        deferUpdate,
        editReply,
        followUp,
    } as unknown as ButtonInteraction;
    return { interaction, deferUpdate, editReply, followUp };
}

const CLICK_FAILED_REPLY = { content: 'An error occurred processing your request. Please try again.', flags: MessageFlags.Ephemeral };
const CARD_NOT_UPDATED_REPLY = { content: 'Your click was processed, but the card could not be updated.', flags: MessageFlags.Ephemeral };

/** A click on a card without a pending request leaves what the card says, and takes only its buttons. */
function expectNotFound(editReply: { mock: { calls: unknown[][] } }, followUp: { mock: { calls: unknown[][] } }): void {
    expect(editReply.mock.calls).toEqual([[{ components: [] }]]);
    expect(followUp.mock.calls).toEqual([[{ content: 'This request has already been processed or expired.', flags: MessageFlags.Ephemeral }]]);
}

/** The JSON of the first embed sent in the first call to an editReply mock. */
function firstEmbedJson(editReply: { mock: { calls: unknown[][] } }): { title?: string, description?: string } {
    const reply = editReply.mock.calls[0]?.[0] as { embeds: EmbedBuilder[] };
    return reply.embeds[0].toJSON();
}

function controlledPromise<T>(): { promise: Promise<T>, start: () => void, started: Promise<void>, resolve: (value: T) => void } {
    const gate = Promise.withResolvers<T>();
    const signal = Promise.withResolvers<void>();
    return {
        promise: gate.promise,
        start:   () => signal.resolve(),
        started: signal.promise,
        resolve: gate.resolve,
    };
}

// ---------------------------------------------------------------------------
// buildContactCommand tests
// ---------------------------------------------------------------------------

describe('buildContactCommand()', () => {
    test('returns a command with name "contact"', () => {
        const cmd  = buildContactCommand();
        const json = cmd.toJSON();
        expect(json.name).toBe('contact');
    });

    test('returns a command with correct description', () => {
        const cmd  = buildContactCommand();
        const json = cmd.toJSON();
        expect(json.description).toBe('Manage the contacts address book');
    });

    test('has add, link, unlink, list, show, edit, and delete subcommands', () => {
        const cmd          = buildContactCommand();
        const json         = cmd.toJSON();
        const subcommands  = json.options ?? [];
        const names        = subcommands.map((s: { name: string }) => s.name);
        expect(names).toContain('add');
        expect(names).toContain('link');
        expect(names).toContain('unlink');
        expect(names).toContain('list');
        expect(names).toContain('show');
        expect(names).toContain('edit');
        expect(names).toContain('delete');
    });

    test('preserves the required and optional fields in each contact command form', () => {
        const options = buildContactCommand().toJSON().options as { name: string, options?: { name: string, required?: boolean }[] }[];
        const command = (name: string) => options.find(option => option.name === name)!;
        const required = (subcommand: string, option: string) => command(subcommand).options!.find(entry => entry.name === option)!.required;

        expect(required('add', 'name')).toBe(true);
        expect(required('add', 'discord')).toBe(false);
        expect(required('link', 'person')).toBe(true);
        expect(required('link', 'platform')).toBe(true);
        expect(required('link', 'id')).toBe(true);
        expect(required('unlink', 'person')).toBe(true);
        expect(required('unlink', 'platform')).toBe(true);
        expect(required('unlink', 'id')).toBe(true);
    });

    test('edit subcommand has required person option and optional name and notes options', () => {
        const cmd        = buildContactCommand();
        const json       = cmd.toJSON();
        const editCmd    = (json.options ?? []).find((o: { name: string }) => o.name === 'edit');
        expect(editCmd).toBeDefined();
        const editOptions: { name: string, required?: boolean, min_length?: number }[] = (editCmd as { options?: { name: string, required?: boolean, min_length?: number }[] }).options ?? [];
        const personOpt = editOptions.find(o => o.name === 'person');
        expect(personOpt).toBeDefined();
        expect(personOpt?.required).toBe(true);
        const nameOpt = editOptions.find(o => o.name === 'name');
        expect(nameOpt).toBeDefined();
        expect(nameOpt?.required).toBeFalsy();
        expect(nameOpt?.min_length).toBe(1);
        const notesOpt = editOptions.find(o => o.name === 'notes');
        expect(notesOpt).toBeDefined();
        expect(notesOpt?.required).toBeFalsy();
        expect(notesOpt?.min_length).toBe(0);
    });

    test('delete subcommand has required person option', () => {
        const cmd       = buildContactCommand();
        const json      = cmd.toJSON();
        const deleteCmd = (json.options ?? []).find((o: { name: string }) => o.name === 'delete');
        expect(deleteCmd).toBeDefined();
        const deleteOptions: { name: string, required?: boolean }[] = (deleteCmd as { options?: { name: string, required?: boolean }[] }).options ?? [];
        const personOpt = deleteOptions.find(o => o.name === 'person');
        expect(personOpt).toBeDefined();
        expect(personOpt?.required).toBe(true);
    });

    test('add subcommand has required name option', () => {
        const cmd    = buildContactCommand();
        const json   = cmd.toJSON();
        const addCmd = (json.options ?? []).find((o: { name: string }) => o.name === 'add');
        expect(addCmd).toBeDefined();
        const addOptions: { name: string, required?: boolean }[] = (addCmd as { options?: { name: string, required?: boolean }[] }).options ?? [];
        const nameOpt = addOptions.find(o => o.name === 'name');
        expect(nameOpt).toBeDefined();
        expect(nameOpt?.required).toBe(true);
    });

    test('add subcommand has optional discord, email, bsky, nickname, notes options', () => {
        const cmd    = buildContactCommand();
        const json   = cmd.toJSON();
        const addCmd = (json.options ?? []).find((o: { name: string }) => o.name === 'add');
        const addOptions: { name: string, required?: boolean }[] = (addCmd as { options?: { name: string, required?: boolean }[] }).options ?? [];
        for(const optName of ['discord', 'email', 'bsky', 'nickname', 'notes']) {
            const opt = addOptions.find(o => o.name === optName);
            expect(opt).toBeDefined();
            expect(opt?.required).toBeFalsy();
        }
    });

    test('link subcommand has required person, platform, id options', () => {
        const cmd     = buildContactCommand();
        const json    = cmd.toJSON();
        const linkCmd = (json.options ?? []).find((o: { name: string }) => o.name === 'link');
        const linkOptions: { name: string, required?: boolean }[] = (linkCmd as { options?: { name: string, required?: boolean }[] }).options ?? [];
        for(const optName of ['person', 'platform', 'id']) {
            const opt = linkOptions.find(o => o.name === optName);
            expect(opt).toBeDefined();
            expect(opt?.required).toBe(true);
        }
    });

    test('show subcommand has required person option', () => {
        const cmd     = buildContactCommand();
        const json    = cmd.toJSON();
        const showCmd = (json.options ?? []).find((o: { name: string }) => o.name === 'show');
        const showOptions: { name: string, required?: boolean }[] = (showCmd as { options?: { name: string, required?: boolean }[] }).options ?? [];
        const personOpt = showOptions.find(o => o.name === 'person');
        expect(personOpt).toBeDefined();
        expect(personOpt?.required).toBe(true);
    });

    test('sets contexts to Guild, BotDM, and PrivateChannel', () => {
        const cmd  = buildContactCommand();
        const json = cmd.toJSON();
        expect(json.contexts).toEqual([0, 1, 2]);
    });

    test('sets integration types to GuildInstall only', () => {
        const cmd  = buildContactCommand();
        const json = cmd.toJSON();
        expect(json.integration_types).toEqual([0]);
    });
});

// ---------------------------------------------------------------------------
// buildContactApprovalEmbed tests
// ---------------------------------------------------------------------------

describe('buildContactApprovalEmbed()', () => {
    test('create request has "Contact Create Request" title', () => {
        const request: ContactChangeRequest = { action: 'create', displayName: 'Bob', addIdentifiers: [] };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        expect(json.title).toBe('Contact Create Request');
    });

    test('update request has "Contact Update Request" title', () => {
        const request: ContactChangeRequest = { action: 'update', personId: createPersonId('bob-smith') };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        expect(json.title).toBe('Contact Update Request');
    });

    test('includes displayName field when present', () => {
        const request: ContactChangeRequest = { action: 'create', displayName: 'Charlie', addIdentifiers: [] };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        const field = json.fields?.find((f: { name: string }) => f.name === 'Display Name');
        expect(field).toBeDefined();
        expect(field?.value).toBe('Charlie');
    });

    test('includes personId field when present', () => {
        const request: ContactChangeRequest = { action: 'update', personId: createPersonId('alice-wonderland') };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        const field = json.fields?.find((f: { name: string }) => f.name === 'Person ID');
        expect(field).toBeDefined();
        expect(field?.value).toBe('alice-wonderland');
        expect(field?.inline).toBe(true);
    });

    test('includes Add Identifiers field when addIdentifiers present', () => {
        const request: ContactChangeRequest = {
            action:         'create',
            displayName:    'Dave',
            addIdentifiers: [{ platform: 'email', value: 'dave@example.com' }],
        };
        const { embed } = buildContactApprovalEmbed(request);
        const json      = embed.toJSON();
        const field     = json.fields?.find((f: { name: string }) => f.name === 'Add Identifiers');
        expect(field).toBeDefined();
        expect(field?.value).toContain('email: dave@example.com');
    });

    test('includes Remove Identifiers field when removeIdentifiers present', () => {
        const request: ContactChangeRequest = {
            action:            'update',
            personId:          createPersonId('dave-smith'),
            removeIdentifiers: [{ platform: 'email', value: 'dave@example.com' }],
        };
        const { embed } = buildContactApprovalEmbed(request);
        const json      = embed.toJSON();
        const field     = json.fields?.find((f: { name: string }) => f.name === 'Remove Identifiers');
        expect(field).toBeDefined();
        expect(field?.value).toContain('email: dave@example.com');
    });

    test('shows both Add Identifiers and Remove Identifiers when both present', () => {
        const request: ContactChangeRequest = {
            action:            'update',
            personId:          createPersonId('dave-smith'),
            addIdentifiers:    [{ platform: 'discord', value: 'dave#5678' }],
            removeIdentifiers: [{ platform: 'email', value: 'dave@old.com' }],
        };
        const { embed } = buildContactApprovalEmbed(request);
        const json      = embed.toJSON();
        const addField    = json.fields?.find((f: { name: string }) => f.name === 'Add Identifiers');
        const removeField = json.fields?.find((f: { name: string }) => f.name === 'Remove Identifiers');
        expect(addField).toBeDefined();
        expect(addField?.value).toContain('discord: dave#5678');
        expect(addField?.inline).toBe(false);
        expect(removeField).toBeDefined();
        expect(removeField?.value).toContain('email: dave@old.com');
        expect(removeField?.inline).toBe(false);
    });

    test('omits Add Identifiers field for an update request when addIdentifiers is a present but empty array', () => {
        const request: ContactChangeRequest = { action: 'update', personId: createPersonId('henry-smith'), addIdentifiers: [] };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        const fieldNames = (json.fields ?? []).map((f: { name: string }) => f.name);
        expect(fieldNames).not.toContain('Add Identifiers');
    });

    test('includes notes field when present', () => {
        const request: ContactChangeRequest = { action: 'create', displayName: 'Eve', addIdentifiers: [], notes: 'Test note' };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        const field = json.fields?.find((f: { name: string }) => f.name === 'Notes');
        expect(field).toBeDefined();
        expect(field?.value).toBe('Test note');
    });

    test.each([
        ['an update that empties the notes', { action: 'update', personId: createPersonId('eve'), notes: '' }, [{ name: 'Clear notes', value: 'The notes of this contact are deleted.', inline: false }]],
        ['an update that leaves the notes alone', { action: 'update', personId: createPersonId('eve') }, []],
        ['a new contact with empty notes', { action: 'create', displayName: 'Eve', addIdentifiers: [], notes: '' }, []],
    ] as [string, ContactChangeRequest, unknown[]][])('says "Clear notes" only when notes are cleared: %s', (_label, request, expected) => {
        const fields = buildContactApprovalEmbed(request).embed.toJSON().fields ?? [];

        expect(fields.filter(field => /notes/i.test(field.name))).toEqual(expected as typeof fields);
    });

    test('shows foreign text literally, and says how much of a long request is missing', () => {
        const long = Array.from({ length: 3 }, (_, index) => ({ platform: 'email' as const, value: `${index}${'x'.repeat(499)}` }));
        const values = (request: ContactChangeRequest) => Object.fromEntries((buildContactApprovalEmbed(request).embed.toJSON().fields ?? []).map(({ name, value }) => [name, value]));

        const created = values({ action: 'create', displayName: '*Eve*', addIdentifiers: long, notes: 'n'.repeat(1025) });
        expect(created['Display Name']).toBe(String.raw`\*Eve\*`);
        expect(created['Add Identifiers']).toBe(`email: 0${'x'.repeat(499)}\n(shortened: 2 more not shown)`);
        expect(created.Notes).toBe(`${'n'.repeat(989)}… (shortened: 36 more characters)`);

        const updated = values({ action: 'update', personId: createPersonId('eve'), addIdentifiers: [{ platform: 'bsky', value: '*eve*' }], removeIdentifiers: long });
        expect(updated['Add Identifiers']).toBe(String.raw`bsky: \*eve\*`);
        expect(updated['Remove Identifiers']).toEndWith('(shortened: 2 more not shown)');
    });

    test('uses compact fields only for the identity metadata', () => {
        const { embed } = buildContactApprovalEmbed({
            action:         'create',
            displayName:    'Eve',
            personId:       createPersonId('eve-example'),
            addIdentifiers: [{ platform: 'email', value: 'eve@example.com' }],
            notes:          'A note',
        });
        const fields = Object.fromEntries((embed.toJSON().fields ?? []).map(field => [field.name, field]));

        expect(fields['Display Name'].inline).toBe(true);
        expect(fields['Person ID'].inline).toBe(true);
        expect(fields['Add Identifiers'].inline).toBe(false);
        expect(fields.Notes.inline).toBe(false);
    });

    test('actionRow has approve and reject buttons', () => {
        const request: ContactChangeRequest = { action: 'create', displayName: 'Frank', addIdentifiers: [] };
        const { actionRow }                    = buildContactApprovalEmbed(request);
        const json                             = actionRow.toJSON();
        // ActionRow has components (buttons)
        expect(json.components).toHaveLength(2);
        const ids = json.components.map(c => (c as unknown as { custom_id?: string }).custom_id ?? '');
        expect(ids.some((id: string) => id.startsWith('contact-approve:'))).toBe(true);
        expect(ids.some((id: string) => id.startsWith('contact-reject:'))).toBe(true);
    });

    test('omits Add Identifiers field when addIdentifiers is empty array', () => {
        const request: ContactChangeRequest = { action: 'create', displayName: 'Henry', addIdentifiers: [] };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        const fieldNames = (json.fields ?? []).map((f: { name: string }) => f.name);
        expect(fieldNames).not.toContain('Add Identifiers');
    });

    test('omits Remove Identifiers field when removeIdentifiers is empty array', () => {
        const request: ContactChangeRequest = { action: 'update', personId: createPersonId('henry-smith'), removeIdentifiers: [] };
        const { embed }                        = buildContactApprovalEmbed(request);
        const json                             = embed.toJSON();
        const fieldNames = (json.fields ?? []).map((f: { name: string }) => f.name);
        expect(fieldNames).not.toContain('Remove Identifiers');
    });

    test('Add Identifiers field uses newline separator for multiple identifiers', () => {
        const request: ContactChangeRequest = {
            action:         'create',
            displayName:    'Ivy',
            addIdentifiers: [
                { platform: 'email', value: 'ivy@example.com' },
                { platform: 'bsky',  value: 'ivy.bsky.social' },
            ],
        };
        const { embed } = buildContactApprovalEmbed(request);
        const json      = embed.toJSON();
        const field     = json.fields?.find((f: { name: string }) => f.name === 'Add Identifiers');
        expect(field?.value).toContain('email: ivy@example.com');
        expect(field?.value).toContain('bsky: ivy.bsky.social');
        expect(field?.value).toContain('\n');
    });

    test('each call generates unique UUIDs in button customIds', () => {
        const request: ContactChangeRequest = { action: 'create', displayName: 'Grace', addIdentifiers: [] };
        const result1 = buildContactApprovalEmbed(request);
        const result2 = buildContactApprovalEmbed(request);
        const getId   = (ar: ReturnType<typeof buildContactApprovalEmbed>['actionRow']) =>
            (ar.toJSON().components[0] as unknown as { custom_id?: string }).custom_id ?? '';
        expect(getId(result1.actionRow)).not.toBe(getId(result2.actionRow));
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler — permission check
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - permission check', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
    });

    test('replies with ephemeral denial for non-admin user', async () => {
        const { asChatInput, reply } = createMockInteraction('999999999999999999', 'list');

        await handler.handle(asChatInput);

        expect(reply).toHaveBeenCalledWith({
            content: 'Only the admin can manage contacts.',
            flags:   MessageFlags.Ephemeral,
        });
        expect(backend.listContacts).not.toHaveBeenCalled();
    });

    test('does not call deferReply for non-admin user', async () => {
        const { asChatInput, deferReply } = createMockInteraction('000000000000000000', 'list');

        await handler.handle(asChatInput);

        expect(deferReply).not.toHaveBeenCalled();
    });

    test('allows admin user to proceed to subcommand', async () => {
        backend.listContacts.mockImplementation(async () => []);
        const { asChatInput, deferReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await handler.handle(asChatInput);

        expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler — add subcommand
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - add subcommand', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
        mockLogger.info.mockClear();
    });

    test('creates contact with display name and name identifier', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', {
            name: 'Alice Wonderland',
        });

        await handler.handle(asChatInput);

        expect(backend.createWithFreeId).toHaveBeenCalledTimes(1);
        expect(backend.putContact).not.toHaveBeenCalled();
        const { baseId, fields: contact } = createdContact(backend);
        expect(baseId).toBe('alice-wonderland');
        expect(contact.displayName).toBe('Alice Wonderland');
        expect(contact.identifiers.some(id => id.platform === 'name' && id.value === 'Alice Wonderland')).toBe(true);
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('alice-wonderland') as unknown as string })
        );
    });

    test('includes discord identifier when discord option provided', async () => {
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'add', {
            name:    'Alice',
            discord: 'alice#1234',
        });

        await handler.handle(asChatInput);

        const contact = createdContact(backend).fields;
        expect(contact.identifiers.some(id => id.platform === 'discord' && id.value === 'alice#1234')).toBe(true);
    });

    test('includes email identifier when email option provided', async () => {
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'add', {
            name:  'Alice',
            email: 'alice@example.com',
        });

        await handler.handle(asChatInput);

        const contact = createdContact(backend).fields;
        expect(contact.identifiers.some(id => id.platform === 'email' && id.value === 'alice@example.com')).toBe(true);
    });

    test('includes bsky identifier when bsky option provided', async () => {
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'add', {
            name: 'Alice',
            bsky: 'alice.bsky.social',
        });

        await handler.handle(asChatInput);

        const contact = createdContact(backend).fields;
        expect(contact.identifiers.some(id => id.platform === 'bsky' && id.value === 'alice.bsky.social')).toBe(true);
    });

    test('includes nickname identifier when nickname option provided', async () => {
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'add', {
            name:     'Alice Wonderland',
            nickname: 'Ali',
        });

        await handler.handle(asChatInput);

        const contact = createdContact(backend).fields;
        expect(contact.identifiers.some(id => id.platform === 'nickname' && id.value === 'Ali')).toBe(true);
    });

    test('includes notes when notes option provided', async () => {
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'add', {
            name:  'Alice',
            notes: 'A test contact',
        });

        await handler.handle(asChatInput);

        const contact = createdContact(backend).fields;
        expect(contact.notes).toBe('A test contact');
    });

    test('replies with error message when createWithFreeId throws', async () => {
        backend.createWithFreeId.mockImplementation(() => {
            throw new Error('database error');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { name: 'Fail Case' });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Failed to create contact') as unknown as string })
        );
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            displayName: 'Fail Case',
            msg:         'Failed to create contact',
        }));
    });

    test('replies with error when display name produces empty personId (all special characters)', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { name: '!!!' });

        await handler.handle(asChatInput);

        expect(backend.createWithFreeId).not.toHaveBeenCalled();
        expect(backend.putContact).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Cannot generate a valid ID') as unknown as string })
        );
    });

    test('reports the id the backend settled on, not the base id it was offered', async () => {
        backend.createWithFreeId.mockImplementation(() => createPersonId('alice-2'));

        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { name: 'Alice' });

        await handler.handle(asChatInput);

        expect(backend.createWithFreeId).toHaveBeenCalledTimes(1);
        expect(createdContact(backend).baseId).toBe('alice');
        expect(editReply).toHaveBeenCalledWith({ content: 'Contact **Alice** created with ID `alice-2`.' });
    });
});

describe('ContactCommandHandler - add subcommand against the real SQLite backend', () => {
    let db: ReturnType<typeof createTestDatabase>;
    let backend: ContactBackend;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ContactBackend(db);
        handler = new ContactCommandHandler(backend, ADMIN_USER_ID);
    });

    afterEach(() => {
        db.close();
    });

    test('appends -2 suffix when base personId is already taken', async () => {
        backend.createWithFreeId('alice', { displayName: 'Alice One', identifiers: [{ platform: 'name', value: 'Alice One' }], createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { name: 'Alice' });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Contact **Alice** created with ID `alice-2`.' });
        const created = await backend.getContact(createPersonId('alice-2'));
        const original = await backend.getContact(createPersonId('alice'));
        expect(created?.displayName).toBe('Alice');
        expect(original?.displayName).toBe('Alice One');
    });

    test('appends -3 suffix when base and -2 personIds are both taken', async () => {
        const fields = { displayName: 'Taken', identifiers: [{ platform: 'name' as const, value: 'Taken' }], createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' };
        backend.createWithFreeId('alice', fields);
        backend.createWithFreeId('alice', fields);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { name: 'Alice' });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Contact **Alice** created with ID `alice-3`.' });
        const created = await backend.getContact(createPersonId('alice-3'));
        expect(created?.displayName).toBe('Alice');
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler — link subcommand
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - link subcommand', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    test('calls addIdentifier with correct arguments', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'link', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'alice@example.com',
        });

        await handler.handle(asChatInput);

        expect(backend.addIdentifier.mock.calls).toEqual([['alice-wonderland', { platform: 'email', value: 'alice@example.com' }]]);
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('email') as unknown as string })
        );
    });

    test('replies with not-found message when ContactNotFoundError thrown', async () => {
        backend.addIdentifier.mockImplementation(async () => {
            throw new ContactNotFoundError('no-such-person');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'link', {
            person:   'no-such-person',
            platform: 'email',
            id:       'x@x.com',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('not found') as unknown as string })
        );
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            personRaw: 'no-such-person',
            msg:       'Failed to link identifier',
        }));
    });

    test('replies with generic error message on other errors', async () => {
        backend.addIdentifier.mockImplementation(async () => {
            throw withReaderText(new Error('own words'), 'Unknown failure');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'link', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'bad@bad.com',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Failed to link') as unknown as string })
        );
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            personRaw: 'alice-wonderland',
            msg:       'Failed to link identifier',
        }));
    });

    test('replies with the exact link confirmation naming the linked value and the person', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'link', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'alice@example.com',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Added email: alice@example.com to contact `alice-wonderland`.' });
    });

    test('unwraps an Error message rather than stringifying the error object in the link failure reply', async () => {
        backend.addIdentifier.mockImplementation(async () => {
            throw withReaderText(new Error('own words'), 'Unknown failure');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'link', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'bad@bad.com',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to link identifier: Unknown failure' });
    });

    test('rejects an invalid contact id before adding an identifier', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'link', {
            person:   'Alice Wonderland',
            platform: 'email',
            id:       'alice@example.com',
        });

        await handler.handle(asChatInput);

        expect(backend.addIdentifier).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('personId must be lowercase') as unknown as string }));
    });

    test('renders a non-Error link failure with its string value', async () => {
        backend.addIdentifier.mockImplementation(async () => {
            throw 'backend unavailable';
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'link', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'alice@example.com',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to link identifier: backend unavailable' });
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler — unlink subcommand
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - unlink subcommand', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    test('calls removeIdentifier with correct arguments', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'unlink', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'alice@example.com',
        });

        await handler.handle(asChatInput);

        expect(backend.removeIdentifier.mock.calls).toEqual([['alice-wonderland', 'email', 'alice@example.com']]);
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('alice@example.com') as unknown as string })
        );
    });

    test('replies with not-found message when ContactNotFoundError thrown', async () => {
        backend.removeIdentifier.mockImplementation(async () => {
            throw new ContactNotFoundError('no-such-person');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'unlink', {
            person:   'no-such-person',
            platform: 'email',
            id:       'x@x.com',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('not found') as unknown as string })
        );
    });

    test('replies with error on ContactLastIdentifierError', async () => {
        backend.removeIdentifier.mockImplementation(async () => {
            throw new ContactLastIdentifierError('alice-wonderland');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'unlink', {
            person:   'alice-wonderland',
            platform: 'name',
            id:       'Alice Wonderland',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Failed to unlink') as unknown as string })
        );
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            personRaw: 'alice-wonderland',
            msg:       'Failed to unlink identifier',
        }));
    });

    test('renders a non-Error unlink failure with its string value', async () => {
        backend.removeIdentifier.mockImplementation(async () => {
            throw 'backend unavailable';
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'unlink', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'alice@example.com',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to unlink identifier: backend unavailable' });
    });

    test('replies with the exact unlink confirmation naming the removed value and the person', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'unlink', {
            person:   'alice-wonderland',
            platform: 'email',
            id:       'alice@example.com',
        });

        await handler.handle(asChatInput);

        expect(editReply.mock.calls).toEqual([[{ content: 'Removed email: alice@example.com from contact `alice-wonderland`.' }]]);
        expect(backend.addIdentifier).not.toHaveBeenCalled();
    });
});

describe('ContactCommandHandler - link and unlink alike', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
    });

    test.each(['link', 'unlink'])('%s refuses an unknown platform before changing anything', async (subcommand) => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, subcommand, { person: 'alice-wonderland', platform: 'fax', id: '555' });

        await handler.handle(asChatInput);

        expect(backend.addIdentifier).not.toHaveBeenCalled();
        expect(backend.removeIdentifier).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledTimes(1);
        expect(editReply).toHaveBeenCalledWith({ content: expect.stringContaining(`Failed to ${subcommand} identifier: `) as unknown as string });
    });

    test.each(['link', 'unlink'])('a lost reply to a %s that worked is not reported as a failed change', async (subcommand) => {
        const lost = new Error('Discord unavailable');
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, subcommand, { person: 'alice-wonderland', platform: 'email', id: 'alice@example.com' });
        editReply.mockRejectedValue(lost);

        await expect(handler.handle(asChatInput)).rejects.toBe(lost);

        expect(editReply).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler — list subcommand
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - list subcommand', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
    });

    test('replies with empty message when no contacts', async () => {
        backend.listContacts.mockImplementation(async () => []);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: 'No contacts in the address book.' })
        );
    });

    test('replies with formatted contact list', async () => {
        backend.listContacts.mockImplementation(async () => [
            SAMPLE_CONTACT,
            { ...SAMPLE_CONTACT, personId: createPersonId('bob-smith'), displayName: 'Bob Smith', identifiers: [{ platform: 'discord', value: 'bob' }] },
        ]);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({
            content: '**Alice Wonderland** (`alice-wonderland`) — name, email\n**Bob Smith** (`bob-smith`) — discord',
        });

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Alice Wonderland') as unknown as string })
        );
    });

    test.each([null, new Error('follow-up lost')])('keeps the first page of a long private list when followUp rejects with %p', async (followUpError) => {
        const contacts = [967, 968, 8].map((length, index) => ({
            ...SAMPLE_CONTACT,
            personId:    createPersonId(`contact-${index}`),
            displayName: String(index).repeat(length),
        }));
        backend.listContacts.mockResolvedValue(contacts);
        const { asChatInput, editReply, deferReply } = createMockInteraction(ADMIN_USER_ID, 'list');
        const followUp = mock(async (_part: { content: string, flags: MessageFlags }) => {});
        if(followUpError) {
            followUp.mockRejectedValueOnce(followUpError);
        }
        Object.assign(asChatInput, { followUp });

        const handling = handler.handle(asChatInput);
        await expect(handling.then(() => null).catch((error: unknown) => error)).resolves.toBe(followUpError);

        const [first, second, third] = contacts.map(({ displayName, personId }) => `**${displayName}** (\`${personId}\`) — name, email`);
        const firstPage = `${first}\n${second}`;
        expect(firstPage).toHaveLength(2000);
        expect(deferReply.mock.calls).toEqual([[{ flags: MessageFlags.Ephemeral }]]);
        expect(editReply.mock.calls).toEqual([[{ content: firstPage }]]);
        expect(followUp.mock.calls).toEqual([[{ content: third, flags: MessageFlags.Ephemeral }]]);
    });

    test('replies with error message when listContacts throws', async () => {
        backend.listContacts.mockImplementation(async () => {
            throw new Error('database error');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: 'Failed to list contacts.' })
        );
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            msg: 'Failed to list contacts',
        }));
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler — show subcommand
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - show subcommand', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
    });

    test('shows contact by exact personId', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(backend.getContact).toHaveBeenCalled();
        expect(firstEmbedJson(editReply).title).toBe('Alice Wonderland');
    });

    test('falls back to fuzzy lookup when getContact returns undefined', async () => {
        backend.getContact.mockImplementation(async () => undefined);
        backend.fuzzyLookup.mockImplementation(async () => [SAMPLE_CONTACT]);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice',
        });

        await handler.handle(asChatInput);

        expect(backend.fuzzyLookup).toHaveBeenCalledWith('alice');
        expect(firstEmbedJson(editReply).title).toBe('Alice Wonderland');
    });

    test('replies with not-found message when no contacts match', async () => {
        backend.getContact.mockImplementation(async () => undefined);
        backend.fuzzyLookup.mockImplementation(async () => []);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'unknown-person',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('No contact found') as unknown as string })
        );
    });

    test('uses fuzzy lookup directly for non-kebab-case query', async () => {
        backend.fuzzyLookup.mockImplementation(async () => [SAMPLE_CONTACT]);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'Alice Wonderland',
        });

        await handler.handle(asChatInput);

        expect(backend.fuzzyLookup).toHaveBeenCalled();
        expect(firstEmbedJson(editReply).title).toBe('Alice Wonderland');
    });

    test('embed includes Person ID, Identifiers, and Updated fields for contact with identifiers', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        const callArgs  = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        const embedJson = callArgs.embeds[0].toJSON();
        const fieldNames = (embedJson.fields ?? []).map((f: { name: string }) => f.name);
        expect(fieldNames).toContain('Person ID');
        expect(fieldNames).toContain('Identifiers');
        expect(fieldNames).toContain('Updated');
        const fields = Object.fromEntries((embedJson.fields ?? []).map(field => [field.name, field]));
        expect(fields['Person ID'].inline).toBe(true);
        expect(fields.Identifiers.inline).toBe(false);
        expect(fields.Notes.inline).toBe(false);
        expect(fields.Updated.inline).toBe(true);
    });

    test('embed omits Notes field for contact without notes', async () => {
        const contactWithoutNotes: Contact = {
            personId:    createPersonId('alice-wonderland'),
            displayName: 'Alice Wonderland',
            identifiers: [{ platform: 'name', value: 'Alice Wonderland' }],
            createdAt:   '2025-01-01T00:00:00.000Z',
            updatedAt:   '2025-01-01T00:00:00.000Z',
        };
        backend.getContact.mockImplementation(async () => contactWithoutNotes);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        const callArgs  = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        const embedJson = callArgs.embeds[0].toJSON();
        const fieldNames = (embedJson.fields ?? []).map((f: { name: string }) => f.name);
        expect(fieldNames).not.toContain('Notes');
    });

    test('embed omits Identifiers field for a contact without identifiers', async () => {
        const contactWithoutIdentifiers: Contact = {
            ...SAMPLE_CONTACT,
            identifiers: [],
        };
        backend.getContact.mockResolvedValue(contactWithoutIdentifiers);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        const callArgs = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        const fieldNames = (callArgs.embeds[0].toJSON().fields ?? []).map(field => field.name);
        expect(fieldNames).not.toContain('Identifiers');
    });

    test('embed includes Notes field for contact with notes', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        const callArgs  = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        const embedJson = callArgs.embeds[0].toJSON();
        const fieldNames = (embedJson.fields ?? []).map((f: { name: string }) => f.name);
        expect(fieldNames).toContain('Notes');
    });

    test('replies with error message when backend throws', async () => {
        backend.getContact.mockImplementation(async () => {
            throw withReaderText(new Error('own words'), 'Backend error');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Failed to show contact') as unknown as string })
        );
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            personRaw: 'alice-wonderland',
            msg:       'Failed to show contact',
        }));
    });

    test('uses fuzzy lookup for malformed IDs, including a trailing separator and mixed case', async () => {
        backend.fuzzyLookup.mockResolvedValue([SAMPLE_CONTACT]);

        const trailingSeparator = createMockInteraction(ADMIN_USER_ID, 'show', { person: 'alice-' });
        const mixedCase = createMockInteraction(ADMIN_USER_ID, 'show', { person: 'Alice' });

        await handler.handle(trailingSeparator.asChatInput);
        await handler.handle(mixedCase.asChatInput);

        expect(backend.getContact).not.toHaveBeenCalled();
        expect(backend.fuzzyLookup).toHaveBeenCalledWith('alice-');
        expect(backend.fuzzyLookup).toHaveBeenCalledWith('Alice');
    });

    test('falls back to fuzzy lookup when exact lookup rejects an ID validation error', async () => {
        backend.getContact.mockImplementation(async () => {
            throw z.string().parse(1);
        });
        backend.fuzzyLookup.mockResolvedValue([SAMPLE_CONTACT]);
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'show', { person: 'a' });

        await handler.handle(asChatInput);

        expect(backend.fuzzyLookup).toHaveBeenCalledWith('a');
    });

    test('unwraps an Error message rather than its name or the stringified error in the show failure reply', async () => {
        backend.getContact.mockImplementation(async () => {
            throw withReaderText(new Error('own words'), 'Backend error');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to show contact: Backend error' });
    });

    test('stringifies a non-Error rejection rather than naming the queried person in the show failure reply', async () => {
        backend.getContact.mockImplementation(async () => {
            throw 'dead'; // a non-Error rejection is exactly what this branch stringifies
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to show contact: dead' });
    });
});

// ---------------------------------------------------------------------------
// ContactApprovalHandler
// ---------------------------------------------------------------------------

describe('ContactApprovalHandler - handleButton()', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactApprovalHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactApprovalHandler(backend as unknown as ContactBackend);
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
    });

    test.each([
        { desc: 'unknown prefix', customId: 'other-prefix:abc123' },
        { desc: 'customId has no colon', customId: 'contact-approve' },
        { desc: 'uuid is empty', customId: 'contact-approve:' }
    ])('returns early when $desc', async ({ customId }) => {
        const { interaction, deferUpdate } = makeButtonInteraction(customId);

        await handler.handleButton(interaction);

        expect(deferUpdate).not.toHaveBeenCalled();
    });

    test('approve — calls createWithFreeId and shows Approved embed', async () => {
        const uuid    = 'test-uuid-approve';
        const request: ContactChangeRequest = {
            action:         'create',
            personId:       createPersonId('bob-smith'),
            displayName:    'Bob Smith',
            addIdentifiers: [{ platform: 'email', value: 'bob@example.com' }],
        };
        handler.storePendingRequest(uuid, request);

        const { interaction, deferUpdate, editReply } = makeButtonInteraction(`contact-approve:${uuid}`);

        await handler.handleButton(interaction);

        expect(deferUpdate).toHaveBeenCalledTimes(1);
        expect(backend.createWithFreeId).toHaveBeenCalledTimes(1);
        expect(backend.putContact).not.toHaveBeenCalled();
        const { baseId, fields: contact } = createdContact(backend);
        expect(baseId).toBe('bob-smith');
        expect(contact.displayName).toBe('Bob Smith');
        expect(contact.identifiers).toEqual([{ platform: 'email', value: 'bob@example.com' }]);
        expect(contact.createdAt).toBe(contact.updatedAt);
        expect(firstEmbedJson(editReply).title).toBe('Approved ✓');
        expect(mockLogger.info).toHaveBeenCalledWith({
            personId:    createPersonId('bob-smith'),
            displayName: 'Bob Smith',
            msg:         'Contact created via admin approval',
        });
    });

    test('approve — titles the embed Approved rather than Denied', async () => {
        const uuid = 'test-uuid-approve-title';
        handler.storePendingRequest(uuid, { action: 'create', personId: createPersonId('bob-smith'), displayName: 'Bob Smith', addIdentifiers: [] });

        const { interaction, editReply } = makeButtonInteraction(`contact-approve:${uuid}`);

        await handler.handleButton(interaction);

        const callArgs = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        expect(callArgs.embeds[0].toJSON().title).toBe('Approved \u2713');
    });

    test('approve — answers privately when uuid not in pending requests', async () => {
        const { interaction, editReply, followUp } = makeButtonInteraction('contact-approve:nonexistent-uuid');

        await handler.handleButton(interaction);

        expect(backend.createWithFreeId).not.toHaveBeenCalled();
        expect(backend.putContact).not.toHaveBeenCalled();
        expectNotFound(editReply, followUp);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            uuid: 'nonexistent-uuid',
            msg:  'Contact approval: no pending request found for uuid',
        });
    });

    test('approve — an update is handed to the backend as one change', async () => {
        const uuid    = 'test-uuid-update';
        const request: ContactChangeRequest = {
            action:         'update',
            personId:       createPersonId('alice-wonderland'),
            addIdentifiers: [
                { platform: 'email', value: 'alice@new.com' },
                { platform: 'bsky',  value: 'alice.bsky.social' },
            ],
            removeIdentifiers: [{ platform: 'email', value: 'alice@old.com' }],
            notes:             'Updated notes',
        };
        handler.storePendingRequest(uuid, request);

        const { interaction, editReply } = makeButtonInteraction(`contact-approve:${uuid}`);

        await handler.handleButton(interaction);

        expect(backend.readContact.mock.calls).toEqual([['alice-wonderland']]);
        expect(backend.updateContact.mock.calls).toEqual([['alice-wonderland', expect.objectContaining(request), SAMPLE_CONTACT.createdAt]]);
        expect(backend.createWithFreeId).not.toHaveBeenCalled();
        expect(firstEmbedJson(editReply).title).toBe('Approved ✓');
        expect(mockLogger.info).toHaveBeenCalledWith({ personId: 'alice-wonderland', msg: 'Contact updated via admin approval' });
    });

    test('approve — a refused update stays pending and its card keeps its buttons', async () => {
        const uuid = 'test-uuid-refused';
        handler.storePendingRequest(uuid, { action: 'update', personId: createPersonId('alice-wonderland'), notes: 'x' });
        const failure = new ContactLastIdentifierError('alice-wonderland');
        backend.updateContact.mockRejectedValueOnce(failure);
        const refused = makeButtonInteraction(`contact-approve:${uuid}`);

        await handler.handleButton(refused.interaction);

        expect(refused.editReply).not.toHaveBeenCalled();
        expect(refused.followUp.mock.calls).toEqual([[CLICK_FAILED_REPLY]]);
        expect(mockLogger.info).not.toHaveBeenCalled();
        expect(mockLogger.error.mock.calls).toEqual([[{ err: failure, uuid, prefix: 'contact-approve', msg: 'Contact approval button handler failed' }]]);

        const retried = makeButtonInteraction(`contact-approve:${uuid}`);
        await handler.handleButton(retried.interaction);

        expect(firstEmbedJson(retried.editReply).title).toBe('Approved ✓');
    });

    // The integration test allowlist-to-send shows on the real store when a contact counts as gone.
    test.each([false, true])('a change of a contact that is gone is answered privately, also when the card cannot be edited: %p', async (editFails) => {
        const uuid = 'test-uuid-gone';
        handler.storePendingRequest(uuid, { action: 'update', personId: createPersonId('alice-wonderland'), notes: 'x' });
        const gone = new ContactNotFoundError('alice-wonderland');
        backend.updateContact.mockRejectedValueOnce(gone);
        const { interaction, editReply, followUp } = makeButtonInteraction(`contact-approve:${uuid}`);
        if(editFails) {
            editReply.mockRejectedValue(new Error('Discord unavailable'));
        }

        await handler.handleButton(interaction);

        expect(editReply.mock.calls).toEqual([[{ components: [] }]]);
        expect(followUp.mock.calls).toEqual([[{
            content: 'Nothing was changed: the contact that this card was made for has changed or no longer exists. If you still want this, a new request is needed.',
            flags:   MessageFlags.Ephemeral,
        }]]);
        expect(mockLogger.error).not.toHaveBeenCalled();
        expect(mockLogger.warn.mock.calls[0]).toEqual([{ err: gone, uuid, prefix: 'contact-approve', msg: 'Contact approval refused: the contact of the card is gone or has changed' }]);
    });

    test('a card that cannot be updated after the approval does not ask for a repeat', async () => {
        const uuid = 'test-uuid-card-lost';
        handler.storePendingRequest(uuid, { action: 'create', displayName: 'Alice', addIdentifiers: [] });
        const lost = new Error('Discord unavailable');
        const { interaction, editReply, followUp } = makeButtonInteraction(`contact-approve:${uuid}`);
        editReply.mockRejectedValue(lost);

        await handler.handleButton(interaction);

        expect(editReply).toHaveBeenCalledTimes(1);
        expect(followUp.mock.calls).toEqual([[CARD_NOT_UPDATED_REPLY]]);
        expect(mockLogger.error).not.toHaveBeenCalled();
        expect(mockLogger.warn.mock.calls).toEqual([[{ err: lost, uuid, prefix: 'contact-approve', msg: 'Failed to show a contact decision on its card' }]]);
    });

    test('approve — removes pending request after approval', async () => {
        const uuid    = 'test-uuid-remove';
        const request: ContactChangeRequest = {
            action:         'create',
            displayName:    'Charlie',
            addIdentifiers: [{ platform: 'name', value: 'Charlie' }],
        };
        handler.storePendingRequest(uuid, request);

        const { interaction } = makeButtonInteraction(`contact-approve:${uuid}`);
        await handler.handleButton(interaction);

        // The second press leaves "Approved" on the card (pending removed)
        const { interaction: interaction2, editReply: editReply2, followUp: followUp2 } = makeButtonInteraction(`contact-approve:${uuid}`);
        await handler.handleButton(interaction2);

        expect(backend.createWithFreeId).toHaveBeenCalledTimes(1); // Only once
        expectNotFound(editReply2, followUp2);
    });

    test('reject — shows Rejected embed and removes pending request', async () => {
        const uuid    = 'test-uuid-reject';
        const request: ContactChangeRequest = {
            action:         'create',
            displayName:    'Dave',
            addIdentifiers: [{ platform: 'name', value: 'Dave' }],
        };
        handler.storePendingRequest(uuid, request);

        const { interaction, deferUpdate, editReply } = makeButtonInteraction(`contact-reject:${uuid}`);

        await handler.handleButton(interaction);

        expect(deferUpdate).toHaveBeenCalledTimes(1);
        expect(backend.createWithFreeId).not.toHaveBeenCalled();
        expect(backend.putContact).not.toHaveBeenCalled();
        expect(firstEmbedJson(editReply).title).toBe('Rejected');
        expect(mockLogger.info).toHaveBeenCalledWith({
            action:   'create',
            personId: undefined,
            msg:      'Contact change request rejected by admin',
        });

        const { interaction: secondPress } = makeButtonInteraction(`contact-reject:${uuid}`);
        await handler.handleButton(secondPress);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            uuid,
            msg: 'Contact rejection: no pending request found for uuid',
        });
    });

    test('reject — answers privately when uuid not in pending requests', async () => {
        const { interaction, editReply, followUp } = makeButtonInteraction('contact-reject:nonexistent-uuid');

        await handler.handleButton(interaction);

        expectNotFound(editReply, followUp);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            uuid: 'nonexistent-uuid',
            msg:  'Contact rejection: no pending request found for uuid',
        });
    });

    test('answers privately and leaves the card alone when approve throws', async () => {
        const uuid    = 'test-uuid-error';
        const request: ContactChangeRequest = {
            action:         'create',
            displayName:    'Error Case',
            addIdentifiers: [{ platform: 'name', value: 'Error Case' }],
        };
        handler.storePendingRequest(uuid, request);
        backend.createWithFreeId.mockImplementation(() => {
            throw new Error('database failure');
        });

        const { interaction, editReply, followUp } = makeButtonInteraction(`contact-approve:${uuid}`);

        await handler.handleButton(interaction);

        expect(editReply).not.toHaveBeenCalled();
        expect(followUp.mock.calls).toEqual([[CLICK_FAILED_REPLY]]);
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            uuid,
            prefix: 'contact-approve',
            msg:    'Contact approval button handler failed',
        }));
    });

    test('only logs when the private failure reply cannot be sent', async () => {
        const uuid = 'test-uuid-error-reply';
        handler.storePendingRequest(uuid, { action: 'create', displayName: 'Error Case', addIdentifiers: [] });
        backend.createWithFreeId.mockImplementation(() => {
            throw new Error('database failure');
        });
        const { interaction, followUp } = makeButtonInteraction(`contact-approve:${uuid}`);
        const lost = new Error('Discord unavailable');
        followUp.mockRejectedValue(lost);

        await handler.handleButton(interaction);

        expect(mockLogger.warn.mock.calls).toEqual([[{ err: lost, msg: 'Failed to send a private reply to an approval click' }]]);
    });

    test('approve create — appends -2 suffix when personId from request is already taken', async () => {
        const uuid    = 'test-uuid-suffix';
        const request: ContactChangeRequest = {
            action:         'create',
            personId:       createPersonId('bob-smith'),
            displayName:    'Bob Smith',
            addIdentifiers: [{ platform: 'name', value: 'Bob Smith' }],
        };
        handler.storePendingRequest(uuid, request);
        backend.createWithFreeId.mockImplementation(() => createPersonId('bob-smith-2'));

        const { interaction } = makeButtonInteraction(`contact-approve:${uuid}`);

        await handler.handleButton(interaction);

        expect(backend.createWithFreeId).toHaveBeenCalledTimes(1);
        expect(createdContact(backend).baseId).toBe('bob-smith');
        expect(mockLogger.info).toHaveBeenCalledWith({ personId: 'bob-smith-2', displayName: 'Bob Smith', msg: 'Contact created via admin approval' });
    });

    test('approve create — derives the base id from the display name when the request carries none', async () => {
        const uuid = 'test-uuid-derived-id';
        handler.storePendingRequest(uuid, { action: 'create', displayName: 'Carol Jones', addIdentifiers: [{ platform: 'name', value: 'Carol Jones' }] });

        await handler.handleButton(makeButtonInteraction(`contact-approve:${uuid}`).interaction);

        expect(createdContact(backend).baseId).toBe('carol-jones');
    });
});

describe('ContactApprovalHandler - approve create against the real SQLite backend', () => {
    let db: ReturnType<typeof createTestDatabase>;
    let backend: ContactBackend;
    let handler: ContactApprovalHandler;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ContactBackend(db);
        handler = new ContactApprovalHandler(backend);
        mockLogger.info.mockClear();
    });

    afterEach(() => {
        db.close();
    });

    test('appends -2 suffix when the personId from the request is already taken', async () => {
        const fields = { displayName: 'Taken', identifiers: [{ platform: 'name' as const, value: 'Taken' }], createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' };
        backend.createWithFreeId('bob-smith', fields);
        const uuid = 'test-uuid-suffix-real';
        handler.storePendingRequest(uuid, { action: 'create', personId: createPersonId('bob-smith'), displayName: 'Bob Smith', addIdentifiers: [{ platform: 'name', value: 'Bob Smith' }] });

        await handler.handleButton(makeButtonInteraction(`contact-approve:${uuid}`).interaction);

        const created = await backend.getContact(createPersonId('bob-smith-2'));
        const original = await backend.getContact(createPersonId('bob-smith'));
        expect(created?.displayName).toBe('Bob Smith');
        expect(original?.displayName).toBe('Taken');
        expect(mockLogger.info).toHaveBeenCalledWith({ personId: 'bob-smith-2', displayName: 'Bob Smith', msg: 'Contact created via admin approval' });
    });
});

// ---------------------------------------------------------------------------
// buildDeleteConfirmationEmbed tests
// ---------------------------------------------------------------------------

describe('buildDeleteConfirmationEmbed()', () => {
    test('embed contains contact display name as title', () => {
        const { embed } = buildDeleteConfirmationEmbed(SAMPLE_CONTACT, 'test-uuid');
        const json      = embed.toJSON();
        expect(json.title).toBe('Alice Wonderland');
    });

    test('embed contains "Are you sure" description', () => {
        const { embed } = buildDeleteConfirmationEmbed(SAMPLE_CONTACT, 'test-uuid');
        const json      = embed.toJSON();
        expect(json.description).toContain('Are you sure');
    });

    test('embed contains Person ID field', () => {
        const { embed } = buildDeleteConfirmationEmbed(SAMPLE_CONTACT, 'test-uuid');
        const json      = embed.toJSON();
        const field     = json.fields?.find((f: { name: string }) => f.name === 'Person ID');
        expect(field).toBeDefined();
        expect(field?.value).toBe('alice-wonderland');
    });

    test('embed contains Identifiers field', () => {
        const { embed } = buildDeleteConfirmationEmbed(SAMPLE_CONTACT, 'test-uuid');
        const json      = embed.toJSON();
        const field     = json.fields?.find((f: { name: string }) => f.name === 'Identifiers');
        expect(field?.value).toBe('name: Alice Wonderland\nemail: alice@example.com');
    });

    test('embed contains Updated field', () => {
        const { embed } = buildDeleteConfirmationEmbed(SAMPLE_CONTACT, 'test-uuid');
        const json      = embed.toJSON();
        const field     = json.fields?.find((f: { name: string }) => f.name === 'Updated');
        expect(field?.value).toBe('2025-01-01T00:00:00.000Z');
    });

    test('actionRow has confirm and cancel buttons with correct customId prefixes', () => {
        const uuid          = 'my-test-uuid';
        const { actionRow } = buildDeleteConfirmationEmbed(SAMPLE_CONTACT, uuid);
        const json          = actionRow.toJSON();
        expect(json.components).toHaveLength(2);
        const components = json.components as unknown as { custom_id?: string }[];
        expect(components.some(c => c.custom_id === `contact-delete-confirm:${uuid}`)).toBe(true);
        expect(components.some(c => c.custom_id === `contact-delete-cancel:${uuid}`)).toBe(true);
    });

    test('confirm button has Success style, cancel has Secondary style', () => {
        const { actionRow } = buildDeleteConfirmationEmbed(SAMPLE_CONTACT, 'test-uuid');
        const json          = actionRow.toJSON();
        const components    = json.components as unknown as { style: number, custom_id?: string }[];
        const confirmBtn    = components.find(c => c.custom_id?.startsWith('contact-delete-confirm:'));
        const cancelBtn     = components.find(c => c.custom_id?.startsWith('contact-delete-cancel:'));
        // ButtonStyle.Success = 3, ButtonStyle.Secondary = 2
        expect(confirmBtn?.style).toBe(3);
        expect(cancelBtn?.style).toBe(2);
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler — delete subcommand
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - delete subcommand', () => {
    let backend:         ReturnType<typeof createMockBackend>;
    let approvalHandler: ContactApprovalHandler;
    let handler:         ContactCommandHandler;

    beforeEach(() => {
        backend         = createMockBackend();
        approvalHandler = new ContactApprovalHandler(backend as unknown as ContactBackend);
        handler         = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID, approvalHandler);
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
    });

    test('shows confirmation embed when contact found by exact personId', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'delete', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(backend.getContact).toHaveBeenCalled();
        expect(firstEmbedJson(editReply)).toMatchObject({ title: 'Alice Wonderland', description: 'Are you sure you want to delete this contact?' });
        const reply = editReply.mock.calls[0]?.[0] as { components: unknown[] };
        expect(reply.components).toHaveLength(1);
    });

    test('shows confirmation embed when contact found by fuzzy lookup', async () => {
        backend.getContact.mockImplementation(async () => undefined);
        backend.fuzzyLookup.mockImplementation(async () => [SAMPLE_CONTACT]);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'delete', {
            person: 'alice',
        });

        await handler.handle(asChatInput);

        expect(backend.fuzzyLookup).toHaveBeenCalledWith('alice');
        expect(firstEmbedJson(editReply)).toMatchObject({ title: 'Alice Wonderland', description: 'Are you sure you want to delete this contact?' });
        const reply = editReply.mock.calls[0]?.[0] as { components: unknown[] };
        expect(reply.components).toHaveLength(1);
    });

    test('replies not found when no contact matches', async () => {
        backend.getContact.mockImplementation(async () => undefined);
        backend.fuzzyLookup.mockImplementation(async () => []);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'delete', {
            person: 'unknown-person',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('No contact found') as unknown as string })
        );
    });

    test('replies not available when no approvalHandler', async () => {
        const handlerWithoutApproval = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'delete', {
            person: 'alice-wonderland',
        });

        await handlerWithoutApproval.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('not available') as unknown as string })
        );
    });

    test('stores pending deletion in approval handler', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const storeSpy = mock(() => {});
        approvalHandler.storePendingDeletion = storeSpy;

        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'delete', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(storeSpy).toHaveBeenCalledWith(
            expect.any(String) as unknown,
            SAMPLE_CONTACT
        );
    });

    test('replies with error on backend failure', async () => {
        backend.getContact.mockImplementation(async () => {
            throw withReaderText(new Error('own words'), 'Backend error');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'delete', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Failed') as unknown as string })
        );
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            personRaw: 'alice-wonderland',
            msg:       'Failed to delete contact',
        }));
    });
});

// ---------------------------------------------------------------------------
// ContactApprovalHandler — delete confirmation
// ---------------------------------------------------------------------------

describe('ContactApprovalHandler - delete confirmation', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactApprovalHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactApprovalHandler(backend as unknown as ContactBackend);
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
    });

    test('confirm button calls deleteContact and shows Deleted embed', async () => {
        const uuid = 'delete-confirm-uuid';
        handler.storePendingDeletion(uuid, SAMPLE_CONTACT);

        const { interaction, deferUpdate, editReply } = makeButtonInteraction(`contact-delete-confirm:${uuid}`);

        await handler.handleButton(interaction);

        expect(deferUpdate).toHaveBeenCalledTimes(1);
        expect(backend.deleteContact).toHaveBeenCalledWith(SAMPLE_CONTACT.personId, contactFingerprint(SAMPLE_CONTACT.personId, SAMPLE_CONTACT));
        const callArgs = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        const title    = callArgs.embeds[0].toJSON().title;
        expect(title).toContain('Deleted');
    });

    test('cancel button shows Cancelled embed without calling deleteContact', async () => {
        const uuid = 'delete-cancel-uuid';
        handler.storePendingDeletion(uuid, SAMPLE_CONTACT);

        const { interaction, deferUpdate, editReply } = makeButtonInteraction(`contact-delete-cancel:${uuid}`);

        await handler.handleButton(interaction);

        expect(deferUpdate).toHaveBeenCalledTimes(1);
        expect(backend.deleteContact).not.toHaveBeenCalled();
        const callArgs = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        const title    = callArgs.embeds[0].toJSON().title;
        expect(title).toContain('Cancelled');
    });

    test('confirm with unknown UUID is answered privately', async () => {
        const { interaction, editReply, followUp } = makeButtonInteraction('contact-delete-confirm:nonexistent-uuid');

        await handler.handleButton(interaction);

        expect(backend.deleteContact).not.toHaveBeenCalled();
        expectNotFound(editReply, followUp);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            uuid: 'nonexistent-uuid',
            msg:  'Contact delete confirm: no pending deletion found for uuid',
        });
    });

    test('cancel with unknown UUID is answered privately', async () => {
        const { interaction, editReply, followUp } = makeButtonInteraction('contact-delete-cancel:nonexistent-uuid');

        await handler.handleButton(interaction);

        expect(backend.deleteContact).not.toHaveBeenCalled();
        expectNotFound(editReply, followUp);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            uuid: 'nonexistent-uuid',
            msg:  'Contact delete cancel: no pending deletion found for uuid',
        });
    });

    test('confirm removes pending deletion from map', async () => {
        const uuid = 'delete-confirm-remove-uuid';
        handler.storePendingDeletion(uuid, SAMPLE_CONTACT);

        const { interaction } = makeButtonInteraction(`contact-delete-confirm:${uuid}`);
        await handler.handleButton(interaction);

        // Second press finds nothing (pending removed)
        const { interaction: interaction2, editReply: editReply2, followUp: followUp2 } = makeButtonInteraction(`contact-delete-confirm:${uuid}`);
        await handler.handleButton(interaction2);

        expect(backend.deleteContact).toHaveBeenCalledTimes(1);
        expectNotFound(editReply2, followUp2);
    });

    test('cancel removes pending deletion from map', async () => {
        const uuid = 'delete-cancel-remove-uuid';
        handler.storePendingDeletion(uuid, SAMPLE_CONTACT);

        const { interaction } = makeButtonInteraction(`contact-delete-cancel:${uuid}`);
        await handler.handleButton(interaction);

        // Second press finds nothing (pending removed)
        const { interaction: interaction2, editReply: editReply2, followUp: followUp2 } = makeButtonInteraction(`contact-delete-cancel:${uuid}`);
        await handler.handleButton(interaction2);

        expect(backend.deleteContact).not.toHaveBeenCalled();
        expectNotFound(editReply2, followUp2);
    });

    test('a failed deletion is answered privately and stays pending', async () => {
        const uuid = 'delete-error-uuid';
        handler.storePendingDeletion(uuid, SAMPLE_CONTACT);
        backend.deleteContact.mockRejectedValueOnce(new Error('database failure'));

        const { interaction, editReply, followUp } = makeButtonInteraction(`contact-delete-confirm:${uuid}`);

        await handler.handleButton(interaction);

        expect(editReply).not.toHaveBeenCalled();
        expect(followUp.mock.calls).toEqual([[CLICK_FAILED_REPLY]]);

        const retried = makeButtonInteraction(`contact-delete-confirm:${uuid}`);
        await handler.handleButton(retried.interaction);

        expect(firstEmbedJson(retried.editReply).title).toBe('Deleted ✓');
    });

    test('a confirmed deletion ends the allowlist membership too', async () => {
        const db = createTestDatabase();
        try {
            const realBackend = new ContactBackend(db);
            const allowlist = new PersonAllowlist(db);
            await realBackend.putContact(SAMPLE_CONTACT);
            await allowlist.addPerson(SAMPLE_CONTACT.personId, { addedBy: 'test' });
            const realHandler = new ContactApprovalHandler(realBackend);
            realHandler.storePendingDeletion('real-delete', SAMPLE_CONTACT);

            await realHandler.handleButton(makeButtonInteraction('contact-delete-confirm:real-delete').interaction);

            expect(await realBackend.getContact(SAMPLE_CONTACT.personId)).toBeUndefined();
            expect(db.query('SELECT * FROM allowlist').all()).toEqual([]);
        } finally {
            db.close();
        }
    });
});

// ---------------------------------------------------------------------------
// ContactCommandHandler - edit subcommand
// ---------------------------------------------------------------------------

describe('ContactCommandHandler - edit subcommand', () => {
    let backend: ReturnType<typeof createMockBackend>;
    let handler: ContactCommandHandler;

    beforeEach(() => {
        backend = createMockBackend();
        handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
    });

    test('updates notes when provided', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'edit', {
            person: 'alice-wonderland',
            notes:  'Updated notes',
        });

        await handler.handle(asChatInput);

        expect(backend.putContact).toHaveBeenCalledWith(
            expect.objectContaining({ notes: 'Updated notes' }) as unknown
        );
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('updated') as unknown as string })
        );
    });

    test('clears notes when empty string provided', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'edit', {
            person: 'alice-wonderland',
            notes:  '',
        });

        await handler.handle(asChatInput);

        const putArgs = (backend.putContact.mock.calls[0] as [Contact])[0];
        expect(putArgs.notes).toBeUndefined();
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('updated') as unknown as string })
        );
    });

    test('updates display name and name identifier in identifiers array', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'edit', {
            person: 'alice-wonderland',
            name:   'Alice Smith',
        });

        await handler.handle(asChatInput);

        const putArgs = (backend.putContact.mock.calls[0] as [Contact])[0];
        expect(putArgs.displayName).toBe('Alice Smith');
        const nameId = putArgs.identifiers.find(id => id.platform === 'name');
        expect(nameId?.value).toBe('Alice Smith');
        // Other identifiers remain unchanged
        const emailId = putArgs.identifiers.find(id => id.platform === 'email');
        expect(emailId?.value).toBe('alice@example.com');
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Alice Smith') as unknown as string })
        );
    });

    test('updates both name and notes together', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'edit', {
            person: 'alice-wonderland',
            name:   'Alice Smith',
            notes:  'New notes',
        });

        await handler.handle(asChatInput);

        const putArgs = (backend.putContact.mock.calls[0] as [Contact])[0];
        expect(putArgs.displayName).toBe('Alice Smith');
        expect(putArgs.notes).toBe('New notes');
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('updated') as unknown as string })
        );
    });

    test('replies "No changes specified." when neither name nor notes provided', async () => {
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'edit', {
            person: 'alice-wonderland',
        });

        await handler.handle(asChatInput);

        expect(backend.putContact).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: 'No changes specified.' })
        );
    });

    test('replies not found when contact does not exist', async () => {
        backend.getContact.mockImplementation(async () => undefined);
        backend.fuzzyLookup.mockImplementation(async () => []);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'edit', {
            person: 'no-such-person',
            notes:  'Some notes',
        });

        await handler.handle(asChatInput);

        expect(backend.putContact).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('No contact found') as unknown as string })
        );
    });

    test('replies with error on putContact failure', async () => {
        backend.getContact.mockImplementation(async () => SAMPLE_CONTACT);
        backend.putContact.mockImplementation(async () => {
            throw withReaderText(new Error('own words'), 'database failure');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'edit', {
            person: 'alice-wonderland',
            notes:  'Something',
        });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to edit contact: database failure' });
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            personRaw: 'alice-wonderland',
            msg:       'Failed to edit contact',
        }));
    });

    test('rejects non-admin users', async () => {
        const { asChatInput, reply } = createMockInteraction('non-admin-id', 'edit', {
            person: 'alice-wonderland',
            notes:  'Something',
        });

        await handler.handle(asChatInput);

        expect(reply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Only the admin') as unknown as string })
        );
        expect(backend.putContact).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// Mutation regression contracts
// ---------------------------------------------------------------------------

describe('Contact command public response contracts', () => {
    test('uses distinct, correctly styled approve and reject buttons', () => {
        const { embed, actionRow } = buildContactApprovalEmbed({ action: 'create', displayName: 'Approval Contract', addIdentifiers: [] }, 'approval-contract');
        const buttons = actionRow.toJSON().components as unknown as { type: number, custom_id: string, label: string, style: number }[];

        expect(embed.toJSON().color).toBe(0xFF_AA_00);
        expect(buttons).toEqual([
            { type: 2, custom_id: 'contact-approve:approval-contract', label: 'Approve', style: 3 },
            { type: 2, custom_id: 'contact-reject:approval-contract', label: 'Reject', style: 4 },
        ]);
    });

    test('preserves name-first identifier order and stores ISO timestamps on add', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'add', {
            name:     'Alice Wonderland',
            discord:  'alice',
            email:    'alice@example.com',
            bsky:     'alice.bsky.social',
            nickname: 'Ali',
        });

        await handler.handle(asChatInput);

        const contact = createdContact(backend).fields;
        expect(contact.identifiers).toEqual([
            { platform: 'name', value: 'Alice Wonderland' },
            { platform: 'discord', value: 'alice' },
            { platform: 'email', value: 'alice@example.com' },
            { platform: 'bsky', value: 'alice.bsky.social' },
            { platform: 'nickname', value: 'Ali' },
        ]);
        expect(contact.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        expect(contact.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    test('shows the first fuzzy match, rather than a later candidate', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        const first = {
            ...SAMPLE_CONTACT,
            identifiers: [{ platform: 'email' as const, value: 'alice@example.com' }],
        };
        const second = { ...SAMPLE_CONTACT, personId: createPersonId('alice-second'), displayName: 'Alice Second' };
        backend.fuzzyLookup.mockResolvedValue([first, second]);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', { person: 'Alice' });

        await handler.handle(asChatInput);

        const reply = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        expect(reply.embeds[0].toJSON().title).toBe('Alice Wonderland');
        expect(reply.embeds[0].toJSON().fields).toContainEqual({
            name:   'Identifiers',
            value:  'email: alice@example.com',
            inline: false,
        });
    });

    test('includes an Error message, not Error.toString(), in a failed create response', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        backend.createWithFreeId.mockImplementation(() => {
            throw withReaderText(new Error('own words'), 'storage rejected contact');
        });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { name: 'Alice' });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to create contact: storage rejected contact' });
    });

    test('does not complete an unauthorized command until Discord accepts the reply', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        const replyGate = controlledPromise<void>();
        const { asChatInput, reply } = createMockInteraction('not-admin', 'list');
        reply.mockImplementation(() => {
            replyGate.start();
            return replyGate.promise;
        });

        let completed = false;
        const completion = handler.handle(asChatInput).finally(() => {
            completed = true;
        });
        try {
            await replyGate.started;
            expect(completed).toBe(false);
            replyGate.resolve();
            await completion;
        } finally {
            replyGate.resolve();
            await completion;
        }
    });

    test('does not dispatch a command until Discord accepts the deferred reply', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        const deferGate = controlledPromise<void>();
        const { asChatInput, deferReply } = createMockInteraction(ADMIN_USER_ID, 'list');
        deferReply.mockImplementation(() => {
            deferGate.start();
            return deferGate.promise;
        });

        const completion = handler.handle(asChatInput);
        try {
            await deferGate.started;
            expect(backend.listContacts).not.toHaveBeenCalled();
            deferGate.resolve();
            await completion;
            expect(backend.listContacts).toHaveBeenCalledTimes(1);
        } finally {
            deferGate.resolve();
            await completion;
        }
    });

    test('does not complete list handling until the public list response is accepted', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        const editGate = controlledPromise<void>();
        backend.listContacts.mockResolvedValue([SAMPLE_CONTACT]);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');
        editReply.mockImplementation(() => {
            editGate.start();
            return editGate.promise;
        });

        let completed = false;
        const completion = handler.handle(asChatInput).finally(() => {
            completed = true;
        });
        try {
            await editGate.started;
            expect(completed).toBe(false);
            editGate.resolve();
            await completion;
        } finally {
            editGate.resolve();
            await completion;
        }
    });

    test('does not complete a button cancellation until its acknowledgement and public reply finish', async () => {
        const backend = createMockBackend();
        const handler = new ContactApprovalHandler(backend as unknown as ContactBackend);
        handler.storePendingDeletion('deferred-cancel', SAMPLE_CONTACT);
        const deferGate = controlledPromise<void>();
        const editGate = controlledPromise<void>();
        const { interaction, deferUpdate, editReply } = makeButtonInteraction('contact-delete-cancel:deferred-cancel');
        deferUpdate.mockImplementation(() => {
            deferGate.start();
            return deferGate.promise;
        });
        editReply.mockImplementation(() => {
            editGate.start();
            return editGate.promise;
        });

        let completed = false;
        const completion = handler.handleButton(interaction).finally(() => {
            completed = true;
        });
        try {
            await deferGate.started;
            expect(editReply).not.toHaveBeenCalled();
            deferGate.resolve();
            await editGate.started;
            await drainMicrotasks();
            expect(completed).toBe(false);
            editGate.resolve();
            await completion;
        } finally {
            deferGate.resolve();
            editGate.resolve();
            await completion;
        }
    });

    test('waits for every command response before reporting the command complete', async () => {
        const cases: {
            name:       string
            subcommand: string
            options?:   Record<string, string | null>
            arrange:    (backend: ReturnType<typeof createMockBackend>) => ContactApprovalHandler | undefined
        }[] = [
            { name: 'add invalid name', subcommand: 'add', options: { name: '!!!' }, arrange: () => undefined },
            { name: 'add success', subcommand: 'add', options: { name: 'Alice' }, arrange: () => undefined },
            { name:       'add failure', subcommand: 'add', options:    { name: 'Alice' }, arrange:    (backend) => {
                backend.createWithFreeId.mockImplementation(() => {
                    throw new Error('write failed');
                });
                return undefined;
            } },
            { name: 'link success', subcommand: 'link', options: { person: 'alice', platform: 'email', id: 'a@example.com' }, arrange: () => undefined },
            { name:       'link failure', subcommand: 'link', options:    { person: 'alice', platform: 'email', id: 'a@example.com' }, arrange:    (backend) => {
                backend.addIdentifier.mockRejectedValue(new Error('link failed'));
                return undefined;
            } },
            { name: 'unlink success', subcommand: 'unlink', options: { person: 'alice', platform: 'email', id: 'a@example.com' }, arrange: () => undefined },
            { name:       'unlink failure', subcommand: 'unlink', options:    { person: 'alice', platform: 'email', id: 'a@example.com' }, arrange:    (backend) => {
                backend.removeIdentifier.mockRejectedValue(new Error('unlink failed'));
                return undefined;
            } },
            { name: 'empty list', subcommand: 'list', arrange: () => undefined },
            { name:       'populated list', subcommand: 'list', arrange:    (backend) => {
                backend.listContacts.mockResolvedValue([SAMPLE_CONTACT]);
                return undefined;
            } },
            { name:       'list failure', subcommand: 'list', arrange:    (backend) => {
                backend.listContacts.mockRejectedValue(new Error('list failed'));
                return undefined;
            } },
            { name: 'show not found', subcommand: 'show', options: { person: 'missing' }, arrange: () => undefined },
            { name:       'show success', subcommand: 'show', options:    { person: 'alice' }, arrange:    (backend) => {
                backend.getContact.mockResolvedValue(SAMPLE_CONTACT);
                return undefined;
            } },
            { name:       'show failure', subcommand: 'show', options:    { person: 'alice' }, arrange:    (backend) => {
                backend.getContact.mockRejectedValue(new Error('show failed'));
                return undefined;
            } },
            { name: 'edit with no changes', subcommand: 'edit', options: { person: 'alice' }, arrange: () => undefined },
            { name:       'edit success', subcommand: 'edit', options:    { person: 'alice', notes: 'updated' }, arrange:    (backend) => {
                backend.getContact.mockResolvedValue(SAMPLE_CONTACT);
                return undefined;
            } },
            { name:       'edit failure', subcommand: 'edit', options:    { person: 'alice', notes: 'updated' }, arrange:    (backend) => {
                backend.getContact.mockRejectedValue(new Error('edit failed'));
                return undefined;
            } },
            { name:       'delete unavailable', subcommand: 'delete', options:    { person: 'alice' }, arrange:    (backend) => {
                backend.getContact.mockResolvedValue(SAMPLE_CONTACT);
                return undefined;
            } },
            { name:       'delete confirmation', subcommand: 'delete', options:    { person: 'alice' }, arrange:    (backend) => {
                backend.getContact.mockResolvedValue(SAMPLE_CONTACT);
                return new ContactApprovalHandler(backend as unknown as ContactBackend);
            } },
            { name:       'delete failure', subcommand: 'delete', options:    { person: 'alice' }, arrange:    (backend) => {
                backend.getContact.mockRejectedValue(new Error('delete failed'));
                return undefined;
            } },
        ];

        await Promise.all(cases.map(async (entry) => {
            const backend = createMockBackend();
            const approvalHandler = entry.arrange(backend);
            const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID, approvalHandler);
            const replyGate = controlledPromise<void>();
            const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, entry.subcommand, entry.options);
            editReply.mockImplementation(() => {
                replyGate.start();
                return replyGate.promise;
            });

            let completed = false;
            const completion = handler.handle(asChatInput).finally(() => {
                completed = true;
            });
            try {
                await replyGate.started;
                await drainMicrotasks();
                expect(completed, entry.name).toBe(false);
                replyGate.resolve();
                await completion;
            } finally {
                replyGate.resolve();
                await completion;
            }
        }));
    });

    test('handles a rejected success response by sending the command failure response', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { name: 'Alice' });
        const rejectedReply = Promise.reject(new Error('Discord rejected success response'));
        void rejectedReply.catch(() => {});
        editReply
            .mockImplementationOnce(() => rejectedReply)
            .mockResolvedValueOnce();

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledTimes(2);
        expect(editReply).toHaveBeenLastCalledWith({ content: 'Failed to create contact: Discord rejected success response' });
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            displayName: 'Alice',
            msg:         'Failed to create contact',
        }));
    });

    test('waits for every approval response before reporting the button complete', async () => {
        const cases: { name: string, customId: string, arrange: (handler: ContactApprovalHandler) => void }[] = [
            { name: 'approve missing request', customId: 'contact-approve:missing', arrange: () => {} },
            { name:     'approve success', customId: 'contact-approve:approve', arrange:  (handler) => {
                handler.storePendingRequest('approve', { action: 'create', displayName: 'Alice', addIdentifiers: [] });
            } },
            { name: 'reject missing request', customId: 'contact-reject:missing', arrange: () => {} },
            { name:     'reject success', customId: 'contact-reject:reject', arrange:  (handler) => {
                handler.storePendingRequest('reject', { action: 'create', displayName: 'Alice', addIdentifiers: [] });
            } },
            { name: 'delete confirm missing request', customId: 'contact-delete-confirm:missing', arrange: () => {} },
            { name:     'delete confirm success', customId: 'contact-delete-confirm:confirm', arrange:  (handler) => {
                handler.storePendingDeletion('confirm', SAMPLE_CONTACT);
            } },
            { name: 'delete cancel missing request', customId: 'contact-delete-cancel:missing', arrange: () => {} },
        ];

        await Promise.all(cases.map(async (entry) => {
            const backend = createMockBackend();
            const handler = new ContactApprovalHandler(backend as unknown as ContactBackend);
            entry.arrange(handler);
            const replyGate = controlledPromise<void>();
            const { interaction, editReply } = makeButtonInteraction(entry.customId);
            editReply.mockImplementation(() => {
                replyGate.start();
                return replyGate.promise;
            });

            let completed = false;
            const completion = handler.handleButton(interaction).finally(() => {
                completed = true;
            });
            try {
                await replyGate.started;
                await drainMicrotasks();
                expect(completed, entry.name).toBe(false);
                replyGate.resolve();
                await completion;
            } finally {
                replyGate.resolve();
                await completion;
            }
        }));
    });

    test.each([
        ['card edit', undefined, undefined, 'editReply'],
        ['update', 'updateContact', undefined, undefined],
        ['private reply to a failed update', undefined, 'updateContact', 'followUp'],
        ['private reply after a lost card edit', undefined, 'editReply', 'followUp'],
        ['deletion', 'deleteContact', undefined, undefined],
    ] as const)('a click waits for the %s', async (_label, pendingWrite, failing, pendingReply) => {
        const backend = createMockBackend();
        const handler = new ContactApprovalHandler(backend as unknown as ContactBackend);
        handler.storePendingRequest('gated', { action: 'update', personId: createPersonId('alice'), notes: 'updated' });
        handler.storePendingDeletion('gated', SAMPLE_CONTACT);
        const button = makeButtonInteraction(pendingWrite === 'deleteContact' ? 'contact-delete-confirm:gated' : 'contact-approve:gated');
        if(failing) {
            (failing === 'editReply' ? button.editReply : backend[failing]).mockRejectedValue(new Error('failed'));
        }
        const gate = controlledPromise<void>();
        (pendingReply ? button[pendingReply] : backend[pendingWrite!]).mockImplementation(() => {
            gate.start();
            return gate.promise;
        });

        let completed = false;
        const completion = handler.handleButton(button.interaction).finally(() => {
            completed = true;
        });
        try {
            await gate.started;
            await drainMicrotasks();
            expect(completed).toBe(false);
            // The card shows the result only once the change has worked.
            expect(button.editReply).toHaveBeenCalledTimes(pendingReply === 'editReply' || failing === 'editReply' ? 1 : 0);
        } finally {
            gate.resolve();
            await completion;
        }
    });
});

describe('Contact command mutation regression contracts', () => {
    test('renders the contact title, success color, and most recent update timestamp', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        const contact: Contact = {
            ...SAMPLE_CONTACT,
            createdAt: '2020-01-01T00:00:00.000Z',
            updatedAt: '2025-02-03T04:05:06.000Z',
        };
        backend.getContact.mockResolvedValue(contact);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'show', { person: 'alice-wonderland' });

        await handler.handle(asChatInput);

        const reply = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        const embed = reply.embeds[0].toJSON();
        expect(embed.title).toBe('Alice Wonderland');
        expect(embed.color).toBe(0x00_AA_00);
        expect(embed.fields).toContainEqual({ name: 'Updated', value: '2025-02-03T04:05:06.000Z', inline: true });
    });

    test('preserves an absent note and writes an ISO update timestamp while editing', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        backend.getContact.mockResolvedValue({ ...SAMPLE_CONTACT, notes: undefined });
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'edit', { person: 'alice-wonderland', name: 'Alice Smith' });

        await handler.handle(asChatInput);

        const updated = (backend.putContact.mock.calls[0] as [Contact])[0];
        expect(updated.notes).toBeUndefined();
        expect(updated.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    test('uses one generated deletion token consistently in the button and pending request', async () => {
        const backend = createMockBackend();
        const approvals = new ContactApprovalHandler(backend as unknown as ContactBackend);
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID, approvals);
        const storePendingDeletion = mock((_uuid: string, _contact: Contact) => {});
        approvals.storePendingDeletion = storePendingDeletion;
        backend.getContact.mockResolvedValue(SAMPLE_CONTACT);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'delete', { person: 'alice-wonderland' });

        await handler.handle(asChatInput);

        const uuid = storePendingDeletion.mock.calls[0][0];
        const reply = (editReply.mock.calls[0] as [{ components: ActionRowBuilder<ButtonBuilder>[] }])[0];
        const button = reply.components[0].toJSON().components[0] as unknown as { custom_id: string };
        expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
        expect(button.custom_id).toBe(`contact-delete-confirm:${uuid}`);
        expect(reply.components).toHaveLength(1);
    });

    test('returns the generic deletion failure message for ordinary errors', async () => {
        const backend = createMockBackend();
        const approvals = new ContactApprovalHandler(backend as unknown as ContactBackend);
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID, approvals);
        backend.getContact.mockRejectedValue(withReaderText(new Error('own words'), 'storage offline'));
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'delete', { person: 'alice-wonderland' });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Failed to delete contact: storage offline' });
    });
});

describe('Contact command error response contracts', () => {
    test('returns the message from an unlink failure and identifies the missing contact', async () => {
        const backend = createMockBackend();
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        backend.removeIdentifier.mockRejectedValueOnce(withReaderText(new Error('own words'), 'storage offline'));
        const generic = createMockInteraction(ADMIN_USER_ID, 'unlink', { person: 'alice', platform: 'email', id: 'alice@example.com' });

        await handler.handle(generic.asChatInput);

        expect(generic.editReply).toHaveBeenCalledWith({ content: 'Failed to unlink identifier: storage offline' });

        backend.removeIdentifier.mockRejectedValueOnce(new ContactNotFoundError('missing-person'));
        const missing = createMockInteraction(ADMIN_USER_ID, 'unlink', { person: 'missing-person', platform: 'email', id: 'alice@example.com' });

        await handler.handle(missing.asChatInput);

        expect(missing.editReply).toHaveBeenCalledWith({ content: 'Contact `missing-person` not found.' });
    });

    test('sends exactly one delete embed and stringifies non-Error failures', async () => {
        const backend = createMockBackend();
        const approvals = new ContactApprovalHandler(backend as unknown as ContactBackend);
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID, approvals);
        backend.getContact.mockResolvedValueOnce(SAMPLE_CONTACT);
        const success = createMockInteraction(ADMIN_USER_ID, 'delete', { person: 'alice-wonderland' });

        await handler.handle(success.asChatInput);

        const successReply = (success.editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        expect(successReply.embeds).toHaveLength(1);

        backend.getContact.mockRejectedValueOnce('storage offline');
        const failure = createMockInteraction(ADMIN_USER_ID, 'delete', { person: 'alice-wonderland' });

        await handler.handle(failure.asChatInput);

        expect(failure.editReply).toHaveBeenCalledWith({ content: 'Failed to delete contact: storage offline' });
    });
});

describe('Contact command pending-state and timestamp contracts', () => {
    const NOW = '2032-04-05T06:07:08.091Z';
    let backend: ReturnType<typeof createMockBackend>;
    let approvals: ContactApprovalHandler;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(NOW));
        backend   = createMockBackend();
        approvals = new ContactApprovalHandler(backend as unknown as ContactBackend);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('edit renames only the name identifier, leaving it exactly {platform, value}', async () => {
        const handler = new ContactCommandHandler(backend as unknown as ContactBackend, ADMIN_USER_ID);
        backend.getContact.mockResolvedValue(SAMPLE_CONTACT);
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'edit', { person: 'alice-wonderland', name: 'Alice Smith' });

        await handler.handle(asChatInput);

        const updated = (backend.putContact.mock.calls[0] as [Contact])[0];
        expect(updated.identifiers).toStrictEqual([
            { platform: 'name', value: 'Alice Smith' },
            { platform: 'email', value: 'alice@example.com' },
        ]);
    });

    test('approving a create stamps createdAt and updatedAt with the current time', async () => {
        approvals.storePendingRequest('create-now', { action: 'create', personId: createPersonId('bob-smith'), displayName: 'Bob Smith', addIdentifiers: [] });

        await approvals.handleButton(makeButtonInteraction('contact-approve:create-now').interaction);

        const { fields } = createdContact(backend);
        expect(fields.createdAt).toBe(NOW);
        expect(fields.updatedAt).toBe(NOW);
    });

    test('approving one pending request leaves the other pending request approvable', async () => {
        approvals.storePendingRequest('first', { action: 'create', personId: createPersonId('first-person'), displayName: 'First', addIdentifiers: [] });
        approvals.storePendingRequest('second', { action: 'create', personId: createPersonId('second-person'), displayName: 'Second', addIdentifiers: [] });

        await approvals.handleButton(makeButtonInteraction('contact-approve:first').interaction);
        await approvals.handleButton(makeButtonInteraction('contact-approve:second').interaction);

        expect(backend.createWithFreeId.mock.calls.map(call => call[0])).toEqual(['first-person', 'second-person']);
    });

    test('a discarded pending request can no longer be approved, and another one still can', async () => {
        approvals.storePendingRequest('unsent', { action: 'create', personId: createPersonId('first-person'), displayName: 'First', addIdentifiers: [] });
        approvals.storePendingRequest('sent', { action: 'create', personId: createPersonId('second-person'), displayName: 'Second', addIdentifiers: [] });

        approvals.discardPendingRequest('unsent');
        await approvals.handleButton(makeButtonInteraction('contact-approve:unsent').interaction);
        await approvals.handleButton(makeButtonInteraction('contact-approve:sent').interaction);

        expect(backend.createWithFreeId.mock.calls.map(call => call[0])).toEqual(['second-person']);
    });

    test('the delete-confirmation embed is titled exactly "Deleted ✓"', async () => {
        approvals.storePendingDeletion('delete-title', SAMPLE_CONTACT);
        const { interaction, editReply } = makeButtonInteraction('contact-delete-confirm:delete-title');

        await approvals.handleButton(interaction);

        const reply = (editReply.mock.calls[0] as [{ embeds: EmbedBuilder[] }])[0];
        expect(reply.embeds[0].toJSON().title).toBe('Deleted ✓');
    });

    test('cancelling one pending deletion leaves the other pending deletion confirmable', async () => {
        const otherPerson = { ...SAMPLE_CONTACT, personId: createPersonId('other-person') };
        approvals.storePendingDeletion('cancelled', SAMPLE_CONTACT);
        approvals.storePendingDeletion('kept', otherPerson);

        await approvals.handleButton(makeButtonInteraction('contact-delete-cancel:cancelled').interaction);
        await approvals.handleButton(makeButtonInteraction('contact-delete-confirm:kept').interaction);

        expect(backend.deleteContact).toHaveBeenCalledTimes(1);
        expect(backend.deleteContact).toHaveBeenCalledWith('other-person', contactFingerprint(otherPerson.personId, otherPerson));
    });
});
