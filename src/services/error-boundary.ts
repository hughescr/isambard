/**
 * Process-level error boundary handlers.
 */

/**
 * Logger interface required by registerErrorBoundaries.
 * Matches the shape of the project-wide logger.
 */
export interface ErrorBoundaryLogger {
    error: (obj: object, msg: string) => void
}

/**
 * Result returned by registerErrorBoundaries, allowing the caller to
 * remove the handlers (e.g., during test teardown).
 */
export interface ErrorBoundaryRegistration {
    /** Remove both process handlers registered by registerErrorBoundaries. */
    unregister: () => void
}

/**
 * Logs every unhandled rejection and uncaught exception of the process. After an uncaught exception
 * the process exits with 1. After an unhandled rejection it goes on running: without this handler the
 * runtime would end it.
 */
export function registerErrorBoundaries(boundaryLogger: ErrorBoundaryLogger): ErrorBoundaryRegistration {
    const rejectionHandler = (reason: unknown, _promise: Promise<unknown>): void => {
        boundaryLogger.error(
            { error: reason },
            'unhandledRejection: a Promise was rejected without a rejection handler'
        );
    };

    const exceptionHandler = (err: Error): void => {
        boundaryLogger.error(
            { err },
            'uncaughtException: an uncaught synchronous exception was thrown'
        );
        // Exit with failure code after logging — uncaughtException means the process
        // is in an indeterminate state and cannot continue safely.
        // eslint-disable-next-line n-js/no-process-exit, unicorn/no-process-exit -- uncaughtException leaves the process in an indeterminate state; exit is mandatory
        process.exit(1);
    };

    process.on('unhandledRejection', rejectionHandler);
    process.on('uncaughtException', exceptionHandler);

    return {
        unregister: () => {
            process.removeListener('unhandledRejection', rejectionHandler);
            process.removeListener('uncaughtException', exceptionHandler);
        },
    };
}
