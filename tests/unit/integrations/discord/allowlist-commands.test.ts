import { type Mock, describe, test, expect, beforeEach, mock  } from 'bun:test';
import { MessageFlags, type EmbedBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { mockLogger } from '../../../setup';
import { AllowlistCommandHandler, buildAllowlistCommand } from '@/integrations/discord/allowlist-commands';
import { GREEN } from '@/integrations/discord/colors';
import { type Contact, type ContactBackend, type PersonId, type PersonAllowlist, createPersonId  } from '@/storage';

const ADMIN_USER_ID = '423276934781468692';

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

beforeEach(() => {
    mockLogger.error.mockClear();
    mockLogger.debug.mockClear();
});

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function createMockPersonAllowlist(overrides: Partial<{
    isAllowed:       boolean
    isPersonAllowed: boolean
    list:            PersonAllowlist['list']
}> = {}): PersonAllowlist {
    return {
        isAllowed:       mock((_platform: string, _value: string) => overrides.isAllowed ?? false),
        isPersonAllowed: mock((_personId: string) => overrides.isPersonAllowed ?? false),
        addPerson:       mock(async () => {}),
        removePerson:    mock(async () => {}),
        load:            mock(async () => {}),
        list:            overrides.list ?? mock(async () => []),
        refreshPerson:   mock(async () => {}),
    } as unknown as PersonAllowlist;
}

function createMockContactBackend(contact?: Contact): {
    backend:    ContactBackend
    getContact: ReturnType<typeof mock>
} {
    const getContact = mock(async () => contact ?? undefined);
    return {
        backend: { getContact } as unknown as ContactBackend,
        getContact,
    };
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

function getEmbedFields(editReply: Mock<(...args: unknown[]) => Promise<void>>): { name: string, value: string }[] {
    const arg = editReply.mock.calls[0]?.[0] as { embeds?: EmbedBuilder[] };
    if(!arg.embeds) {
        return [];
    }
    return arg.embeds.flatMap(e => e.data.fields ?? []);
}

function makeContact(overrides: Partial<Contact> = {}): Contact {
    return {
        personId:    createPersonId('alice'),
        displayName: 'Alice Doe',
        identifiers: [{ platform: 'email', value: 'alice@example.com' }],
        ...overrides,
    } as Contact;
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
// buildAllowlistCommand tests
// ---------------------------------------------------------------------------

describe('buildAllowlistCommand()', () => {
    test('returns a command with name "allowlist"', () => {
        const cmd  = buildAllowlistCommand();
        const json = cmd.toJSON();
        expect(json.name).toBe('allowlist');
    });

    test('returns a command with description', () => {
        const cmd  = buildAllowlistCommand();
        const json = cmd.toJSON();
        expect(json.description).toBe('Manage the allowlist');
    });

    test('has list, add, and remove subcommands', () => {
        const cmd          = buildAllowlistCommand();
        const json         = cmd.toJSON();
        const subcommands  = json.options ?? [];
        const names        = subcommands.map(s => s.name);
        expect(names).toContain('list');
        expect(names).toContain('add');
        expect(names).toContain('remove');
    });

    test('add subcommand has required person option', () => {
        const cmd    = buildAllowlistCommand();
        const json   = cmd.toJSON();
        const addCmd = (json.options ?? []).find(o => o.name === 'add');
        expect(addCmd).toBeDefined();
        const addOptions: { name: string, required?: boolean }[] = (addCmd as { options?: { name: string, required?: boolean }[] }).options ?? [];
        const personOpt = addOptions.find(o => o.name === 'person');
        expect(personOpt).toBeDefined();
        expect(personOpt?.required).toBe(true);
    });

    test('remove subcommand has required person option', () => {
        const cmd       = buildAllowlistCommand();
        const json      = cmd.toJSON();
        const removeCmd = (json.options ?? []).find(o => o.name === 'remove');
        expect(removeCmd).toBeDefined();
        const removeOptions: { name: string, required?: boolean }[] = (removeCmd as { options?: { name: string, required?: boolean }[] }).options ?? [];
        const personOpt = removeOptions.find(o => o.name === 'person');
        expect(personOpt).toBeDefined();
        expect(personOpt?.required).toBe(true);
    });

    test('sets contexts to Guild, BotDM, and PrivateChannel', () => {
        const cmd  = buildAllowlistCommand();
        const json = cmd.toJSON();
        expect(json.contexts).toEqual([0, 1, 2]);
    });

    test('sets integration types to GuildInstall only', () => {
        const cmd  = buildAllowlistCommand();
        const json = cmd.toJSON();
        expect(json.integration_types).toEqual([0]);
    });
});

// ---------------------------------------------------------------------------
// AllowlistCommandHandler tests
// ---------------------------------------------------------------------------

describe('AllowlistCommandHandler - permission check', () => {
    test('does not complete an unauthorized command until Discord accepts the reply', async () => {
        const handler = new AllowlistCommandHandler(createMockPersonAllowlist(), createMockContactBackend().backend, ADMIN_USER_ID);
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
            await drainMicrotasks();
            expect(completed).toBe(false);
        } finally {
            replyGate.resolve();
            await completion;
        }
    });

    test('does not dispatch an admin command until Discord accepts the deferred reply', async () => {
        const list = mock(async () => []);
        const handler = new AllowlistCommandHandler(createMockPersonAllowlist({ list }), createMockContactBackend().backend, ADMIN_USER_ID);
        const deferGate = controlledPromise<void>();
        const { asChatInput, deferReply } = createMockInteraction(ADMIN_USER_ID, 'list');
        deferReply.mockImplementation(() => {
            deferGate.start();
            return deferGate.promise;
        });

        const completion = handler.handle(asChatInput);
        try {
            await deferGate.started;
            expect(list).not.toHaveBeenCalled();
        } finally {
            deferGate.resolve();
            await completion;
        }
        expect(list).toHaveBeenCalledTimes(1);
    });

    test('replies with ephemeral denial for non-admin user', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, reply } = createMockInteraction('999999999999999999', 'list');

        await handler.handle(asChatInput);

        expect(reply).toHaveBeenCalledWith({
            content: 'Only the admin can manage the allowlist.',
            flags:   MessageFlags.Ephemeral,
        });
    });

    test('does not call deferReply for non-admin user', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, deferReply } = createMockInteraction('non-admin', 'list');

        await handler.handle(asChatInput);

        expect(deferReply).not.toHaveBeenCalled();
    });

    test('calls deferReply with Ephemeral flag for admin user', async () => {
        const allowlist = createMockPersonAllowlist({ list: mock(async () => []) });
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, deferReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await handler.handle(asChatInput);

        expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    });
});

