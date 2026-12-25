/**
 * The approval cards of Bluesky and email with an admin who clicks on them (#309): the real cards,
 * click handlers, approval operations and card gate on the real store. Only Discord, the mailbox,
 * the allowlist flow and Izzy are fake.
 *
 * Each fake call takes a while and is noted in `events` when it ends, with what was recorded by
 * then and whether the clicked card was held on the gate. So a step that does not wait for the
 * one before it changes the order or the notes, and a step that nothing waits for is missing.
 *
 * @module tests/helpers/approval-desk
 */
import type { Database } from 'bun:sqlite';
import type { APIActionRowComponent, APIComponentInMessageActionRow, APIEmbed, ButtonInteraction, ModalSubmitInteraction, StringSelectMenuInteraction } from 'discord.js';
import { mockLogger } from '../setup';
import { inspectCardEditGate } from './card-edit-gate';
import type { NotifyParams } from '@/agent';
import { BskyApprovalRequestBackend, BskyOutboundApprovals, BskyRejectionBackend, type BskyApprovalRequest } from '@/integrations/bsky';
import { BskyApprovalInteractionAdapter } from '@/integrations/discord/approvals/bsky-adapter';
import { buildBskyApprovalEmbed } from '@/integrations/discord/approvals/bsky-embeds';
import { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { EmailApprovalInteractionAdapter } from '@/integrations/discord/approvals/email-adapter';
import { buildEmailApprovalCard } from '@/integrations/discord/approvals/email-approval-card';
import { buildDraftSummary, EmailOutboundApprovals, type WildDuckMessage } from '@/integrations/email';
import { ApprovedOutboundActionBackend } from '@/services';
import { appendDeliveryCode } from '@/utils';

export const CARD_CHANNEL = '900';
/** The id of a posted card, and of a second copy of it. */
export const CARD_ID = '901';
export const COPY_ID = '902';
/** The content of a new card: only the invisible code that proves to a replay that it was posted. */
export const DELIVERY_CODE = appendDeliveryCode('', 'iz0');

/** What fails, and with which error, until it is removed. */
interface Faults {
    deferUpdate?: Error
    editReply?:   Error
    followUp?:    Error
    showModal?:   Error
    /** A fresh read of the clicked card. */
    fetch?:       Error
    readDraft?:   Error
    markDraft?:   Error
    notify?:      Error
    /** The activity log: `log` throws at once, `logLater` rejects. */
    log?:         Error
    logLater?:    Error
}

/** A message as Discord has it. */
interface Shown {
    content:    string
    embeds:     APIEmbed[]
    components: APIActionRowComponent<APIComponentInMessageActionRow>[]
}

interface Modal {
    title:      string
    custom_id:  string
    components: { label: string, component: { custom_id: string, required?: boolean } }[]
}

/** The last step of a decision: the click, or the submitted form or menu, that decides. */
export type Act = () => Promise<void>;

export interface Card {
    id:       string
    shown:    Shown
    /** Post the card once more, as a replay after a crash can do. */
    copy:     () => Card
    /** The click on the button with this label, which is looked up now and clicked later. */
    button:   (label: string) => Act
    /** Click Reject; resolves the submission of the form that then opens. */
    openForm: (reason?: string) => Promise<Act>
    /** The choice of these recipients in the menu that the card shows now. */
    choice:   (recipients: string[]) => Act
    /** An interaction with any custom id. */
    press:    (customId: string) => Promise<void>
    submit:   (customId: string, fields?: Record<string, string>, message?: null) => Promise<void>
    choose:   (customId: string, recipients: string[]) => Promise<void>
}

/** Takes this many promise steps, as an answer from outside does. Which of two answers comes first depends on the number, so it stays counted. */
export async function settle(turns = 10): Promise<void> {
    // ast-grep-ignore: no-test-counted-wait -- the number of steps decides which of two answers comes first
    for(let turn = 0; turn < turns; turn++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

function entries(level: 'info' | 'warn' | 'error'): unknown[] {
    return mockLogger[level].mock.calls.map(([entry]) => entry);
}

/** Everything that the test logged. */
export function logged(): Record<'info' | 'warn' | 'error', unknown[]> {
    return { info: entries('info'), warn: entries('warn'), error: entries('error') };
}

/** What Discord makes of the builders in a payload. */
function wire<T>(payload: unknown): T {
    // eslint-disable-next-line unicorn/prefer-structured-clone -- the builders become plain data only through their toJSON
    return JSON.parse(JSON.stringify(payload)) as T;
}

/** Notes which keys were taken, in order. */
class ObservedGate extends ApprovalCardEditGate {
    readonly taken: string[] = [];

    override async acquire(key: string): Promise<() => void> {
        this.taken.push(key);
        return super.acquire(key);
    }
}

/** Open a desk on `db`, which it empties: the tests of a file share one, since making it takes longer than a test. */
export function openDesk(db: Database) {
    db.run('DROP TRIGGER IF EXISTS refuse');
    db.run('DELETE FROM approved_actions');
    db.run('DELETE FROM bsky_approval_requests');
    db.run('DELETE FROM bsky_rejections');
    const gate = new ObservedGate();
    const actions = new ApprovedOutboundActionBackend(db);
    const requests = new BskyApprovalRequestBackend(db);
    const rejections = new BskyRejectionBackend(db);
    const drafts = new Map<number, WildDuckMessage>();
    const faults: Faults = {};
    const events: string[] = [];
    const reads: string[] = [];
    const replies: unknown[] = [];
    const forms: Modal[] = [];
    const notices: NotifyParams[] = [];
    const interactions = new Set<unknown>();
    let clicked = '';

    const decided = db.query<{ approved: number, rejected: number }, []>(
        'SELECT EXISTS(SELECT 1 FROM approved_actions) AS approved, EXISTS(SELECT 1 FROM bsky_rejections) AS rejected'
    );

    function rejectedDrafts(): WildDuckMessage[] {
        return [...drafts.values()].filter(({ metaData }) => metaData?.rejectedAt !== undefined);
    }

    function isHeld(): string {
        return inspectCardEditGate(gate).pendingEdit(clicked) === undefined ? 'free' : 'held';
    }

    function note(event: string): void {
        const { approved, rejected } = decided.get()!;
        const decision = rejected || rejectedDrafts().some(({ flags }) => flags !== undefined) ? 'rejected' : 'open';
        events.push(`${event} (${approved ? 'approved' : decision}, ${isHeld()})`);
    }

    function failOn(name: keyof Faults): void {
        if(faults[name] !== undefined) {
            throw faults[name];
        }
    }

    /** A call to Discord with this effect. */
    function call(name: 'deferUpdate' | 'editReply' | 'followUp' | 'showModal', effect: (payload: unknown) => void = () => undefined) {
        return async (payload?: unknown): Promise<object> => {
            await settle();
            note(name);
            failOn(name);
            effect(payload);
            return {};
        };
    }

    const mailbox = {
        getMessage: async (_folder: string, uid: number): Promise<WildDuckMessage | null> => {
            reads.push(`draft ${uid}`);
            await settle();
            failOn('readDraft');
            return structuredClone(drafts.get(uid) ?? null);
        },
        updateMessageMetadata: async (_folder: string, uid: number, metaData: Record<string, unknown>): Promise<void> => {
            await settle();
            failOn('markDraft');
            drafts.set(uid, { ...drafts.get(uid)!, metaData });
        },
        updateMessageFlags: async (_folder: string, uid: number, { addFlags }: { addFlags?: string[] }): Promise<void> => {
            await settle(20); // Slower than an edit of the card, which has to wait for it.
            drafts.set(uid, { ...drafts.get(uid)!, flags: addFlags });
        },
    };

    const izzy = {
        notify(notice: NotifyParams): boolean {
            note('notify');
            notices.push(notice);
            failOn('notify');
            return false; // Izzy cannot take it now; a decision does not depend on that.
        },
        activityLogger: {
            log(): Promise<void> {
                failOn('log');
                return faults.logLater === undefined ? Promise.resolve() : Promise.reject(faults.logLater);
            },
        },
    };

    const allowlist = {
        startFromApproval: async (interaction: unknown, platform: string, person: string): Promise<{ allowlistSuffix: string }> => {
            if(!interactions.has(interaction)) {
                throw new Error('The allowlist flow must answer the interaction that asked for it');
            }
            await settle();
            note(`allowlist ${platform} ${person}`);
            return { allowlistSuffix: '' };
        },
    };

    const bsky = new BskyApprovalInteractionAdapter({
        approvals: new BskyOutboundApprovals({ requests, actionWriter: actions, rejectionBackend: rejections, ...izzy }),
        allowlist,
        cardEdits: gate,
    });
    const email = new EmailApprovalInteractionAdapter({
        approvals: new EmailOutboundApprovals({ wildDuckClient: mailbox, actionWriter: actions, actionReader: actions, draftLocks: gate, ...izzy }),
        allowlist,
        cardEdits: gate,
    });

    function post(id: string, handler: typeof bsky | typeof email, shown: Shown, messageId = CARD_ID): Card {
        /** The card as discord.js hands it out, with the custom ids where it puts them. */
        const view = () => ({
            id:         messageId,
            channelId:  CARD_CHANNEL,
            content:    shown.content,
            embeds:     structuredClone(shown.embeds),
            components: shown.components.map(row => ({ components: row.components.map(control => ({ customId: 'custom_id' in control ? control.custom_id : undefined })) })),
        });

        /** An interaction with the card; its own copy of the card does not change any more. */
        function interactionWith(customId: string, more: object = {}): unknown {
            clicked = messageId;
            const cached = view();
            const interaction = {
                customId,
                message: {
                    ...cached,
                    fetch: async (force: boolean) => {
                        reads.push(`card (${isHeld()})`);
                        await settle();
                        failOn('fetch');
                        return force ? view() : cached;
                    },
                },
                deferUpdate: call('deferUpdate'),
                editReply:   call('editReply', (payload) => {
                    Object.assign(shown, wire<Partial<Shown>>(payload));
                }),
                followUp: call('followUp', (payload) => {
                    replies.push(payload);
                }),
                showModal: call('showModal', (payload) => {
                    forms.push(wire<Modal>(payload));
                }),
                ...more,
            };
            interactions.add(interaction);
            return interaction;
        }

        // Boundary casts below: the interactions have only what the handlers use.
        const card: Card = {
            id,
            shown,
            copy: () => post(id, handler, structuredClone(shown), COPY_ID),
            button(label) {
                const buttons = shown.components.flatMap(row => row.components);
                const button = buttons.find(control => 'label' in control && control.label === label) as { custom_id: string };
                return async () => card.press(button.custom_id);
            },
            async openForm(reason = 'Off topic') {
                await card.button('Reject')();
                const form = forms.at(-1)!;
                return async () => card.submit(form.custom_id, { [form.components[0].component.custom_id]: reason });
            },
            choice(recipients) {
                const [{ components: [menu] }] = shown.components as { components: { custom_id: string }[] }[];
                return async () => card.choose(menu.custom_id, recipients);
            },
            press:  async customId => handler.handleButton(interactionWith(customId) as ButtonInteraction),
            submit: async (customId, fields = {}, message = undefined) => handler.handleModalSubmit(interactionWith(customId, {
                fields: { getTextInputValue: (field: string) => fields[field] },
                ...(message === null ? { message } : {}),
            }) as ModalSubmitInteraction),
            choose: async (customId, recipients) => email.handleSelectMenu(interactionWith(customId, { values: recipients }) as StringSelectMenuInteraction),
        };
        return card;
    }

    return {
        gate, drafts, faults, events, reads, replies, forms, notices,

        /** Store the request and post its card. */
        postBsky(request: BskyApprovalRequest): Card {
            const id = requests.create(request);
            const { embed, actionRow } = buildBskyApprovalEmbed(id, request);
            return post(id, bsky, wire({ content: DELIVERY_CODE, embeds: [embed], components: [actionRow] }));
        },

        /** Store the draft and post its card. */
        postEmail(changes: Partial<WildDuckMessage> = {}): Card {
            const draft: WildDuckMessage = {
                id:        42,
                draft:     true,
                messageId: '<draft@example.com>',
                date:      '2026-09-23T11:59:00.000Z',
                to:        [{ address: 'to@example.com' }],
                cc:        [{ address: 'cc@example.com' }],
                metaData:  { keep: 'me' },
                ...changes,
            };
            drafts.set(draft.id, draft);
            return post(String(draft.id), email, wire({ content: DELIVERY_CODE, ...buildEmailApprovalCard({ uid: draft.id, summary: buildDraftSummary(draft), state: 'pending' }) }));
        },

        /** Forget what happened until now, before the click that a test is about. */
        forget(): void {
            events.length = 0;
            reads.length = 0;
            gate.taken.length = 0;
        },

        /** Make every new row of this table fail, until {@link repair}. */
        failWrites(table: 'approved_actions' | 'bsky_rejections'): void {
            db.run(`CREATE TRIGGER refuse BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
        },

        repair(): void {
            db.run('DROP TRIGGER IF EXISTS refuse');
            for(const name of Object.keys(faults) as (keyof Faults)[]) {
                delete faults[name];
            }
        },

        /** Every decision that is stored: approved actions, rejected Bluesky requests and rejected drafts. */
        async recorded(): Promise<{ approved: unknown[], rejected: unknown[] }> {
            const { actions: approved } = await actions.listAll();
            return {
                approved,
                rejected: [...await rejections.listRejections(), ...rejectedDrafts().map(({ id, metaData, flags }) => ({ id, metaData, flags }))],
            };
        },
    };
}

export type Desk = ReturnType<typeof openDesk>;
