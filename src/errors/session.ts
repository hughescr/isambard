/** Error for the long-lived Agent SDK sessions. */
import { IsambardError } from './base';
import { ErrorCode } from './codes';

/** Says why the conductor could not take, run or finish work. Its message is the conductor's own text, never a reason that the SDK gave. */
export class SessionError extends IsambardError {
    constructor(message: string, context?: Record<string, unknown>) {
        super(message, ErrorCode.SESSION_ERROR, context);
        this.name = 'SessionError';
    }
}
