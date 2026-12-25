import { beforeEach, describe, expect, test } from 'bun:test';
import { withholdDatabaseKey } from '@/app/database-key';

describe('withholdDatabaseKey', () => {
    let environment: Record<string, string | undefined>;

    beforeEach(() => {
        environment = { DATABASE_ENCRYPTION_KEY: 'key-1', LOG_LEVEL: 'info' };
    });

    test('the loader reads the key, and afterwards the environment no longer has it', () => {
        expect(withholdDatabaseKey(environment, () => environment.DATABASE_ENCRYPTION_KEY)).toBe('key-1');

        expect(Object.entries(environment)).toEqual([['LOG_LEVEL', 'info']]);
    });

    test('a loader that fails leaves no key in the environment', () => {
        expect(() => withholdDatabaseKey(environment, () => {
            throw new Error('Config validation failed');
        })).toThrow('Config validation failed');

        expect(Object.keys(environment)).toEqual(['LOG_LEVEL']);
    });
});
