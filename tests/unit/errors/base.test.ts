import { describe, test, expect, spyOn } from 'bun:test';
import { IsambardError, InvariantViolationError } from '@/errors/base';
import { ErrorCode } from '@/errors/codes';

describe('IsambardError', () => {
    test('should be an instance of IsambardError and Error', () => {
        const error = new IsambardError('test error', ErrorCode.STORAGE_ERROR);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new IsambardError('test error', ErrorCode.STORAGE_ERROR);
        expect(error.name).toBe('IsambardError');
    });

    test('should have correct message', () => {
        const error = new IsambardError('something went wrong', ErrorCode.STORAGE_ERROR);
        expect(error.message).toBe('something went wrong');
    });

    test('should have correct code', () => {
        const error = new IsambardError('test', ErrorCode.DISCORD_ERROR);
        expect(error.code).toBe(ErrorCode.DISCORD_ERROR);
    });

    test('should have correct context', () => {
        const ctx = { key: 'value', num: 42 };
        const error = new IsambardError('test', ErrorCode.STORAGE_ERROR, ctx);
        expect(error.context).toEqual(ctx);
    });

    test('should define code and context as own fields', () => {
        const error = new IsambardError('test', ErrorCode.STORAGE_ERROR);
        expect(Object.getOwnPropertyDescriptor(error, 'code')).toMatchObject({
            value: ErrorCode.STORAGE_ERROR, writable: true, enumerable: true, configurable: true,
        });
        expect(Object.getOwnPropertyDescriptor(error, 'context')).toMatchObject({
            value: undefined, writable: true, enumerable: true, configurable: true,
        });
    });

    test('should have undefined context when not provided', () => {
        const error = new IsambardError('test', ErrorCode.STORAGE_ERROR);
        expect(error.context).toBeUndefined();
    });

    test('should preserve stack trace', () => {
        const error = new IsambardError('test', ErrorCode.STORAGE_ERROR);
        expect(error.stack).toBeDefined();
    });
});

test('InvariantViolationError keeps its concrete name and invariant context', () => {
    const error = new InvariantViolationError('loadTask', 'missing task id');
    expect(error.name).toBe('InvariantViolationError');
    expect(error.code).toBe(ErrorCode.INVARIANT_VIOLATION);
    expect(error.context).toEqual({ location: 'loadTask', invariant: 'missing task id' });
});