describe('AllowlistCommandHandler - list', () => {
    test('limits contact reads to five concurrent requests while preserving every entry', async () => {
        const entries = Array.from({ length: 6 }, (_, index) => ({
            personId: createPersonId(`person-${index}`),
            addedAt:  '2024-01-01T00:00:00Z',
            addedBy:  'discord-command',
        }));
        const allowlist = createMockPersonAllowlist({ list: mock(async () => entries) });
        const release = Promise.withResolvers<void>();
        const firstStarted = Promise.withResolvers<void>();
        let started = 0;
        const getContact = mock(async (personId: PersonId) => {
            started += 1;
            if(started === 1) {
                firstStarted.resolve();
            }
            await release.promise;
            return makeContact({ personId, displayName: personId });
        });
        const handler = new AllowlistCommandHandler(allowlist, { getContact } as unknown as ContactBackend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        const completion = handler.handle(asChatInput);
        try {
            await firstStarted.promise;
            await drainMicrotasks();
            expect(started).toBe(5);
        } finally {
            release.resolve();
            await completion;
        }
        expect(getContact).toHaveBeenCalledTimes(6);
        expect(getEmbedFields(editReply)).toHaveLength(6);
    });

    test('replies with "empty" when no entries', async () => {
        const allowlist = createMockPersonAllowlist({ list: mock(async () => []) });
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('empty');
    });

    test('replies with error message when list() throws', async () => {
        const allowlist = createMockPersonAllowlist({
            list: mock(async () => { throw new Error('database failure'); }),
        });
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Failed to list');
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), msg: 'Failed to list allowlist entries' }));
    });
});

