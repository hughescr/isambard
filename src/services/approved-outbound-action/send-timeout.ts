import { raceDeadline } from '@/utils';

/**
 * Wait for an external send for at most `timeoutMs`. Resolves `'sent'` when the send resolves
 * first, rejects with the send's own error when it rejects first, and resolves `'timed-out'`
 * when the deadline passes first (see {@link raceDeadline}).
 *
 * After a timeout the remote service may still have applied the send, so the caller must treat
 * the outcome as unknown.
 */
export async function raceSendTimeout(send: Promise<void>, timeoutMs: number, onTimeout?: () => void): Promise<'sent' | 'timed-out'> {
    return await raceDeadline(send, timeoutMs, onTimeout) === undefined ? 'timed-out' : 'sent';
}
