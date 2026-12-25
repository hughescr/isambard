import { isTemporaryHttpStatus, type ErrorClassification } from '@/utils';

const NETWORK_ERROR_CODES = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'];

/**
 * Whether the conductor may submit a failed turn again: `transient` for yes, `permanent` for no.
 * It may after a rate limit, a server error, or a network failure, which the SDK names only in the
 * text. The parameter is what `resultFrameToError` makes of a result frame. A frame never says how
 * long to wait, so the conductor's own backoff decides that.
 */
export function classifyClaudeError({ message, status }: { message: string, status?: number }): ErrorClassification {
    const mayRepeat = isTemporaryHttpStatus(status) || NETWORK_ERROR_CODES.some(code => message.includes(code));
    return { category: mayRepeat ? 'transient' : 'permanent', message };
}