describe('AllowlistCommandHandler - list rendering', () => {
    const email = { platform: 'email', value: 'alice@example.com' } as const;
    const name = { platform: 'name', value: 'Alice' } as const;
    const nickname = { platform: 'nickname', value: 'Ali' } as const;
    const entry = { personId: createPersonId('alice'), addedAt: '2024-01-01T00:00:00Z', addedBy: 'discord-command' };

    test.each([
        ['no notes or nicknames', [email], {}, {}, 'Alice Doe', 'Person: `alice`\n📩 email'],
        ['both notes, on separate lines', [email], { notes: 'Allowlist note' }, { notes: 'Contact note' }, 'Alice Doe', 'Person: `alice`\n📩 email\nAllowlist: Allowlist note\nContact: Contact note'],
        ['only allowlist notes', [email], { notes: 'Trusted partner' }, {}, 'Alice Doe', 'Person: `alice`\n📩 email\nAllowlist: Trusted partner'],
        ['only contact notes', [email], {}, { notes: 'Contact note' }, 'Alice Doe', 'Person: `alice`\n📩 email\nContact: Contact note'],
        ['known platforms', [email, { platform: 'discord', value: '12345' }, { platform: 'bsky', value: 'alice.bsky.social' }], {}, {}, 'Alice Doe', 'Person: `alice`\n📩 email  🤖 discord  🦋 bsky'],
        ['duplicate platforms', [email, { platform: 'email', value: 'alice2@example.com' }], {}, {}, 'Alice Doe', 'Person: `alice`\n📩 email'],
        ['filtered name and single nickname', [name, nickname, email], {}, {}, 'Alice Doe (nickname: Ali)', 'Person: `alice`\n📩 email'],
        ['multiple nicknames', [nickname, { platform: 'nickname', value: 'Ally' }, email], {}, {}, 'Alice Doe (nicknames: Ali, Ally)', 'Person: `alice`\n📩 email'],
        ['unknown platform', [{ platform: 'phone' as unknown as 'email', value: '+15551234567' }], {}, {}, 'Alice Doe', 'Person: `alice`\nphone'],
        ['one-character platform', [{ platform: 'x' as unknown as 'email', value: 'alice' }], {}, {}, 'Alice Doe', 'Person: `alice`\nx'],
        ['all platforms filtered', [name, nickname], {}, {}, 'Alice Doe (nickname: Ali)', 'Person: `alice`'],
    ] as const)('renders an entry with %s', async (_label, identifiers, entryOverrides, contactOverrides, fieldName, value) => {
        const allowlist = createMockPersonAllowlist({ list: mock(async () => [{ ...entry, ...entryOverrides }]) });
        const { backend, getContact } = createMockContactBackend(makeContact({ identifiers: [...identifiers], ...contactOverrides }));
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID).handle(asChatInput);

        expect(getContact.mock.calls).toEqual([['alice']]);
        expect(getEmbedFields(editReply)).toEqual([{ name: fieldName, value }]);
    });

    test('renders one field per entry in order, including an orphan', async () => {
        const bob = makeContact({ personId: createPersonId('bob'), displayName: 'Bob Smith' });
        const orphan = createPersonId('orphan');
        const allowlist = createMockPersonAllowlist({ list: mock(async () => [entry, { ...entry, personId: bob.personId }, { ...entry, personId: orphan }]) });
        const contacts = new Map([[entry.personId, makeContact()], [bob.personId, bob]]);
        const getContact = mock(async (id: PersonId) => contacts.get(id));
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await new AllowlistCommandHandler(allowlist, { getContact } as unknown as ContactBackend, ADMIN_USER_ID).handle(asChatInput);

        expect(getContact.mock.calls).toEqual([[entry.personId], [bob.personId], [orphan]]);
        expect(getEmbedFields(editReply)).toEqual([
            { name: 'Alice Doe', value: 'Person: `alice`\n📩 email' },
            { name: 'Bob Smith', value: 'Person: `bob`\n📩 email' },
            { name: 'orphan', value: '_(contact not found)_' },
        ]);
    });

    test.each([
        [1, [1], '1 allowed person', undefined],
        [3, [3], '3 allowed people', undefined],
        [25, [25], '25 allowed people', undefined],
        [26, [25, 1], '26 allowed people', undefined],
        [250, [25, 25, 25, 25, 25, 25, 25, 25, 25, 25], '250 allowed people', undefined],
        [251, [25, 25, 25, 25, 25, 25, 25, 25, 25, 25], '251 allowed people', '… and 1 more not shown'],
        [300, [25, 25, 25, 25, 25, 25, 25, 25, 25, 25], '300 allowed people', '… and 50 more not shown'],
    ] as const)('renders pagination and headers for %i entries', async (count, fieldsPerEmbed, description, footer) => {
        const entries = Array.from({ length: count }, (_, index) => ({ ...entry, personId: createPersonId(`person-${index}`) }));
        const allowlist = createMockPersonAllowlist({ list: mock(async () => entries) });
        const getContact = async (personId: PersonId) => makeContact({ personId, displayName: personId });
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'list');

        await new AllowlistCommandHandler(allowlist, { getContact } as unknown as ContactBackend, ADMIN_USER_ID).handle(asChatInput);

        const reply = editReply.mock.calls[0]?.[0] as { embeds: EmbedBuilder[] };
        const embeds = reply.embeds.map(embed => embed.data);
        expect(embeds.map(embed => embed.fields?.length)).toEqual([...fieldsPerEmbed]);
        expect(embeds.flatMap(embed => embed.fields?.map(field => field.name))).toEqual(entries.slice(0, 250).map(({ personId }) => personId));
        expect(embeds[0]).toMatchObject({ title: 'Allowlist', description, color: GREEN });
        expect(embeds.slice(1).map(embed => [embed.title, embed.description])).toEqual(fieldsPerEmbed.slice(1).map(() => [undefined, undefined]));
        expect(embeds.at(-1)?.footer?.text).toBe(footer);
    });
});

