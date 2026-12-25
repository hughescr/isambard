/** Error for the long-lived Agent SDK sessions. */
import { IsambardError } from './base';

/** Says why the conductor could not take, run or finish work. Its message is the conductor's own text, never a reason that the SDK gave. */
export class SessionError extends IsambardError {}
