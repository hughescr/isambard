/**
 * Base class of Isambard's own errors. The class says what kind of failure it is: `name` is the name
 * of the class, so a subclass does not set it. The log prints the message and the `context`.
 */
export class IsambardError extends Error {
    public readonly context?: Record<string, unknown>;

    /**
     * @param message - Isambard's own words, without text of other software
     * @param context - The data of this failure, which the log shows
     * @param options - The `cause`, if another error is behind this one
     */
    constructor(message: string, context?: Record<string, unknown>, options?: ErrorOptions) {
        super(message, options);
        this.context = context;
        this.name = new.target.name;

        // Maintain proper stack trace for where our error was thrown (only available on V8)
        const errorWithOptionalCapture: { captureStackTrace?: typeof Error.captureStackTrace } = Error;
        if(errorWithOptionalCapture.captureStackTrace) {
            errorWithOptionalCapture.captureStackTrace(this, this.constructor);
        }
    }
}

/**
 * Error thrown when an invariant that should always hold is violated.
 * These guards exist to catch bugs that should be unreachable in correct code;
 * if thrown, it indicates a logic error in the calling code.
 *
 * @example
 * // After a length check guarantees arr is non-empty, noUncheckedIndexedAccess
 * // forces an explicit guard — use this error to mark it as unreachable:
 * if (arr[0] === undefined) throw new InvariantViolationError('loadFoo', 'arr[0] undefined despite non-empty length guard');
 */
export class InvariantViolationError extends IsambardError {
    declare public readonly context: { location: string, invariant: string };

    constructor(location: string, invariant: string) {
        super(`Invariant violated in ${location}: ${invariant}`, { location, invariant });
    }
}

/** A step of the application's shutdown failed (the `cause`), or several did (`failures` in the context). */
export class ShutdownError extends IsambardError {}
