import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { buildChildEnvironment, buildSdkEnvironment } from '../../../src/config';
import { SECRET_ENV_VAR_NAMES } from '../../../src/config/loader';

/** The committed files, read once at import time from the repository root (never from the working directory). */
const REPOSITORY_ROOT = path.join(import.meta.dir, '..', '..', '..');
async function readLines(fileName: string): Promise<string[]> {
    const text = await Bun.file(path.join(REPOSITORY_ROOT, fileName)).text();
    return text.split('\n');
}
const OP_ENV_LINES = await readLines('isambard.op.env');
const LOCAL_ENV_EXAMPLE_LINES = await readLines('isambard.local.env.example');
const START_SCRIPT_LINES = await readLines('scripts/start.sh');

/** Lines that carry content: neither blank nor a comment. */
function contentLines(lines: readonly string[]): string[] {
    return lines.filter(line => line.trim() !== '' && !line.startsWith('#'));
}

test('session filtering only removes prefixes at the start and never edits the source', () => {
    const source = Object.freeze({ OP_TEST: 'remove', AWS_TEST: 'remove', MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep' });
    expect(buildSdkEnvironment('session', source)).toStrictEqual({ MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep' });
});

test('child filtering removes every listed secret, the gateway headers and the credential-tool prefixes', () => {
    const secrets = Object.fromEntries(SECRET_ENV_VAR_NAMES.map(name => [name, `marker-${name}`]));
    const source = Object.freeze({
        ...secrets,
        ANTHROPIC_CUSTOM_HEADERS: 'X-Utraque-Token: marker',
        OP_SERVICE_ACCOUNT_TOKEN: 'op-marker',
        AWS_PROFILE:              'aws-marker',
        PATH:                     '/test/bin',
        ANTHROPIC_BASE_URL:       'http://127.0.0.1:1',
        ARBITRARY_NAME:           'ordinary',
    });

    expect(buildChildEnvironment(source)).toStrictEqual({ PATH: '/test/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ARBITRARY_NAME: 'ordinary' });
});

test.each(SECRET_ENV_VAR_NAMES)('child filtering removes %s on its own', (name) => {
    expect(buildChildEnvironment({ [name]: 'marker', PATH: '/test/bin' })).toStrictEqual({ PATH: '/test/bin' });
});

test('child filtering only removes prefixes at the start and never edits the source', () => {
    const source = Object.freeze({ OP_TEST: 'remove', AWS_TEST: 'remove', MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep' });

    expect(buildChildEnvironment(source)).toStrictEqual({ MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep' });
    expect(Object.keys(source)).toHaveLength(4);
});

test('only the 1Password and AWS prefixes are credential prefixes: an SST_ name is an ordinary variable', () => {
    const source = { SST_STAGE: 'ordinary' };

    expect(buildChildEnvironment(source)).toStrictEqual({ SST_STAGE: 'ordinary' });
    expect(buildSdkEnvironment('session', source)).toStrictEqual({ SST_STAGE: 'ordinary' });
});

test('child filtering keeps an unset value as it is', () => {
    expect(buildChildEnvironment({ KEEP_UNDEFINED: undefined })).toStrictEqual({ KEEP_UNDEFINED: undefined });
});

test('the text builder passes each listed variable through exactly as set, an empty or unset value included, and drops the rest', () => {
    const source = {
        PATH:                                     '',
        HOME:                                     undefined,
        CLAUDE_CODE_OAUTH_TOKEN:                  'sdk-marker',
        ANTHROPIC_BASE_URL:                       'http://127.0.0.1:8317',
        ANTHROPIC_CUSTOM_HEADERS:                 'X-Utraque-Token: marker',
        _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1',
        ARBITRARY_NAME:                           'dropped',
    };

    expect(buildSdkEnvironment('text', source)).toStrictEqual({
        PATH:                                     '',
        HOME:                                     undefined,
        CLAUDE_CODE_OAUTH_TOKEN:                  'sdk-marker',
        ANTHROPIC_BASE_URL:                       'http://127.0.0.1:8317',
        ANTHROPIC_CUSTOM_HEADERS:                 'X-Utraque-Token: marker',
        _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1',
    });
});

test('the text builder leaves out a listed variable the source does not have', () => {
    expect(buildSdkEnvironment('text', { PATH: '/test/bin' })).toStrictEqual({ PATH: '/test/bin' });
});

test('session filtering keeps the SDK headers that child filtering removes, and the OAuth token', () => {
    const source = { ANTHROPIC_CUSTOM_HEADERS: 'X-Utraque-Token: marker', CLAUDE_CODE_OAUTH_TOKEN: 'sdk-marker', DISCORD_BOT_TOKEN: 'removed' };

    expect(buildSdkEnvironment('session', source)).toStrictEqual({ ANTHROPIC_CUSTOM_HEADERS: 'X-Utraque-Token: marker', CLAUDE_CODE_OAUTH_TOKEN: 'sdk-marker' });
    expect(buildChildEnvironment(source)).toStrictEqual({});
});

describe('the builders with no source argument read the process environment', () => {
    const SECRET_MARKER_NAME = 'DISCORD_BOT_TOKEN';
    const ORDINARY_MARKER_NAME = 'ISAMBARD_TEST_ORDINARY_MARKER';
    const touched = [SECRET_MARKER_NAME, ORDINARY_MARKER_NAME, 'PATH'] as const;
    const originals = new Map<string, string | undefined>();

    beforeEach(() => {
        for(const name of touched) {
            originals.set(name, process.env[name]);
        }
        process.env[SECRET_MARKER_NAME] = 'default-source-secret-marker';
        process.env[ORDINARY_MARKER_NAME] = 'default-source-ordinary-marker';
        process.env.PATH = '/default-source/bin';
    });

    afterEach(() => {
        for(const [name, value] of originals) {
            if(value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        }
        originals.clear();
    });

    test('the session builder keeps ordinary variables and drops the secret', () => {
        const result = buildSdkEnvironment('session');

        expect(result[ORDINARY_MARKER_NAME]).toBe('default-source-ordinary-marker');
        expect(result.PATH).toBe('/default-source/bin');
        expect(Object.hasOwn(result, SECRET_MARKER_NAME)).toBe(false);
    });

    test('the text builder keeps PATH and drops the secret and every variable it does not list', () => {
        const result = buildSdkEnvironment('text');

        expect(result.PATH).toBe('/default-source/bin');
        expect(Object.hasOwn(result, SECRET_MARKER_NAME)).toBe(false);
        expect(Object.hasOwn(result, ORDINARY_MARKER_NAME)).toBe(false);
    });

    test('the child builder keeps ordinary variables and drops the secret', () => {
        const result = buildChildEnvironment();

        expect(result[ORDINARY_MARKER_NAME]).toBe('default-source-ordinary-marker');
        expect(result.PATH).toBe('/default-source/bin');
        expect(Object.hasOwn(result, SECRET_MARKER_NAME)).toBe(false);
    });
});

describe('the committed environment files', () => {
    const EXPECTED_SECRET_NAMES = ['CLAUDE_CODE_OAUTH_TOKEN', 'DISCORD_BOT_TOKEN', 'EMAIL_PASSWORD', 'BSKY_APP_PASSWORD', 'TYPESAFE_API_KEY', 'ZOTERO_API_KEY', 'DATABASE_ENCRYPTION_KEY'];
    const REFERENCE_LINE = /^([A-Z][A-Z0-9_]*)=op:\/\/Agent Services\/Isambard\/[a-z0-9-]+$/u;
    const EMPTY_ASSIGNMENT_LINE = /^([A-Z][A-Z0-9_]*)=$/u;

    const referenceNames = contentLines(OP_ENV_LINES).map(line => REFERENCE_LINE.exec(line)?.[1]);

    test('isambard.op.env holds only op:// references, never a raw value', () => {
        expect(contentLines(OP_ENV_LINES).filter(line => !REFERENCE_LINE.test(line))).toStrictEqual([]);
    });

    test('every name in isambard.op.env is a secret, none is repeated, and the set is exactly the seven', () => {
        expect(referenceNames.every(name => name !== undefined && (SECRET_ENV_VAR_NAMES as readonly string[]).includes(name))).toBe(true);
        expect(new Set(referenceNames).size).toBe(referenceNames.length);
        expect(new Set(referenceNames)).toStrictEqual(new Set(EXPECTED_SECRET_NAMES));
    });

    test('isambard.local.env.example has only empty assignments, none of them a secret', () => {
        const lines = contentLines(LOCAL_ENV_EXAMPLE_LINES);
        const names = lines.map(line => EMPTY_ASSIGNMENT_LINE.exec(line)?.[1]);

        expect(lines.filter(line => !EMPTY_ASSIGNMENT_LINE.test(line))).toStrictEqual([]);
        expect(names.length).toBeGreaterThan(0);
        expect(names.filter(name => name !== undefined && (SECRET_ENV_VAR_NAMES as readonly string[]).includes(name))).toStrictEqual([]);
    });
});

describe('scripts/start.sh', () => {
    const START_SCRIPT_TEXT = START_SCRIPT_LINES.join('\n');

    test('removes the service account token before the application starts', () => {
        expect(START_SCRIPT_TEXT).toContain('env -u OP_SERVICE_ACCOUNT_TOKEN');
    });

    test('runs op with both environment files and the application without a .env file', () => {
        expect(START_SCRIPT_TEXT).toContain('--env-file=isambard.op.env');
        expect(START_SCRIPT_TEXT).toContain('--env-file=isambard.local.env');
        expect(START_SCRIPT_TEXT).toContain('--no-env-file');
    });

    test('starts the application without hot reload', () => {
        expect(contentLines(START_SCRIPT_LINES).at(-1)).toEndWith(' bun --no-env-file src/index.ts');
    });

    test('never names the service account token on a line that prints', () => {
        const printing = START_SCRIPT_LINES.filter(line => /^\s*(?:echo|printf)\b/u.test(line));

        expect(printing.length).toBeGreaterThan(0);
        expect(printing.filter(line => line.includes('OP_SERVICE_ACCOUNT_TOKEN'))).toStrictEqual([]);
    });
});