describe('AllowlistCommandHandler - add', () => {
    test('rejects a missing person option as an invalid ID', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add');

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: expect.stringContaining('Invalid person ID format') });
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.objectContaining({ personIdStr: '' }));
        expect(allowlist.addPerson).not.toHaveBeenCalled();
    });
    test('reports invalid format when personId is not valid', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend } = createMockContactBackend(undefined);
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'INVALID ID!!!' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Invalid person ID format');
        expect(allowlist.addPerson).not.toHaveBeenCalled();
        expect(mockLogger.debug).toHaveBeenCalledTimes(1);
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), personIdStr: 'INVALID ID!!!', msg: 'Invalid personId format in /allowlist add' }));
    });

    test('reports contact not found when contactBackend returns undefined', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend } = createMockContactBackend(undefined);
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'alice' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('not found');
        expect(allowlist.addPerson).not.toHaveBeenCalled();
    });

    test('reports already allowlisted when isPersonAllowed returns true', async () => {
        const contact   = makeContact();
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: true });
        const { backend } = createMockContactBackend(contact);
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'alice' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('already on the allowlist');
        expect(allowlist.addPerson).not.toHaveBeenCalled();
    });

    test('calls addPerson and confirms when contact exists and not already allowlisted', async () => {
        const contact   = makeContact({ displayName: 'Alice Doe', identifiers: [{ platform: 'email' as const, value: 'alice@example.com' }] });
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: false });
        const { backend } = createMockContactBackend(contact);
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'alice' });

        await handler.handle(asChatInput);

        expect(allowlist.addPerson).toHaveBeenCalledTimes(1);
        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Alice Doe');
        expect(arg.content).toContain('allowlist');
    });

    test('calls addPerson with addedBy: discord-command', async () => {
        const contact   = makeContact();
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: false });
        const { backend } = createMockContactBackend(contact);
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'alice' });

        await handler.handle(asChatInput);

        const addPersonCall = (allowlist.addPerson as ReturnType<typeof mock>).mock.calls[0] as [string, { addedBy: string }];
        expect(addPersonCall[1].addedBy).toBe('discord-command');
    });

    test('replies with error message when addPerson throws', async () => {
        const contact   = makeContact();
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: false });
        (allowlist.addPerson as ReturnType<typeof mock>).mockRejectedValue(new Error('database failure'));
        const { backend } = createMockContactBackend(contact);
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'alice' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Failed to add');
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), personIdStr: 'alice', msg: 'Failed to add to allowlist' }));
    });

    test('rejects a whitespace-padded person option instead of trimming it into a valid ID', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend, getContact } = createMockContactBackend(makeContact());
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { person: ' alice ' });

        await handler.handle(asChatInput);

        expect(getContact).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith({ content: 'Invalid person ID format. Person IDs are lowercase with hyphens (e.g., alice-smith).' });
    });

    test('reports the exact identifier count in the add confirmation', async () => {
        const contact   = makeContact({ identifiers: [
            { platform: 'email',  value: 'alice@example.com' },
            { platform: 'discord', value: '12345' },
        ] });
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: false });
        const { backend } = createMockContactBackend(contact);
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'alice' });

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: 'Added Alice Doe to the allowlist (2 identifiers).' });
    });
});

