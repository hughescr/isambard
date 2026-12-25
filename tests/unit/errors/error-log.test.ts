/** Which errors the log may show in full, and what it holds of a caught value that is no error (#276). */
import { describe, expect, mock, test } from 'bun:test';
import { get } from 'lodash-es';
import { mockLogger, mockSetTrustedErrorClasses } from '../../setup';
import { IsambardError, showErrorTextsOnlyOf, type ErrorLog } from '@/errors';
import { caughtForLog } from '@/errors/error-log';

const REQUEST = { request: { headers: { authorization: 'Bearer secret' } }, body: 'Dear Alice' };

/** A log that keeps what reaches the logger, after {@link showErrorTextsOnlyOf}. */
function restrictedLog() {
    const received: unknown[][] = [];
    const steps: string[] = [];
    const record = (level: string) => (...args: unknown[]): void => {
        steps.push(level);
        received.push(args);
    };
    const log = {
        logger:                 { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') },
        setTrustedErrorClasses: mock(() => { steps.push('strict'); }),
    };
    showErrorTextsOnlyOf([IsambardError], log as unknown as ErrorLog);
    return { ...log, received, steps };
}

describe('caughtForLog', () => {
    test('is an error itself, and only the type of anything else', () => {
        const error = new TypeError('text');

        expect(caughtForLog(error)).toBe(error);
        expect(caughtForLog('Dear Alice')).toBe('[non-Error string]');
        expect(caughtForLog(REQUEST)).toBe('[non-Error object]');
        expect(caughtForLog(undefined)).toBe('[non-Error undefined]');
    });
});

describe('showErrorTextsOnlyOf', () => {
    test('turns on the strict form with the given classes', () => {
        const { setTrustedErrorClasses, steps } = restrictedLog();

        expect(setTrustedErrorClasses.mock.calls as unknown[]).toEqual([[[IsambardError]]]);
        expect(steps).toEqual(['strict']);
    });

    test.each(['debug', 'info', 'warn', 'error'] as const)('%s shows only the type of a caught value that is not an error', (level) => {
        const { logger, received, steps } = restrictedLog();

        logger[level]({ error: REQUEST, uid: 7 }, 'Own words');
        logger[level]('Own words', { err: 'Dear Alice' });

        expect(steps).toEqual(['strict', level, level]);
        expect(received).toEqual([
            [{ error: '[non-Error object]', uid: 7 }, 'Own words'],
            ['Own words', { err: '[non-Error string]' }],
        ]);
    });

    test('also inside lists and objects', () => {
        const { logger, received } = restrictedLog();

        logger.warn({ failedEmojis: [{ emoji: 'ok', error: 'Dear Alice' }], step: { err: REQUEST } });

        expect(received).toEqual([[{ failedEmojis: [{ emoji: 'ok', error: '[non-Error string]' }], step: { err: '[non-Error object]' } }]]);
    });

    test('errors and other objects with a class reach the logger as they are', () => {
        const { logger, received } = restrictedLog();
        const error = new RangeError('text');
        const when = new Date(0);

        logger.warn({ error, when, failures: [{ err: error }] });

        expect(received).toHaveLength(1);
        expect(received[0]).toHaveLength(1);
        for(const [path, value] of new Map<string, unknown>([['error', error], ['when', when], ['failures.0.err', error]])) {
            expect<unknown>(get(received, `0.0.${path}`)).toBe(value);
        }
    });

    test('an absent error stays absent, and a text under another key stays', () => {
        const { logger, received } = restrictedLog();

        logger.warn({ error: undefined, err: null, reason: 'timed out' });

        expect(received).toStrictEqual([[{ error: undefined, err: null, reason: 'timed out' }]]);
    });

    test('the caller keeps its own objects unchanged', () => {
        const { logger } = restrictedLog();
        const entry = { error: 'Dear Alice' };

        logger.warn(entry);

        expect(entry).toEqual({ error: 'Dear Alice' });
    });

    test('is about the logger of the process unless another is given', () => {
        const { debug, info, warn, error } = mockLogger;
        mockSetTrustedErrorClasses.mockClear();
        warn.mockClear();
        try {
            showErrorTextsOnlyOf([IsambardError]);
            mockLogger.warn({ error: REQUEST });
        } finally {
            Object.assign(mockLogger, { debug, info, warn, error });
        }

        expect(mockSetTrustedErrorClasses.mock.calls).toEqual([[[IsambardError]]]);
        expect(warn.mock.calls).toEqual([[{ error: '[non-Error object]' }]]);
    });
});
