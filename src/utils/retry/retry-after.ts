/**
 * When a server whose refusal carried this `Retry-After` header takes requests again, in epoch
 * milliseconds. The header is a whole number of seconds from `now` or an HTTP date; undefined when
 * it is absent (null) or neither.
 */
export function retryAfterDeadline(value: string | null, now: number): number | undefined {
    // An absent header becomes the text "null", which is neither a number nor a date.
    const text = String(value);
    const deadline = /^\d+$/u.test(text) ? now + (Number(text) * 1000) : Date.parse(text);
    return Number.isNaN(deadline) ? undefined : deadline;
}
