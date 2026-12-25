/**
 * What the real logger prints, set up as the application sets up its own (#276).
 *
 * `tests/setup.ts` replaces `@hughescr/logger` for every test, and what a spy on that mock receives
 * does not show what the log would hold. This helper loads a second copy of the real package.
 */
import type * as LoggerPackage from '@hughescr/logger';
import { mockLogger } from '../setup';
import { logOnlyOwnErrorTexts } from '@/app/own-errors';

type Level = 'debug' | 'info' | 'warn' | 'error';

// The query makes it a module of its own, which the mock of the package does not replace.
const REAL_LOGGER = '../../node_modules/@hughescr/logger/src/index.ts?real';
// ast-grep-ignore: no-test-dynamic-await-import -- tsc cannot resolve a static import whose path has a query, and without the query Bun gives the mock of tests/setup.ts.
const { logger, setTrustedErrorClasses } = await import(REAL_LOGGER) as typeof LoggerPackage;

logOnlyOwnErrorTexts({ logger, setTrustedErrorClasses });

const printed: string[] = [];

function capture(entry: Record<symbol, string>, next: () => void): void {
    printed.push(entry[Symbol.for('message')]);
    next();
}

for(const transport of logger.transports) {
    transport.log = capture;
}

/** The line, without its time, that the log gets for `logger[level](...args)`. */
export function printedLine(level: Level, ...args: unknown[]): string {
    printed.length = 0;
    logger[level](...args);
    return printed.join('\n').replace(/^\[[^\]]*\] /, '');
}

/** What the log holds of an error that is passed to it as `{ error }`. */
export function printedError(error: unknown): unknown {
    return (JSON.parse(printedLine('error', { error }).replace('[ERROR] ', '')) as { error: unknown }).error;
}

/** The lines that the log gets for every call which the mock logger has received at `level`. */
export function printedCalls(level: Level): string[] {
    return mockLogger[level].mock.calls.map(args => printedLine(level, ...args));
}
