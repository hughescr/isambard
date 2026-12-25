/**
 * What an error of Isambard's own says, and to whom.
 *
 * The log prints the message and the fields of Isambard's own errors, so these must not hold text of
 * other software (#276): the text of a caught error, a response body, the output of a program, a
 * private URL, a calendar's name. A tool result or a Discord message may show such text, and it
 * often says what to do. So it is kept outside the error, where the logger cannot find it.
 */

const readerTexts = new WeakMap<Error, string>();

/**
 * Gives `error` a fuller text than its message, for {@link readerText}.
 *
 * @param error - The error whose own message leaves the text of other software out
 * @param text - The text with everything in it
 * @returns `error` itself
 */
export function withReaderText<E extends Error>(error: E, text: string): E {
    readerTexts.set(error, text);
    return error;
}

/**
 * What to show a person or Izzy about a caught error: its fuller text if it has one, else its
 * message. Never log this; pass the error itself to the logger.
 */
export function readerText(error: unknown): string {
    return error instanceof Error ? readerTexts.get(error) ?? error.message : String(error);
}

/**
 * What `String(error)` gives, but with the fuller text of {@link readerText}: for a script that
 * prints an error on the terminal. Never log this either.
 */
export function readerString(error: unknown): string {
    const text = error instanceof Error ? readerTexts.get(error) : undefined;
    return text === undefined ? String(error) : `${(error as Error).name}: ${text}`;
}

/**
 * Records the failure behind `error`. The log shows the name, the code and the status of a cause
 * that comes from other software, never its text.
 *
 * @returns `error` itself
 */
export function withCause<E extends Error>(error: E, cause: unknown): E {
    error.cause = cause;
    return error;
}
