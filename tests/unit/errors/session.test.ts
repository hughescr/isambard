import { describe, expect, test } from 'bun:test';
import { printedError } from '../../helpers/printed-log';
import * as errorsBarrel from '@/errors';
import { IsambardError } from '@/errors/base';
import { ErrorCode } from '@/errors/codes';
import { SessionError } from '@/errors/session';

describe('SessionError', () => {
    test('is an IsambardError with a code of its own', () => {
        const error = new SessionError('the session is gone');

        expect(error).toBeInstanceOf(IsambardError);
        expect({ name: error.name, message: error.message, code: error.code, context: error.context })
            .toEqual({ name: 'SessionError', message: 'the session is gone', code: ErrorCode.SESSION_ERROR, context: undefined });
        expect(errorsBarrel.SessionError).toBe(SessionError);
    });

    test('the log shows its message', () => {
        expect(printedError(new SessionError('the session is gone'))).toMatchObject({ name: 'SessionError', message: 'the session is gone', code: 'SESSION_ERROR' });
    });
});