describe('AllowlistCommandHandler - remove', () => {
    test('rejects a missing person option as an invalid ID', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'remove');

        await handler.handle(asChatInput);

        expect(editReply).toHaveBeenCalledWith({ content: expect.stringContaining('Invalid person ID format') });
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.objectContaining({ personIdStr: '' }));
        expect(allowlist.removePerson).not.toHaveBeenCalled();
    });

    test('reports invalid format when personId is not valid', async () => {
        const allowlist = createMockPersonAllowlist();
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'remove', { person: 'INVALID ID!!!' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Invalid person ID format');
        expect(allowlist.removePerson).not.toHaveBeenCalled();
        expect(mockLogger.debug).toHaveBeenCalledTimes(1);
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), personIdStr: 'INVALID ID!!!', msg: 'Invalid personId format in /allowlist remove' }));
    });

    test('rejects an uppercase person ID instead of lowercasing it', async () => {
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: true });
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'remove', { person: 'Alice' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Invalid person ID format');
        expect(allowlist.removePerson).not.toHaveBeenCalled();
    });

    test('reports not on allowlist when isPersonAllowed returns false', async () => {
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: false });
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'remove', { person: 'alice' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('not on the allowlist');
        expect(allowlist.removePerson).not.toHaveBeenCalled();
    });

    test('calls removePerson and confirms when person is on allowlist', async () => {
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: true });
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'remove', { person: 'alice' });

        await handler.handle(asChatInput);

        expect(allowlist.removePerson).toHaveBeenCalledTimes(1);
        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Removed');
    });

    test('calls removePerson with the personId derived from personIdStr', async () => {
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: true });
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput } = createMockInteraction(ADMIN_USER_ID, 'remove', { person: 'alice' });

        await handler.handle(asChatInput);

        const removePersonCall = (allowlist.removePerson as ReturnType<typeof mock>).mock.calls[0] as [PersonId];
        expect(removePersonCall[0]).toBe(createPersonId('alice'));
    });

    test('replies with error message when removePerson throws', async () => {
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: true });
        (allowlist.removePerson as ReturnType<typeof mock>).mockRejectedValue(new Error('database failure'));
        const { backend } = createMockContactBackend();
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const { asChatInput, editReply } = createMockInteraction(ADMIN_USER_ID, 'remove', { person: 'alice' });

        await handler.handle(asChatInput);

        const arg = editReply.mock.calls[0]?.[0] as { content: string };
        expect(arg.content).toContain('Failed to remove');
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), personIdStr: 'alice', msg: 'Failed to remove from allowlist' }));
    });
});

