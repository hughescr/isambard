import { describe, test, expect, mock } from 'bun:test';
import { flushMicrotasks } from '../../../helpers/event-loop';
import type { ApprovedOutboundAction } from '@/services/approved-outbound-action/types';
import { createWakingActionWriter } from '@/services/approved-outbound-action/waking-writer';

const ACTION: ApprovedOutboundAction = {
    id:           'aaaaaaaa-1111-4222-8333-444444444444',
    state:        'approved',
    type:         'email_send',
    params:       { uid: 42 },
    approvalCard: { channelId: 'ch-1', messageId: 'msg-1' },
    createdAt:    '2026-09-24T12:00:00.000Z',
    updatedAt:    '2026-09-24T12:00:00.000Z',
};
const takeAction = (): ApprovedOutboundAction => ACTION;

type Writer = Parameters<typeof createWakingActionWriter>[0];

/** A writer of which only `method` may be used, with `record` behind it. */
function writerWith(method: keyof Writer, record: (...args: unknown[]) => Promise<unknown>): Writer {
    const unused = async (): Promise<never> => {
        throw new Error('the other method was called');
    };
    return { create: unused, createFrom: unused, [method]: record };
}

describe.each([
    { method: 'create', call: async (writer: Writer) => writer.create(ACTION), argument: ACTION, recorded: true, refused: false },
    { method: 'createFrom', call: async (writer: Writer) => writer.createFrom(takeAction), argument: takeAction, recorded: ACTION, refused: undefined },
] as const)('createWakingActionWriter: $method', ({ method, call, argument, recorded, refused }) => {
    test('wakes once after the underlying write has recorded the action, and resolves its result', async () => {
        const write = Promise.withResolvers<unknown>();
        const wake = mock((): void => undefined);

        const pending = call(createWakingActionWriter(writerWith(method, () => write.promise), wake));
        flushMicrotasks();
        expect(wake).not.toHaveBeenCalled();

        write.resolve(recorded);
        expect<unknown>(await pending).toBe(recorded);
        expect(wake).toHaveBeenCalledTimes(1);
    });

    test('does not wake when nothing was recorded', async () => {
        const wake = mock((): void => undefined);

        expect<unknown>(await call(createWakingActionWriter(writerWith(method, async () => refused), wake))).toBe(refused);
        expect(wake).not.toHaveBeenCalled();
    });

    test('propagates a failed write without waking', async () => {
        const wake = mock((): void => undefined);
        const writer = writerWith(method, async () => {
            throw new Error('put failed');
        });

        await expect(call(createWakingActionWriter(writer, wake))).rejects.toThrow('put failed');
        expect(wake).not.toHaveBeenCalled();
    });

    test('passes its argument through unchanged', async () => {
        const record = mock(async (..._args: unknown[]): Promise<unknown> => recorded);

        await call(createWakingActionWriter(writerWith(method, record), () => undefined));

        expect(record.mock.calls).toEqual([[argument]]);
    });
});
