/**
 * Encryption of single column values (#218): AES-256-GCM, synchronous, because writes run in
 * synchronous transactions.
 *
 * A stored value is `enc:v1:` followed by the base64 of the nonce (12 random bytes, new for each
 * write), the authentication tag (16 bytes) and the encrypted text. The authenticated extra data is
 * the JSON array of the table, the column and the row identity, so a value that is copied to
 * another cell does not decrypt. The caller chooses a row identity that its writes never change.
 *
 * The prefix alone does not prove that a value is encrypted: plain text can begin with it. A store
 * that still holds plain text must record outside the value whether its rows are encrypted yet.
 */
import { createCipheriv, createDecipheriv, createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import { ColumnDecryptionError } from '@/errors';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = 'enc:v1:';
const PREFIX_OF_ANY_VERSION = /^enc:v\d+:/u;

/** Where a value lives. `row` identifies its row and must stay the same for as long as the value is kept. */
export interface ColumnCell {
    readonly table:  string
    readonly column: string
    readonly row:    readonly string[]
}

/** Whether `stored` has the prefix of an encrypted value, of this format version or another one. */
export function isEncryptedColumnValue(stored: string): boolean {
    return PREFIX_OF_ANY_VERSION.test(stored);
}

function extraData({ table, column, row }: ColumnCell): Buffer {
    return Buffer.from(JSON.stringify([table, column, ...row]));
}

/** Encrypts and decrypts column values with one key, which it never exposes. */
export class ColumnCipher {
    readonly #key: KeyObject;

    private constructor(key: KeyObject) {
        this.#key = key;
    }

    /** A cipher for `text`, or undefined when that is not exactly 32 bytes in padded base64. */
    static fromBase64Key(text: string): ColumnCipher | undefined {
        const key = Buffer.from(text, 'base64');
        // Decoding ignores what is not base64, so compare the round trip.
        return key.length === KEY_BYTES && key.toString('base64') === text ? new ColumnCipher(createSecretKey(key)) : undefined;
    }

    encrypt(plain: string, cell: ColumnCell): string {
        const nonce = randomBytes(NONCE_BYTES);
        const cipher = createCipheriv(ALGORITHM, this.#key, nonce);
        cipher.setAAD(extraData(cell));
        const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
        return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
    }

    /** @throws ColumnDecryptionError when `stored` is not a value that this key encrypted for `cell` */
    decrypt(stored: string, cell: ColumnCell): string {
        if(!stored.startsWith(PREFIX)) {
            throw new ColumnDecryptionError(cell);
        }
        const bytes = Buffer.from(stored.slice(PREFIX.length), 'base64');
        const textStart = NONCE_BYTES + TAG_BYTES;
        try {
            const decipher = createDecipheriv(ALGORITHM, this.#key, bytes.subarray(0, NONCE_BYTES));
            decipher.setAAD(extraData(cell));
            // Bun refuses a tag that is not 16 bytes long here; a shorter one would be easier to forge.
            decipher.setAuthTag(bytes.subarray(NONCE_BYTES, textStart));
            return Buffer.concat([decipher.update(bytes.subarray(textStart)), decipher.final()]).toString();
        } catch{
            throw new ColumnDecryptionError(cell);
        }
    }
}