describe('AllowlistCommandHandler - completion boundaries', () => {
    test('waits for every public command response before reporting the command complete', async () => {
        const cases: {
            name:       string
            subcommand: string
            options?:   Record<string, string | null>
            arrange:    (allowlist: PersonAllowlist, getContact: ReturnType<typeof mock>) => void
        }[] = [
            { name: 'empty list', subcommand: 'list', arrange: () => {} },
            { name:       'populated list', subcommand: 'list', arrange:    (allowlist, getContact) => {
                const personId = createPersonId('alice');
                (allowlist.list as ReturnType<typeof mock>).mockResolvedValue([{ personId, addedAt: '2024-01-01T00:00:00Z', addedBy: 'discord-command' }]);
                getContact.mockResolvedValue(makeContact());
            } },
            { name:       'list failure', subcommand: 'list', arrange:    (allowlist) => {
                (allowlist.list as ReturnType<typeof mock>).mockRejectedValue(new Error('list failed'));
            } },
            { name: 'add invalid ID', subcommand: 'add', options: { person: 'INVALID ID' }, arrange: () => {} },
            { name: 'add missing contact', subcommand: 'add', options: { person: 'alice' }, arrange: () => {} },
            { name:       'add existing person', subcommand: 'add', options:    { person: 'alice' }, arrange:    (allowlist, getContact) => {
                (allowlist.isPersonAllowed as ReturnType<typeof mock>).mockReturnValue(true);
                getContact.mockResolvedValue(makeContact());
            } },
            { name:       'add success', subcommand: 'add', options:    { person: 'alice' }, arrange:    (_allowlist, getContact) => {
                getContact.mockResolvedValue(makeContact());
            } },
            { name:       'add failure', subcommand: 'add', options:    { person: 'alice' }, arrange:    (_allowlist, getContact) => {
                getContact.mockRejectedValue(new Error('read failed'));
            } },
            { name: 'remove invalid ID', subcommand: 'remove', options: { person: 'INVALID ID' }, arrange: () => {} },
            { name: 'remove absent person', subcommand: 'remove', options: { person: 'alice' }, arrange: () => {} },
            { name:       'remove success', subcommand: 'remove', options:    { person: 'alice' }, arrange:    (allowlist) => {
                (allowlist.isPersonAllowed as ReturnType<typeof mock>).mockReturnValue(true);
            } },
            { name:       'remove failure', subcommand: 'remove', options:    { person: 'alice' }, arrange:    (allowlist) => {
                (allowlist.isPersonAllowed as ReturnType<typeof mock>).mockReturnValue(true);
                (allowlist.removePerson as ReturnType<typeof mock>).mockRejectedValue(new Error('remove failed'));
            } },
        ];

        await Promise.all(cases.map(async (entry) => {
            const allowlist = createMockPersonAllowlist();
            const { backend, getContact } = createMockContactBackend();
            entry.arrange(allowlist, getContact);
            const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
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
            } finally {
                replyGate.resolve();
                await completion;
            }
        }));
    });

    test('waits for allowlist writes before publishing their success responses', async () => {
        const addGate = controlledPromise<void>();
        const removeGate = controlledPromise<void>();
        const allowlist = createMockPersonAllowlist({ isPersonAllowed: false });
        (allowlist.addPerson as ReturnType<typeof mock>).mockImplementation(() => {
            addGate.start();
            return addGate.promise;
        });
        const { backend, getContact } = createMockContactBackend();
        getContact.mockResolvedValue(makeContact());
        const handler = new AllowlistCommandHandler(allowlist, backend, ADMIN_USER_ID);
        const addInteraction = createMockInteraction(ADMIN_USER_ID, 'add', { person: 'alice' });

        const addCompletion = handler.handle(addInteraction.asChatInput);
        try {
            await addGate.started;
            expect(addInteraction.editReply).not.toHaveBeenCalled();
        } finally {
            addGate.resolve();
            await addCompletion;
        }

        (allowlist.isPersonAllowed as ReturnType<typeof mock>).mockReturnValue(true);
        (allowlist.removePerson as ReturnType<typeof mock>).mockImplementation(() => {
            removeGate.start();
            return removeGate.promise;
        });
        const removeInteraction = createMockInteraction(ADMIN_USER_ID, 'remove', { person: 'alice' });
        const removeCompletion = handler.handle(removeInteraction.asChatInput);
        try {
            await removeGate.started;
            expect(removeInteraction.editReply).not.toHaveBeenCalled();
        } finally {
            removeGate.resolve();
            await removeCompletion;
        }
    });
});
