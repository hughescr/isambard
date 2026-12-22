import { describe, expect, test } from 'bun:test';
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { inspect } from 'node:util';
import { ColumnDecryptionError } from '@/errors';
import { ColumnCipher, isEncryptedColumnValue, type ColumnCell } from '@/storage';

const KEY_BYTES = Buffer.alloc(32, 7);
const KEY = KEY_BYTES.toString('base64');
const CELL: ColumnCell = { table: 'accounts', column: 'token', row: ['alice', 'server-1'] };
const PLAIN = 'pässword 🔑';

function cipherFor(key: string): ColumnCipher {
    const cipher = ColumnCipher.fromBase64Key(key);
    if(cipher === undefined) {
        return expect.unreachable('the key is well formed');
    }
    return cipher;
}

/** The error of a decryption that must fail. */
function failure(cipher: ColumnCipher, stored: string, cell = CELL): unknown {
    try {
        cipher.decrypt(stored, cell);
    } catch (error) {
        return error;
    }
    return expect.unreachable('the value must not decrypt');
}

describe('ColumnCipher.fromBase64Key', () => {
    test.each([
        ['an empty string', ''],
        ['31 bytes', Buffer.alloc(31, 7).toString('base64')],
        ['33 bytes', Buffer.alloc(33, 7).toString('base64')],
        ['base64 without its padding', KEY.slice(0, -1)],
        ['a trailing newline', `${KEY}\n`],
        ['hexadecimal text', KEY_BYTES.toString('hex')],
        ['32 characters that are not base64', '!'.repeat(32)],
    ])('refuses %s', (_name, key) => {
        expect(ColumnCipher.fromBase64Key(key)).toBeUndefined();
    });

    test('keeps the key out of what a log could print', () => {
        const cipher = cipherFor(KEY);
        const printed = `${inspect(cipher, { depth: null, showHidden: true })}${JSON.stringify(cipher)}`;

        expect(printed).not.toContain(KEY);
        expect(printed).not.toContain('07 07 07');
    });
});

describe('ColumnCipher', () => {
    test.each([
        ['text outside ASCII', PLAIN],
        ['an empty string', ''],
        ['text that begins with the prefix', 'enc:v1:my-password'],
        ['a complete encrypted value', cipherFor(KEY).encrypt('inner', CELL)],
    ])('round-trips %s', (_name, plain) => {
        const cipher = cipherFor(KEY);
        const stored = cipher.encrypt(plain, CELL);

        expect(isEncryptedColumnValue(stored)).toBe(true);
        expect(cipher.decrypt(stored, CELL)).toBe(plain);
    });

    test('stores the prefix, then base64 of the nonce, the tag and the AES-256-GCM text', () => {
        const stored = cipherFor(KEY).encrypt(PLAIN, CELL);
        const bytes = Buffer.from(stored.slice('enc:v1:'.length), 'base64');
        const decipher = createDecipheriv('aes-256-gcm', KEY_BYTES, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from('["accounts","token","alice","server-1"]'));
        decipher.setAuthTag(bytes.subarray(12, 28));

        expect(stored).toBe(`enc:v1:${bytes.toString('base64')}`);
        expect(bytes.length).toBe(12 + 16 + Buffer.byteLength(PLAIN));
        expect(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString()).toBe(PLAIN);
    });

    test('uses a new nonce for each write', () => {
        const cipher = cipherFor(KEY);
        const nonces = Array.from({ length: 5 }, () => Buffer.from(cipher.encrypt(PLAIN, CELL).slice('enc:v1:'.length), 'base64').subarray(0, 12).toString('hex'));

        expect(new Set(nonces).size).toBe(5);
    });

    test.each<[string, ColumnCell]>([
        ['table', { ...CELL, table: 'others' }],
        ['column', { ...CELL, column: 'secret' }],
        ['row', { ...CELL, row: ['bob', 'server-1'] }],
        ['division of the row identity', { ...CELL, row: ['alice","server-1'] }],
    ])('refuses a value moved to another %s', (_name, cell) => {
        const cipher = cipherFor(KEY);

        expect(failure(cipher, cipher.encrypt(PLAIN, CELL), cell)).toBeInstanceOf(ColumnDecryptionError);
    });

    test('refuses another key', () => {
        const stored = cipherFor(Buffer.alloc(32, 8).toString('base64')).encrypt(PLAIN, CELL);

        expect(failure(cipherFor(KEY), stored)).toBeInstanceOf(ColumnDecryptionError);
    });

    test.each([0, 12, 28])('refuses a value whose byte %i was changed', (index) => {
        const cipher = cipherFor(KEY);
        const bytes = Buffer.from(cipher.encrypt(PLAIN, CELL).slice('enc:v1:'.length), 'base64');
        bytes.writeUInt8((bytes.readUInt8(index) + 1) % 256, index);

        expect(failure(cipher, `enc:v1:${bytes.toString('base64')}`)).toBeInstanceOf(ColumnDecryptionError);
    });

    test('refuses a genuine value whose tag was cut to four bytes', () => {
        const nonce = Buffer.alloc(12, 1);
        const cipher = createCipheriv('aes-256-gcm', KEY_BYTES, nonce);
        cipher.setAAD(Buffer.from('["accounts","token","alice","server-1"]'));
        cipher.update('');
        cipher.final();
        const cut = Buffer.concat([nonce, cipher.getAuthTag().subarray(0, 4)]);

        expect(failure(cipherFor(KEY), `enc:v1:${cut.toString('base64')}`)).toBeInstanceOf(ColumnDecryptionError);
    });

    test('refuses text without the prefix, even when the rest of it is a genuine value', () => {
        const cipher = cipherFor(KEY);
        const stored = cipher.encrypt(PLAIN, CELL);

        expect(failure(cipher, stored.replace('enc:v1:', 'enc:v2:'))).toBeInstanceOf(ColumnDecryptionError);
    });

    test('refuses a genuine value with one character before it', () => {
        const cipher = cipherFor(KEY);

        expect(failure(cipher, `x${cipher.encrypt(PLAIN, CELL)}`)).toBeInstanceOf(ColumnDecryptionError);
    });

    test('the failure names the cell and holds neither the value nor the cause', () => {
        const error = failure(cipherFor(KEY), 'enc:v1:not-a-real-value') as ColumnDecryptionError;

        expect(error.message).toBe('The value stored in accounts.token cannot be decrypted with the configured key');
        expect(error.context).toEqual({ table: 'accounts', column: 'token', row: ['alice', 'server-1'] });
        expect(error.cause).toBeUndefined();
    });
});

describe('isEncryptedColumnValue', () => {
    test.each([
        ['enc:v1:', true],
        ['enc:v2:text', true],
        ['enc:v12:text', true],
        ['enc:v:text', false],
        ['enc:v1', false],
        ['my enc:v1:text', false],
        ['', false],
    ])('%p is %p', (stored, expected) => {
        expect(isEncryptedColumnValue(stored)).toBe(expected);
    });
});