describe('Error.captureStackTrace handling', () => {
    test('should use captureStackTrace when available', () => {
        const spy = spyOn(Error, 'captureStackTrace');
        try {
            const error = new IsambardError('test', ErrorCode.STORAGE_ERROR);
            expect(spy).toHaveBeenCalledWith(error, IsambardError);
        } finally {
            spy.mockRestore();
        }
    });

    test('should handle missing captureStackTrace gracefully', () => {
        const descriptor = Object.getOwnPropertyDescriptor(Error, 'captureStackTrace');
        Object.defineProperty(Error, 'captureStackTrace', {
            value:        undefined,
            writable:     true,
            configurable: true,
        });

        try {
            const error = new IsambardError('test without capture', ErrorCode.STORAGE_ERROR);
            expect(error.message).toBe('test without capture');
            expect(error.name).toBe('IsambardError');
            expect(error.stack).toBeDefined();
        } finally {
            if(descriptor) {
                Object.defineProperty(Error, 'captureStackTrace', descriptor);
            } else {
                Reflect.deleteProperty(Error, 'captureStackTrace');
            }
        }
    });

    test('should actually invoke captureStackTrace function', () => {
        let captureWasCalled = false;
        let receivedTarget: Error | undefined;
        let receivedConstructor: (new (...args: never[]) => Error) | undefined;

        const spy = spyOn(Error, 'captureStackTrace').mockImplementation(
            (target: object, constructorOpt?: (new (...args: never[]) => object)) => {
                captureWasCalled = true;
                receivedTarget = target as Error;
                receivedConstructor = constructorOpt as (new (...args: never[]) => Error) | undefined;
            }
        );

        try {
            const error = new IsambardError('capture test', ErrorCode.STORAGE_ERROR);

            expect(captureWasCalled).toBe(true);
            expect(receivedTarget).toBe(error);
            expect(receivedConstructor).toBe(IsambardError);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('ErrorCode', () => {
    test('should have storage error codes', () => {
        expect(ErrorCode.STORAGE_ERROR as string).toBe('STORAGE_ERROR');
        expect(ErrorCode.ITEM_NOT_FOUND as string).toBe('ITEM_NOT_FOUND');
        expect(ErrorCode.VALIDATION_ERROR as string).toBe('VALIDATION_ERROR');
        expect(ErrorCode.DATABASE_OPEN_REFUSED as string).toBe('DATABASE_OPEN_REFUSED');
        expect(ErrorCode.SCHEMA_COPY_EXISTS as string).toBe('SCHEMA_COPY_EXISTS');
        expect(ErrorCode.TRANSACTION_ROLLBACK_FAILED as string).toBe('TRANSACTION_ROLLBACK_FAILED');
    });

    test('has exactly the documented set of codes, each equal to its own name', () => {
        const expected = [
            'STORAGE_ERROR', 'ITEM_NOT_FOUND', 'VALIDATION_ERROR', 'DATABASE_OPEN_REFUSED', 'SCHEMA_COPY_EXISTS',
            'TRANSACTION_ROLLBACK_FAILED',
            'DISCORD_ERROR', 'CHANNEL_NOT_FOUND_BY_ID', 'CHANNEL_NOT_ACCESSIBLE', 'RESPONSE_UNAVAILABLE',
            'MESSAGE_FETCH_ERROR', 'INVALID_SNOWFLAKE', 'INVALID_DELIVERY_TOKEN',
            'CHANNEL_REGISTRY_ERROR', 'CHANNEL_NOT_FOUND_BY_NAME', 'AMBIGUOUS_CHANNEL', 'WELL_KNOWN_CHANNEL_NOT_FOUND',
            'PRESENCE_ERROR', 'STATUS_GENERATION_ERROR',
            'PATH_SECURITY_ERROR', 'MEDIA_PROCESSING_ERROR',
            'EMAIL_ERROR', 'CLASSIFIER_ERROR', 'EMAIL_PROCESSING_ERROR', 'EMAIL_PREVIEW_ERROR', 'APPROVED_DRAFT_CHANGED',
            'WILDDUCK_ERROR', 'WILDDUCK_AUTH_ERROR',
            'BSKY_ERROR', 'BSKY_AUTH_ERROR', 'BSKY_RATE_LIMIT_ERROR', 'BSKY_VALIDATION_ERROR',
            'CALDAV_ERROR', 'CALDAV_AUTH_ERROR', 'CALDAV_FETCH_ERROR', 'CALDAV_TIMEOUT_ERROR', 'CALDAV_AMBIGUOUS_MATCH',
            'ZOTERO_ERROR', 'ZOTERO_AUTH_ERROR', 'ZOTERO_NOT_FOUND', 'ZOTERO_VERSION_CONFLICT', 'ZOTERO_RATE_LIMITED',
            'ZOTERO_SERVER_ERROR', 'ZOTERO_QUOTA_EXCEEDED', 'ZOTERO_FILE_ERROR', 'ZOTERO_URL_FETCH_ERROR',
            'ZOTERO_METADATA_ERROR',
            'CONTACT_NOT_FOUND', 'CONTACT_LAST_IDENTIFIER', 'CONTACT_NO_IDENTIFIERS',
            'BROWSER_ERROR', 'BROWSER_NAVIGATE_TIMEOUT',
            'MEMORY_VEC_ERROR', 'MODEL_FILE_NOT_FOUND', 'INCOMPATIBLE_LLAMA_CPP', 'EMBEDDER_CLOSED',
            'VECTOR_INDEX_ERROR',
            'CONFIG_VALIDATION_ERROR',
            'INVARIANT_VIOLATION',
        ];
        const byName = (a: string, b: string): number => a.localeCompare(b);
        expect(Object.keys(ErrorCode).toSorted(byName)).toEqual(expected.toSorted(byName));
        expect((Object.values(ErrorCode) as string[]).toSorted(byName)).toEqual(expected.toSorted(byName));
        for(const [name, value] of Object.entries(ErrorCode)) {
            expect(value as string).toBe(name);
        }
    });

    test.each([
        'DYNAMO_TIMEOUT',
        'CONSUMED_CAPACITY_MISSING',
        'MEMORY_ACCESS_REPAIR_CONFLICT',
        'BATCH_WRITE_EXHAUSTED',
        'VECTOR_CROSS_CHECK_ERROR',
    ])('does not carry the retired DynamoDB-era code %s', (code) => {
        expect(Object.keys(ErrorCode)).not.toContain(code);
        expect(Object.values(ErrorCode) as string[]).not.toContain(code);
    });

    test('should have discord error codes', () => {
        expect(ErrorCode.DISCORD_ERROR as string).toBe('DISCORD_ERROR');
        expect(ErrorCode.CHANNEL_NOT_FOUND_BY_ID as string).toBe('CHANNEL_NOT_FOUND_BY_ID');
    });

    test('should have utility error codes', () => {
        expect(ErrorCode.PATH_SECURITY_ERROR as string).toBe('PATH_SECURITY_ERROR');
    });
});
