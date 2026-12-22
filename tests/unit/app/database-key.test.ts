import { beforeEach, describe, expect, test } from 'bun:test';
import { withholdDatabaseKey } from '@/app/database-key';

describe('withholdDatabaseKey', () => {
    let host: Record<string, unknown>;
    let environment: Record<string, string | undefined>;
    const readKey = (): string | undefined => environment.DATABASE_ENCRYPTION_KEY;

    beforeEach(() => {
        host = {};
        environment = { DATABASE_ENCRYPTION_KEY: 'key-1', LOG_LEVEL: 'info' };
    });

    test('the loader reads the key, and afterwards the environment no longer has it', () => {
        expect(withholdDatabaseKey(host, environment, readKey)).toBe('key-1');

        expect(Object.entries(environment)).toEqual([['LOG_LEVEL', 'info']]);
    });

    test('a hot reload reads the same key again, and the environment does not keep it', () => {
        withholdDatabaseKey(host, environment, readKey);

        expect(withholdDatabaseKey(host, environment, readKey)).toBe('key-1');
        expect(Object.keys(environment)).toEqual(['LOG_LEVEL']);
    });

    test('keeps the key on the host under one name of its own, beside what is there', () => {
        host.other = 'kept';
        withholdDatabaseKey(host, environment, readKey);

        expect(host).toEqual({ other: 'kept', __isambardDatabaseEncryptionKey: 'key-1' });
    });

    test('a key in the environment replaces the one that was kept', () => {
        withholdDatabaseKey(host, environment, readKey);
        environment.DATABASE_ENCRYPTION_KEY = 'key-2';

        expect(withholdDatabaseKey(host, environment, readKey)).toBe('key-2');
        expect(withholdDatabaseKey(host, environment, readKey)).toBe('key-2');
    });

    test('without a key the loader finds none, and nothing is kept or set', () => {
        environment = { LOG_LEVEL: 'info' };

        expect(withholdDatabaseKey(host, environment, () => Object.keys(environment))).toEqual(['LOG_LEVEL']);
        expect(Object.keys(environment)).toEqual(['LOG_LEVEL']);
        expect(Object.keys(host)).toEqual([]);
    });

    test('a loader that fails leaves no key in the environment', () => {
        expect(() => withholdDatabaseKey(host, environment, () => {
            throw new Error('Config validation failed');
        })).toThrow('Config validation failed');

        expect(Object.keys(environment)).toEqual(['LOG_LEVEL']);
    });
});
