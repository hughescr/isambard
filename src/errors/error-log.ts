import { logger, setTrustedErrorClasses, type ErrorClass, type Logger } from '@hughescr/logger';
import { cloneDeepWith, isArray, isObject, isPlainObject } from 'lodash-es';

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;

/** The parts of `@hughescr/logger` that {@link showErrorTextsOnlyOf} sets up. */
export interface ErrorLog {
    logger:                 Pick<Logger, typeof LEVELS[number]>
    setTrustedErrorClasses: (classes: readonly ErrorClass[]) => void
}

const processLog = (): ErrorLog => ({ logger, setTrustedErrorClasses });

/**
 * A caught value as the log may hold it: an error as it is, because the logger then takes its private
 * text out, and any other value as its type only, because the logger prints it whole (a request with
 * its headers, say).
 */
export function caughtForLog(caught: unknown): unknown {
    return caught instanceof Error ? caught : `[non-Error ${typeof caught}]`;
}

/** For lodash's `cloneDeepWith`: undefined means that it copies the value itself. */
function hideCaughtValue(value: unknown, key?: number | string): unknown {
    if((key === 'error' || key === 'err') && value !== undefined && value !== null) {
        return caughtForLog(value);
    }
    return isObject(value) && !isPlainObject(value) && !isArray(value) ? value : undefined;
}

/**
 * From now on the log shows the message and the fields only of errors of `classes`, and just the
 * name, the code and the status of any other error, whose text can hold private data (#276). A
 * caught value is logged under the key `error` or `err`; if it is not an error at all, the log shows
 * its type ({@link caughtForLog}). So a log line must not use these keys for a text of its own.
 * Call this once, before the first log line.
 */
export function showErrorTextsOnlyOf(classes: readonly ErrorClass[], log: ErrorLog = processLog()): void {
    log.setTrustedErrorClasses(classes);
    for(const level of LEVELS) {
        const write = log.logger[level].bind(log.logger);
        log.logger[level] = (...args: unknown[]) => write(...cloneDeepWith(args, hideCaughtValue) as unknown[]);
    }
}
