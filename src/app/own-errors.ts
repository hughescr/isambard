import type { ErrorClass } from '@hughescr/logger';
import { DeadlineExceededError } from './runtime';
import { IsambardError, showErrorTextsOnlyOf, type ErrorLog } from '@/errors';
import { DirectSendsStoppedError } from '@/integrations/discord';
import { OutboxDiscardRequestedError, OutboxSendRefusedError, OutboxVerificationPendingError } from '@/services';

/** The base classes of the errors whose messages Isambard writes itself, without text of other software. */
export const OWN_ERROR_CLASSES: readonly ErrorClass[] = [
    IsambardError,
    DeadlineExceededError,
    DirectSendsStoppedError,
    OutboxDiscardRequestedError,
    OutboxSendRefusedError,
    OutboxVerificationPendingError,
];

/** {@link showErrorTextsOnlyOf} for the application: it shows the texts of {@link OWN_ERROR_CLASSES}. */
export function logOnlyOwnErrorTexts(log?: ErrorLog): void {
    showErrorTextsOnlyOf(OWN_ERROR_CLASSES, log);
}
