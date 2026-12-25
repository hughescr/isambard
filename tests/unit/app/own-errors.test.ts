/**
 * The classes of errors whose texts the log shows in full (#276), proved on what the real logger
 * prints: the message of an own error, only the name, the code and the status of any other, and only
 * the type of a caught value that is not an error.
 */
import { describe, expect, mock, test } from 'bun:test';
import { printedError, printedLine } from '../../helpers/printed-log';
import { mockLogger } from '../../setup';
import { logOnlyOwnErrorTexts, OWN_ERROR_CLASSES } from '@/app/own-errors';
import { DeadlineExceededError } from '@/app/runtime';
import { DiscordError, IsambardError, type ErrorLog } from '@/errors';
import { DirectSendsStoppedError } from '@/integrations/discord';
import { OutboxDiscardRequestedError, OutboxSendRefusedError, OutboxVerificationPendingError } from '@/services';

const SECRET = 'Dear Alice, the biopsy result';

describe('logOnlyOwnErrorTexts', () => {
    test('gives the logger exactly the base classes of Isambard\'s own errors', () => {
        const setTrustedErrorClasses = mock();

        logOnlyOwnErrorTexts({ logger: { ...mockLogger } as unknown as ErrorLog['logger'], setTrustedErrorClasses });

        expect(setTrustedErrorClasses).toHaveBeenCalledExactlyOnceWith([
            IsambardError,
            DeadlineExceededError,
            DirectSendsStoppedError,
            OutboxDiscardRequestedError,
            OutboxSendRefusedError,
            OutboxVerificationPendingError,
        ]);
        expect(setTrustedErrorClasses).toHaveBeenCalledExactlyOnceWith(OWN_ERROR_CLASSES);
    });
});

describe('what the log prints', () => {
    test.each([
        ['an error of the application', new DiscordError('Own words'), { name: 'DiscordError', code: 'DISCORD_ERROR', message: 'Own words' }],
        ['a time limit', new DeadlineExceededError('open() timed out'), { name: 'DeadlineExceededError', message: 'open() timed out' }],
        ['a send after the stop', new DirectSendsStoppedError(), { name: 'DirectSendsStoppedError', message: expect.stringMatching(/./u) }],
    ])('%s in full', (_name, error, printed) => {
        expect(printedError(error)).toEqual(printed);
    });

    test('only the name, the code and the status of an error of other software', () => {
        expect(printedError(Object.assign(new RangeError(SECRET), { code: 'EFOREIGN', status: 503, body: SECRET }))).toEqual({ name: 'RangeError', code: 'EFOREIGN', status: 503 });
    });

    test.each(['error', 'err', 'reason'])('no text of other software under the key %s, alone or in a list', (key) => {
        const line = printedLine('warn', { [key]: new TypeError(SECRET), failures: [{ error: new RangeError(SECRET) }] }, 'Own words');

        expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({ [key]: { name: 'TypeError' }, failures: [{ error: { name: 'RangeError' } }] });
        expect(line).toContain('Own words');
        expect(line).not.toContain(SECRET);
    });

    test.each<[string, unknown]>([
        ['string', SECRET],
        ['object', { request: { headers: { authorization: SECRET } }, body: SECRET }],
    ])('only the type of a caught value that is not an error (%s), alone or in a list', (type, thrown) => {
        const line = printedLine('warn', { error: thrown, failures: [{ err: thrown }], msg: 'Own words' });

        expect(line).toBe(`[WARN] {"error":"[non-Error ${type}]","failures":[{"err":"[non-Error ${type}]"}],"msg":"Own words"}`);
    });

    test('no stack', () => {
        expect(printedLine('error', { reason: new DiscordError('Own words') })).not.toContain('own-errors.test');
    });
});
