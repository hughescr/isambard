import { expect, test } from 'bun:test';
import { buildChildEnvironment, buildSdkEnvironment, SECRET_ENV_VAR_NAMES } from '../../../src/config';

test('session filtering only removes prefixes at the start and never edits the source', () => {
    const source = Object.freeze({ OP_TEST: 'remove', MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep', MY_SST_TEST: 'keep too' });
    expect(buildSdkEnvironment('session', source)).toStrictEqual({ MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep', MY_SST_TEST: 'keep too' });
});

test('child filtering removes every listed secret, the gateway headers and the credential-tool prefixes', () => {
    const secrets = Object.fromEntries(SECRET_ENV_VAR_NAMES.map(name => [name, `marker-${name}`]));
    const source = Object.freeze({
        ...secrets,
        ANTHROPIC_CUSTOM_HEADERS: 'X-Utraque-Token: marker',
        OP_SERVICE_ACCOUNT_TOKEN: 'op-marker',
        AWS_PROFILE:              'aws-marker',
        SST_STAGE:                'sst-marker',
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
    const source = Object.freeze({ OP_TEST: 'remove', AWS_TEST: 'remove', SST_TEST: 'remove', MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep', MY_SST_TEST: 'keep too' });

    expect(buildChildEnvironment(source)).toStrictEqual({ MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep', MY_SST_TEST: 'keep too' });
    expect(Object.keys(source)).toHaveLength(6);
});

test('child filtering keeps an unset value as it is', () => {
    expect(buildChildEnvironment({ KEEP_UNDEFINED: undefined })).toStrictEqual({ KEEP_UNDEFINED: undefined });
});

test('session filtering keeps the SDK headers that child filtering removes, and the OAuth token', () => {
    const source = { ANTHROPIC_CUSTOM_HEADERS: 'X-Utraque-Token: marker', CLAUDE_CODE_OAUTH_TOKEN: 'sdk-marker', DISCORD_BOT_TOKEN: 'removed' };

    expect(buildSdkEnvironment('session', source)).toStrictEqual({ ANTHROPIC_CUSTOM_HEADERS: 'X-Utraque-Token: marker', CLAUDE_CODE_OAUTH_TOKEN: 'sdk-marker' });
    expect(buildChildEnvironment(source)).toStrictEqual({});
});
