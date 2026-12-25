import { InvariantViolationError } from '@/errors';

/**
 * For the `default` branch of a switch over a union: a member without a case is a compile error. It
 * throws when a value that the types exclude arrives at run time.
 *
 * @param message - Defaults to `Unexpected value: ` and the value as a string.
 */
export function assertNever(x: never, message?: string): never {
    const msg = message ?? `Unexpected value: ${String(x)}`;
    return failInvariant('assertNever', msg);
}

/** Throw a typed error when an internal invariant is broken. */
export function failInvariant(operation: string, message: string): never {
    throw new InvariantViolationError(operation, message);
}
