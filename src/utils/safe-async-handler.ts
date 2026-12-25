/**
 * Minimal logger interface required by safeAsyncHandler.
 * Compatible with Pick<Logger, 'error'> but usable with test mocks.
 */
export interface SafeAsyncLogger {
    error: (message: string, meta: { error: unknown }) => unknown
}

/**
 * Wraps an async handler for an event emitter (process.on, client.on), which would leave its rejection
 * unhandled: the rejection is logged instead.
 *
 * @param context - The text of the log line, which says whose handler failed (e.g. 'SIGINT handler')
 */
export function safeAsyncHandler<TArgs extends unknown[]>(
    handler: (...args: TArgs) => Promise<void>,
    logger: SafeAsyncLogger,
    context = 'Unhandled error in an event handler'
): (...args: TArgs) => void {
    return (...args: TArgs): void => {
        void handler(...args).catch((error: unknown) => {
            logger.error(context, { error });
        });
    };
}
