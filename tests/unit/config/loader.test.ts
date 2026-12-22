import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { homedir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { channelIdSchema } from '@/config/discord-ids';
import * as loaderModule from '@/config/loader';
import { loadConfig, loadStorageDbPath, PLAIN_ENV_VAR_NAMES, SECRET_ENV_VAR_NAMES, type EnvSource } from '@/config/loader';
import type { EmailPreviewConfig } from '@/config/schemas';
import { ConfigValidationError } from '@/errors/config';
import { resolveTimezone } from '@/utils/time';

type TestEnv = Record<string, string | undefined>;

/**
 * A complete, valid environment for the required settings. Every optional integration is off.
 * Tests pass the result as the explicit source; none of them reads the real process environment.
 * Override a name with a string to set it, or with `undefined` to leave it unset.
 */
function makeEnv(overrides?: TestEnv): TestEnv {
    return {
        NODE_ENV:                 'development',
        LOG_LEVEL:                'info',
        PORT:                     '3000',
        DISCORD_BOT_TOKEN:        'bot-token-123',
        DISCORD_APPLICATION_ID:   'app-id-456',
        DISCORD_HOME_GUILD_ID:    '111222333444555666',
        CLAUDE_CODE_OAUTH_TOKEN:  'test-oauth-token-12345',
        ISAMBARD_MAIN_MODEL:      'sonnet',
        ISAMBARD_FALLBACK_MODEL:  'sonnet',
        ADMIN_DISCORD_USER_ID:    '111111111111111111',
        ADMIN_DISCORD_CHANNEL_ID: '987654321098765432',
        ...overrides,
    };
}

/** The environment with email switched on (user, password and API URL). */
function emailEnv(extra?: TestEnv): TestEnv {
    return makeEnv({
        EMAIL_USER:       'user@rungie.com',
        EMAIL_PASSWORD:   'secret-password',
        WILDDUCK_API_URL: 'https://wildduck.example.com',
        ...extra,
    });
}

/** The environment with Bluesky switched on (handle and app password). */
function bskyEnv(extra?: TestEnv): TestEnv {
    return makeEnv({
        BSKY_HANDLE:       'user.bsky.social',
        BSKY_APP_PASSWORD: 'xxxx-xxxx-xxxx-xxxx',
        ...extra,
    });
}

/** The message of the error that `loadConfig(source)` throws (the test fails when it does not throw). */
function thrownMessage(source: EnvSource): string {
    try {
        loadConfig(source);
    } catch (error: unknown) {
        return error instanceof Error ? error.message : String(error);
    }
    return expect.unreachable('loadConfig should have thrown');
}

describe('loadConfig', () => {
    describe('Happy Path', () => {
        test('should return properly typed Config object', () => {
            const config = loadConfig(makeEnv());

            // App config
            expect(config.app.nodeEnv).toBe('development');
            expect(config.app.logLevel).toBe('info');
            expect(config.app.port).toBe(3000);

            // Agent config
            expect(config.agent.oauthToken).toBe('test-oauth-token-12345');

            // Discord config
            expect(config.discord.botToken).toBe('bot-token-123');
            expect(config.discord.applicationId).toBe('app-id-456');
            expect(String(config.discord.homeGuildId)).toBe('111222333444555666');
            expect(config.discord.taskBoard).toEqual({ enabled: true, editIntervalMs: 3000, refreshIntervalMs: 10_000 });

            // Planned integrations should be undefined
            expect(config.email).toBeUndefined();

            // Browser config is always present (FIX 1: browser: {} added unconditionally)
            expect(config.browser).toBeDefined();
            expect(config.browser?.backend).toBe('auto');
            expect(config.browser?.viewportWidth).toBe(1280);
        });

        test('should map environment variable names to schema fields correctly', () => {
            const config = loadConfig(makeEnv({ NODE_ENV: 'production', LOG_LEVEL: 'warn', PORT: '8080' }));

            expect(config.app.nodeEnv).toBe('production');
            expect(config.app.logLevel).toBe('warn');
            expect(config.app.port).toBe(8080);
        });

        test('should pass custom ISAMBARD_MAIN_MODEL through to config.agent.mainModel', () => {
            const config = loadConfig(makeEnv({ ISAMBARD_MAIN_MODEL: 'opus' }));

            expect(config.agent.mainModel).toBe('opus');
        });

        test('should use default mainModel "opus" when ISAMBARD_MAIN_MODEL is unset', () => {
            expect(loadConfig(makeEnv({ ISAMBARD_MAIN_MODEL: undefined })).agent.mainModel).toBe('opus');
        });

        test('should pass custom ISAMBARD_FALLBACK_MODEL through to config.agent.fallbackModel', () => {
            const config = loadConfig(makeEnv({ ISAMBARD_FALLBACK_MODEL: 'opus' }));

            expect(config.agent.fallbackModel).toBe('opus');
        });

        test('should use default fallbackModel "sonnet" when ISAMBARD_FALLBACK_MODEL is unset', () => {
            expect(loadConfig(makeEnv({ ISAMBARD_FALLBACK_MODEL: undefined })).agent.fallbackModel).toBe('sonnet');
        });
    });

    describe('App defaults', () => {
        test.each([
            ['unset', undefined],
            ['empty', ''],
        ])('NODE_ENV, LOG_LEVEL and PORT fall back to development, debug and 3000 when %s', (_label, value) => {
            const config = loadConfig(makeEnv({ NODE_ENV: value, LOG_LEVEL: value, PORT: value }));

            expect(config.app).toEqual({ nodeEnv: 'development', logLevel: 'debug', port: 3000 });
        });

        test('accepts every log level', () => {
            for(const level of ['debug', 'info', 'warn', 'error'] as const) {
                expect(loadConfig(makeEnv({ LOG_LEVEL: level })).app.logLevel).toBe(level);
            }
        });
    });

    describe('Missing values', () => {
        test.each([
            { name: 'DISCORD_BOT_TOKEN',         expectedPattern: /discord\.botToken|botToken/ },
            { name: 'CLAUDE_CODE_OAUTH_TOKEN',   expectedPattern: /agent\.oauthToken|oauthToken/ },
            { name: 'DISCORD_APPLICATION_ID',    expectedPattern: /discord\.applicationId/ },
            { name: 'DISCORD_HOME_GUILD_ID',     expectedPattern: /discord\.homeGuildId/ },
            { name: 'ADMIN_DISCORD_USER_ID',     expectedPattern: /adminDiscordUserId/i },
            { name: 'ADMIN_DISCORD_CHANNEL_ID',  expectedPattern: /adminDiscordChannelId/i },
        ] as const)('should throw a descriptive error when $name is unset', ({ name, expectedPattern }) => {
            expect(() => loadConfig(makeEnv({ [name]: undefined }))).toThrow(ConfigValidationError);
            expect(() => loadConfig(makeEnv({ [name]: undefined }))).toThrow(expectedPattern);
        });

        test.each([
            'DISCORD_BOT_TOKEN',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'DISCORD_APPLICATION_ID',
            'DISCORD_HOME_GUILD_ID',
            'ADMIN_DISCORD_USER_ID',
            'ADMIN_DISCORD_CHANNEL_ID',
        ])('an empty %s is reported exactly as an unset one', (name) => {
            expect(thrownMessage(makeEnv({ [name]: '' }))).toBe(thrownMessage(makeEnv({ [name]: undefined })));
        });
    });

    describe('Malformed Values', () => {
        test('should throw error for invalid port', () => {
            expect(() => loadConfig(makeEnv({ PORT: 'not-a-number' }))).toThrow(/Expected number|Invalid/i);
        });

        test('should throw error for invalid nodeEnv value', () => {
            expect(() => loadConfig(makeEnv({ NODE_ENV: 'invalid-env' }))).toThrow(/Invalid option|expected one of/i);
        });

        test('should throw error for empty CLAUDE_CODE_OAUTH_TOKEN', () => {
            expect(() => loadConfig(makeEnv({ CLAUDE_CODE_OAUTH_TOKEN: '' }))).toThrow(/\[REDACTED\]/);
        });
    });

    describe('Secret Redaction (SECURITY CRITICAL)', () => {
        test.each([
            { name: 'DISCORD_BOT_TOKEN',       fieldPath: 'discord.botToken' },
            { name: 'CLAUDE_CODE_OAUTH_TOKEN', fieldPath: 'agent.oauthToken' },
        ])('should show [REDACTED] for sensitive field errors: $fieldPath', ({ name, fieldPath }) => {
            const errorMessage = thrownMessage(makeEnv({ [name]: '' }));

            expect(errorMessage).toContain('[REDACTED]');
            expect(errorMessage).toContain(fieldPath);
        });

        test('should redact based on case-insensitive matching (Token)', () => {
            expect(thrownMessage(makeEnv({ DISCORD_BOT_TOKEN: undefined }))).toContain('[REDACTED]');
        });

        test.each([
            { name: 'EMAIL_PASSWORD', fieldPath: 'email.password' },
        ])('should redact an empty $name as $fieldPath', ({ name, fieldPath }) => {
            const errorMessage = thrownMessage(emailEnv({ [name]: '' }));

            expect(errorMessage).toContain(fieldPath);
            expect(errorMessage).toContain('[REDACTED]');
        });

        test('should NOT redact non-sensitive field errors: app.port', () => {
            const errorMessage = thrownMessage(makeEnv({ PORT: 'not-a-number' }));

            expect(errorMessage).not.toContain('[REDACTED]');
            expect(errorMessage).toContain('app.port');
            expect(errorMessage).toMatch(/Expected number|Invalid/i);
        });

        test('should handle multiple errors with mixed sensitivity', () => {
            const errorMessage = thrownMessage(makeEnv({
                PORT:              'invalid',  // Non-sensitive
                DISCORD_BOT_TOKEN: '',         // Sensitive
            }));

            // Sensitive fields should be redacted
            expect(errorMessage).toContain('[REDACTED]');
            expect(errorMessage).toContain('discord.botToken');

            // Non-sensitive fields should show actual errors
            expect(errorMessage).toContain('app.port');

            // Should have actual error messages for non-sensitive fields
            const parsed = JSON.parse(errorMessage.replace('Config validation failed: ', '')) as { path: string, message: string }[];
            const portError = parsed.find(item => item.path === 'app.port');

            expect(portError?.message).not.toBe('[REDACTED]');
        });
    });

    describe('secret values in a configuration error', () => {
        /** A distinctive marker value for every secret, all set together. */
        const markers = Object.fromEntries(SECRET_ENV_VAR_NAMES.map(name => [name, `marker-${name}-value`]));

        /** The error `loadConfig(source)` throws (the test fails when it does not throw). */
        function thrownError(source: EnvSource): ConfigValidationError {
            try {
                loadConfig(source);
            } catch (error: unknown) {
                if(error instanceof ConfigValidationError) {
                    return error;
                }
                throw error;
            }
            return expect.unreachable('loadConfig should have thrown');
        }

        /** Everything the error exposes: its text, its stack, its serialisation, its code, its name and its whole structure. */
        function everythingExposedBy(error: ConfigValidationError): string[] {
            return [error.message, String(error.stack), JSON.stringify(error), JSON.stringify(error.context), error.code, error.name, inspect(error, { depth: null, showHidden: true })];
        }

        /** The secrets that are set in `source`, as markers. */
        function markersIn(source: TestEnv): string[] {
            return SECRET_ENV_VAR_NAMES.flatMap(name => (source[name] ? [source[name]] : []));
        }

        test('an invalid plain value next to all seven secrets exposes none of the secrets', () => {
            const source = emailEnv({ ...markers, PORT: 'not-a-number', BSKY_HANDLE: 'user.bsky.social' });
            const error = thrownError(source);

            expect(error.context.validationErrors.map(issue => issue.path)).toEqual(['app.port']);
            for(const exposed of everythingExposedBy(error)) {
                for(const marker of markersIn(source)) {
                    expect(exposed).not.toContain(marker);
                }
            }
        });

        // A non-empty secret is always valid (each schema only requires length >= 1), so the only
        // invalid values of a secret are empty and unset. The optional ones are off when empty.
        test.each([
            { name: 'CLAUDE_CODE_OAUTH_TOKEN', path: 'agent.oauthToken',        value: '' },
            { name: 'CLAUDE_CODE_OAUTH_TOKEN', path: 'agent.oauthToken',        value: undefined },
            { name: 'DISCORD_BOT_TOKEN',       path: 'discord.botToken',        value: '' },
            { name: 'DISCORD_BOT_TOKEN',       path: 'discord.botToken',        value: undefined },
            { name: 'EMAIL_PASSWORD',          path: 'email.password',          value: '' },
            { name: 'EMAIL_PASSWORD',          path: 'email.password',          value: undefined },
            { name: 'UTRAQUE_LOCAL_TOKEN',     path: 'agent.gateway.localToken', value: '' },
        ])('an invalid $name ($value) exposes the other secrets nowhere and is itself redacted', ({ name, path: issuePath, value }) => {
            const source = emailEnv({ ...markers, BSKY_HANDLE: 'user.bsky.social', [name]: value });
            const error = thrownError(source);

            expect(error.context.validationErrors).toEqual([{ path: issuePath, message: '[REDACTED]' }]);
            for(const exposed of everythingExposedBy(error)) {
                for(const marker of markersIn(source)) {
                    expect(exposed).not.toContain(marker);
                }
            }
        });
    });

    describe('Presence Config Defaults', () => {
        test('includes default presence config in discord config with exact values', () => {
            const config = loadConfig(makeEnv());

            // Verify presence object structure and exact values
            const presence = config.discord.presence!;
            expect(presence.updateThrottleMs).toBe(12_000);
            expect(presence.idleTimeoutMs).toBe(60_000);
            expect(presence.idleRefreshIntervalMs).toBe(300_000);
        });

        test('enables bsky-discover, bsky-notifications, activity-log idle signals; keeps for-you disabled', () => {
            const idleSignals = loadConfig(makeEnv()).discord.presence?.idleSignals;
            expect(idleSignals).toBeDefined();
            expect(idleSignals!.bskyDiscoverEnabled).toBe(true);
            expect(idleSignals!.bskyForYouEnabled).toBe(false);
            expect(idleSignals!.bskyNotificationsEnabled).toBe(true);
            expect(idleSignals!.activityLogEnabled).toBe(true);
        });

        test('idleSignals cache TTLs are set to schema defaults (30min for bsky, 15min for activity)', () => {
            const idleSignals = loadConfig(makeEnv()).discord.presence?.idleSignals;
            expect(idleSignals).toBeDefined();
            // Schema defaults: 30 min for bsky feeds, 15 min for activity log
            expect(idleSignals!.bskyDiscoverCacheMs).toBe(30 * 60_000);
            expect(idleSignals!.bskyForYouCacheMs).toBe(30 * 60_000);
            expect(idleSignals!.bskyNotificationsCacheMs).toBe(30 * 60_000);
            expect(idleSignals!.activityLogCacheMs).toBe(15 * 60_000);
        });
    });

    describe('Task Board Config Defaults', () => {
        test('includes default task board config in discord config with exact values', () => {
            const taskBoard = loadConfig(makeEnv()).discord.taskBoard!;
            expect(taskBoard.enabled).toBe(true);
            expect(taskBoard.editIntervalMs).toBe(3000);
            expect(taskBoard.refreshIntervalMs).toBe(10_000);
        });
    });

    describe('Type Coercion', () => {
        test('should coerce string ports to numbers', () => {
            const config = loadConfig(makeEnv({ PORT: '9000' }));

            expect(config.app.port).toBe(9000);
        });
    });

    describe('Empty means not configured', () => {
        test.each([
            ['ISAMBARD_MAIN_MODEL', (config: ReturnType<typeof loadConfig>) => config.agent.mainModel, 'opus'],
            ['ISAMBARD_FALLBACK_MODEL', (config: ReturnType<typeof loadConfig>) => config.agent.fallbackModel, 'sonnet'],
        ] as const)('an empty %s gives the default instead of failing validation', (name, pick, expected) => {
            expect(pick(loadConfig(makeEnv({ [name]: '' })))).toBe(expected);
        });

        test.each([
            ['EMAIL_USER', makeEnv({ EMAIL_USER: '', EMAIL_PASSWORD: 'secret-password', WILDDUCK_API_URL: 'https://wildduck.example.com' })],
            ['BSKY_HANDLE', makeEnv({ BSKY_HANDLE: '', BSKY_APP_PASSWORD: 'xxxx-xxxx-xxxx-xxxx' })],
            ['BSKY_APP_PASSWORD', makeEnv({ BSKY_HANDLE: 'user.bsky.social', BSKY_APP_PASSWORD: '' })],
            ['TYPESAFE_API_KEY', makeEnv({ TYPESAFE_API_KEY: '' })],
            ['ZOTERO_API_KEY', makeEnv({ ZOTERO_API_KEY: '' })],
        ])('an empty %s leaves its feature off', (_name, source) => {
            const config = loadConfig(source);

            expect(config.email).toBeUndefined();
            expect(config.bsky).toBeUndefined();
            expect(config.typesafe).toBeUndefined();
            expect(config.zotero).toBeUndefined();
        });

        test('an empty WILDDUCK_API_URL is reported exactly as an unset one', () => {
            expect(thrownMessage(emailEnv({ WILDDUCK_API_URL: '' }))).toBe(thrownMessage(emailEnv({ WILDDUCK_API_URL: undefined })));
            expect(thrownMessage(emailEnv({ WILDDUCK_API_URL: '' }))).toContain('email.wildDuckApiUrl');
        });
    });

    describe('Email Config', () => {
        test('should return email = undefined when EMAIL_USER is not set', () => {
            expect(loadConfig(makeEnv()).email).toBeUndefined();
        });

        test('should load email config when EMAIL_USER is set', () => {
            const config = loadConfig(emailEnv());

            expect(config.email).toBeDefined();
            expect(config.email?.user).toBe('user@rungie.com');
            expect(config.email?.password).toBe('secret-password');
            expect(config.email?.wildDuckApiUrl).toBe('https://wildduck.example.com');
            expect(config.email).not.toHaveProperty('adminDiscordChannelId');
        });

        test('should apply schema defaults when email settings are set', () => {
            const config = loadConfig(emailEnv());

            expect(config.email?.pollFallbackMs).toBe(300_000);
            expect(config.email?.sseReconnectDelayMs).toBe(5000);
            expect(config.email?.maxBodySizeBytes).toBe(50_000);
            expect(config.email?.sendReservoirCapacity).toBe(24);
            expect(config.email?.sendReservoirRefillRatePerHour).toBe(1);
        });

        test('should load top-level adminDiscordUserId when email is set', () => {
            const config = loadConfig(emailEnv());

            expect(config.adminDiscordUserId).toBe('111111111111111111');
        });

        test('should fail validation when WILDDUCK_API_URL is not set', () => {
            expect(() => loadConfig(emailEnv({ WILDDUCK_API_URL: undefined }))).toThrow(/email\.wildDuckApiUrl|wildDuckApiUrl/i);
        });

        test('should fail validation when EMAIL_PASSWORD is not set', () => {
            expect(thrownMessage(emailEnv({ EMAIL_PASSWORD: undefined }))).toContain('email.password');
        });

        test('should wire WILDDUCK_API_URL to config', () => {
            expect(loadConfig(emailEnv({ WILDDUCK_API_URL: 'http://localhost:8080' })).email?.wildDuckApiUrl).toBe('http://localhost:8080');
        });

        test('ignores the email password and URL when EMAIL_USER is not set', () => {
            expect(loadConfig(makeEnv({ EMAIL_PASSWORD: 'secret-password', WILDDUCK_API_URL: 'https://wildduck.example.com' })).email).toBeUndefined();
        });
    });
});

describe('loadConfig - email preview', () => {
    const PREVIEW_KEYS = ['EMAIL_PREVIEW', 'EMAIL_PREVIEW_PORT', 'EMAIL_PREVIEW_PUBLIC_BASE_URL', 'EMAIL_PREVIEW_TTL_HOURS', 'EMAIL_PREVIEW_ALLOWED_LOGINS'];

    test('sets the preview up automatically on port 8787 when nothing is configured', () => {
        expect(loadConfig(emailEnv()).email?.preview).toEqual({ mode: 'auto', port: 8787, ttlHours: 168, inboundTtlHours: 168 });
    });

    test('treats empty values as unset', () => {
        const source = emailEnv(Object.fromEntries(PREVIEW_KEYS.map(key => [key, ''])));

        expect(loadConfig(source).email?.preview).toEqual({ mode: 'auto', port: 8787, ttlHours: 168, inboundTtlHours: 168 });
    });

    test('reads the inbound TTL from EMAIL_PREVIEW_INBOUND_TTL_HOURS, apart from the draft TTL', () => {
        const preview = loadConfig(emailEnv({ EMAIL_PREVIEW_TTL_HOURS: '5', EMAIL_PREVIEW_INBOUND_TTL_HOURS: '24' })).email?.preview;

        expect(preview?.ttlHours).toBe(5);
        expect(preview?.inboundTtlHours).toBe(24);
    });

    test('defaults the inbound TTL to 168 hours when its variable is empty', () => {
        expect(loadConfig(emailEnv({ EMAIL_PREVIEW_INBOUND_TTL_HOURS: '' })).email?.preview?.inboundTtlHours).toBe(168);
    });

    test('fails validation for a zero inbound TTL, naming the setting', () => {
        let caught: unknown;
        try {
            loadConfig(emailEnv({ EMAIL_PREVIEW_INBOUND_TTL_HOURS: '0' }));
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(ConfigValidationError);
        expect(JSON.stringify((caught as ConfigValidationError).context)).toMatch(/email\.preview\.inboundTtlHours/);
    });

    test('turns the preview off with EMAIL_PREVIEW=off', () => {
        expect(loadConfig(emailEnv({ EMAIL_PREVIEW: 'off' })).email?.preview?.mode).toBe('off');
    });

    test('loads every preview setting', () => {
        const source = emailEnv({
            EMAIL_PREVIEW:                 'auto',
            EMAIL_PREVIEW_PORT:            '8791',
            EMAIL_PREVIEW_PUBLIC_BASE_URL: 'https://mac.tailnet.ts.net/',
            EMAIL_PREVIEW_TTL_HOURS:       '24',
            EMAIL_PREVIEW_ALLOWED_LOGINS:  'craig@example.com, other@example.com',
        });

        expect(loadConfig(source).email?.preview).toEqual({
            mode:            'auto',
            port:            8791,
            publicBaseUrl:   'https://mac.tailnet.ts.net',
            ttlHours:        24,
            inboundTtlHours: 168,
            allowedLogins:   ['craig@example.com', 'other@example.com'],
        });
    });

    test.each<[string, string, string, EmailPreviewConfig]>([
        ['only the port', 'EMAIL_PREVIEW_PORT', '8791', { mode: 'auto', port: 8791, ttlHours: 168, inboundTtlHours: 168 }],
        ['only the base URL', 'EMAIL_PREVIEW_PUBLIC_BASE_URL', 'https://mac.tailnet.ts.net', { mode: 'auto', port: 8787, publicBaseUrl: 'https://mac.tailnet.ts.net', ttlHours: 168, inboundTtlHours: 168 }],
        ['only the logins', 'EMAIL_PREVIEW_ALLOWED_LOGINS', 'craig@example.com', { mode: 'auto', port: 8787, ttlHours: 168, inboundTtlHours: 168, allowedLogins: ['craig@example.com'] }],
    ])('accepts %s, defaulting the rest', (_label, key, value, expected) => {
        expect(loadConfig(emailEnv({ [key]: value })).email?.preview).toEqual(expected);
    });

    test('fails validation for an unknown EMAIL_PREVIEW value, naming the setting', () => {
        let caught: unknown;
        try {
            loadConfig(emailEnv({ EMAIL_PREVIEW: 'on' }));
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(ConfigValidationError);
        expect(JSON.stringify((caught as ConfigValidationError).context)).toMatch(/email\.preview\.mode/);
    });

    test('fails validation for an http base URL', () => {
        const source = emailEnv({ EMAIL_PREVIEW_PORT: '8791', EMAIL_PREVIEW_PUBLIC_BASE_URL: 'http://mac.tailnet.ts.net' });

        expect(() => loadConfig(source)).toThrow(ConfigValidationError);
    });

    test('ignores preview settings when email is not configured', () => {
        expect(loadConfig(makeEnv({ EMAIL_PREVIEW_PORT: '8791' })).email).toBeUndefined();
    });
});

describe('loadConfig - vector index', () => {
    test('exposes every vector-index override', () => {
        const source = makeEnv({
            VECTOR_INDEX_ENABLED:     'false',
            VECTOR_INDEX_MODEL_SLUG:  '4b',
            VECTOR_INDEX_MODEL_QUANT: 'Q4_K_M',
        });

        expect(loadConfig(source).vectorIndex).toStrictEqual({
            enabled:    false,
            modelSlug:  '4b',
            modelQuant: 'Q4_K_M',
        });
    });

    test('enables the index with the 0.6b Q8_0 model by default', () => {
        expect(loadConfig(makeEnv()).vectorIndex).toStrictEqual({ enabled: true, modelSlug: '0.6b', modelQuant: 'Q8_0' });
    });

    test('the vector tables live in the main database, so VECTOR_INDEX_DB_PATH is no longer read', () => {
        const config = loadConfig(makeEnv({ VECTOR_INDEX_DB_PATH: '/tmp/vec-test.sqlite' }));

        expect(config.vectorIndex).toStrictEqual({ enabled: true, modelSlug: '0.6b', modelQuant: 'Q8_0' });
        expect(config.storage.dbPath).not.toBe('/tmp/vec-test.sqlite');
    });
});

describe('storage.encryptionKey (#218)', () => {
    test.each([undefined, '', 'not a key', 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc='])('passes %p on as it is, without a check that could stop the start', (key) => {
        expect(loadConfig(makeEnv({ DATABASE_ENCRYPTION_KEY: key })).storage.encryptionKey).toBe(key);
    });
});

describe('storage.dbPath (#155)', () => {
    const defaultPath = path.join(homedir(), 'Library', 'Application Support', 'Isambard', 'isambard.sqlite');

    test('defaults to the absolute path under the home directory, in loadConfig and alone', () => {
        expect(loadConfig(makeEnv()).storage).toEqual({ dbPath: defaultPath });
        expect(loadStorageDbPath({})).toBe(defaultPath);
    });

    test('an empty ISAMBARD_DB_PATH counts as unset', () => {
        expect(loadStorageDbPath({ ISAMBARD_DB_PATH: '' })).toBe(defaultPath);
        expect(loadConfig(makeEnv({ ISAMBARD_DB_PATH: '' })).storage.dbPath).toBe(defaultPath);
    });

    test('ISAMBARD_DB_PATH overrides it', () => {
        const source = { ISAMBARD_DB_PATH: '/srv/izzy/test.sqlite' };
        expect(loadConfig(makeEnv(source)).storage.dbPath).toBe('/srv/izzy/test.sqlite');
        expect(loadStorageDbPath(source)).toBe('/srv/izzy/test.sqlite');
    });

    test('a relative ISAMBARD_DB_PATH is refused', () => {
        const source = { ISAMBARD_DB_PATH: 'isambard.sqlite' };
        const expected = [{ path: 'storage.dbPath', message: 'storage.dbPath must be an absolute path' }];
        let caught: unknown;
        try {
            loadStorageDbPath(source);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(ConfigValidationError);
        expect((caught as ConfigValidationError).message).toBe(`Storage config validation failed: ${JSON.stringify(expected)}`);
        expect(() => loadConfig(makeEnv(source))).toThrow(JSON.stringify(expected));
    });
});

// Session-peers block 5: quota thresholds and the perch ceiling.
describe('loadConfig - Agent Quota Config', () => {
    test('should fall back to the schema defaults when no quota env vars are set', () => {
        expect(loadConfig(makeEnv()).agent.quota).toEqual({ pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] });
    });

    test('should load pollIntervalMs from AGENT_QUOTA_POLL_INTERVAL_MS', () => {
        expect(loadConfig(makeEnv({ AGENT_QUOTA_POLL_INTERVAL_MS: '60000' })).agent.quota.pollIntervalMs).toBe(60_000);
    });

    test('should load perchPauseAtPercent from AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT', () => {
        expect(loadConfig(makeEnv({ AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT: '80' })).agent.quota.perchPauseAtPercent).toBe(80);
    });

    test('should load notifyAtPercents from the comma-separated AGENT_QUOTA_NOTIFY_AT_PERCENTS', () => {
        expect(loadConfig(makeEnv({ AGENT_QUOTA_NOTIFY_AT_PERCENTS: '60,80' })).agent.quota.notifyAtPercents).toEqual([60, 80]);
    });

    test('should reject a perchPauseAtPercent above 100', () => {
        expect(() => loadConfig(makeEnv({ AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT: '150' }))).toThrow(/perchPauseAtPercent|quota/);
    });

    test('enables the local utraque gateway by default', () => {
        expect(loadConfig(makeEnv()).agent.gateway).toEqual({
            enabled: true, baseUrl: 'http://127.0.0.1:8317', reportRequestTimeoutMs: 100_000,
        });
    });

    test('loads the gateway switch, URL, token and timeout from the environment', () => {
        const source = makeEnv({
            UTRAQUE_ENABLED:           'false',
            ANTHROPIC_BASE_URL:        'http://127.0.0.1:9999',
            UTRAQUE_LOCAL_TOKEN:       'local-secret',
            UTRAQUE_REPORT_TIMEOUT_MS: '30000',
        });
        expect(loadConfig(source).agent.gateway).toEqual({
            enabled: false, baseUrl: 'http://127.0.0.1:9999', localToken: 'local-secret', reportRequestTimeoutMs: 30_000,
        });
    });

    test('an empty UTRAQUE_LOCAL_TOKEN is still refused, as before, with the token field redacted', () => {
        expect(thrownMessage(makeEnv({ UTRAQUE_LOCAL_TOKEN: '' }))).toBe('Config validation failed: [{"path":"agent.gateway.localToken","message":"[REDACTED]"}]');
    });
});

describe('loadConfig - Perch Config', () => {
    test('should load perch config when PERCH_ENABLED is true', () => {
        const config = loadConfig(makeEnv({ PERCH_ENABLED: 'true' }));

        expect(config.perch).toBeDefined();
        expect(config.perch?.enabled).toBe(true);
        expect(config.perch?.timezone).toBe(resolveTimezone());
        expect(config.perch?.intervalMinutes).toBe(60);
        expect(config.perch?.slotWindowMinutes).toBe(45);
        expect(config.perch?.testMode).toBeUndefined();
    });

    test('should default interruptGraceMinutes to 2 when PERCH_INTERRUPT_GRACE_MINUTES is unset', () => {
        expect(loadConfig(makeEnv({ PERCH_ENABLED: 'true' })).perch?.interruptGraceMinutes).toBe(2);
    });

    test('should load interruptGraceMinutes from PERCH_INTERRUPT_GRACE_MINUTES', () => {
        expect(loadConfig(makeEnv({ PERCH_ENABLED: 'true', PERCH_INTERRUPT_GRACE_MINUTES: '9' })).perch?.interruptGraceMinutes).toBe(9);
    });

    test('should load perch test mode when triggerOnStartup is true', () => {
        const config = loadConfig(makeEnv({ PERCH_ENABLED: 'true', PERCH_TEST_MODE_TRIGGER_ON_STARTUP: 'true' }));

        expect(config.perch?.testMode).toBeDefined();
        expect(config.perch?.testMode?.triggerOnStartup).toBe(true);
        expect(config.perch?.testMode?.forceSlot).toBeUndefined();
    });

    test('should load perch test mode with forceSlot', () => {
        const config = loadConfig(makeEnv({
            PERCH_ENABLED:                      'true',
            PERCH_TEST_MODE_TRIGGER_ON_STARTUP: 'true',
            PERCH_TEST_MODE_FORCE_SLOT:         'pre-dawn',
        }));

        expect(config.perch?.testMode?.forceSlot).toBe('pre-dawn');
    });

    test('should default perch to enabled when PERCH_ENABLED is unset', () => {
        const config = loadConfig(makeEnv());

        expect(config.perch).toBeDefined();
        expect(config.perch?.enabled).toBe(true);
        expect(config.perch?.testMode).toBeUndefined();
    });

    test('should set perch to undefined when PERCH_ENABLED is false', () => {
        expect(loadConfig(makeEnv({ PERCH_ENABLED: 'false' })).perch).toBeUndefined();
    });

    test('should set testMode to undefined when triggerOnStartup is not true', () => {
        expect(loadConfig(makeEnv({ PERCH_ENABLED: 'true' })).perch?.testMode).toBeUndefined();
    });

    test('should load perch test mode with all options', () => {
        const config = loadConfig(makeEnv({
            PERCH_ENABLED:                      'true',
            PERCH_TEST_MODE_FORCE_SLOT:         'afternoon',
            PERCH_TEST_MODE_TRIGGER_ON_STARTUP: 'true',
        }));

        expect(config.perch?.testMode?.forceSlot).toBe('afternoon');
        expect(config.perch?.testMode?.triggerOnStartup).toBe(true);
    });
});

describe('loadConfig - adminDiscordUserId', () => {
    test('should load top-level adminDiscordUserId when ADMIN_DISCORD_USER_ID is set', () => {
        expect(loadConfig(makeEnv()).adminDiscordUserId).toBe('111111111111111111');
    });

    test('should load adminDiscordUserId independent of email config', () => {
        // EMAIL_USER is NOT set, so email config will be undefined
        const config = loadConfig(makeEnv({ ADMIN_DISCORD_USER_ID: '222222222222222222' }));

        expect(config.email).toBeUndefined();
        expect(config.adminDiscordUserId).toBe('222222222222222222');
    });
});

describe('loadConfig - adminDiscordChannelId', () => {
    test('loads top-level adminDiscordChannelId with email disabled', () => {
        // EMAIL_USER is NOT set, so email config will be undefined
        const config = loadConfig(makeEnv({ ADMIN_DISCORD_CHANNEL_ID: '555555555555555555' }));

        expect(config.adminDiscordChannelId).toBe(channelIdSchema.parse('555555555555555555'));
        expect(config.email).toBeUndefined();
    });
});

describe('loadConfig - Bsky Config', () => {
    test('should return bsky = undefined when BSKY_HANDLE is not set', () => {
        expect(loadConfig(makeEnv()).bsky).toBeUndefined();
    });

    test('should load bsky config when BSKY_HANDLE and BSKY_APP_PASSWORD are set', () => {
        const config = loadConfig(bskyEnv());

        expect(config.bsky).toBeDefined();
        expect(config.bsky?.handle).toBe('user.bsky.social');
        expect(config.bsky?.appPassword).toBe('xxxx-xxxx-xxxx-xxxx');
    });

    test('should apply default serviceUrl when no serviceUrl is provided', () => {
        expect(loadConfig(bskyEnv()).bsky?.serviceUrl).toBe('https://bsky.social');
    });

    test('should not set bsky config when only BSKY_HANDLE is provided (missing BSKY_APP_PASSWORD)', () => {
        expect(loadConfig(makeEnv({ BSKY_HANDLE: 'izzy.rungie.com' })).bsky).toBeUndefined();
    });

    test('should not set bsky config when only BSKY_APP_PASSWORD is provided (missing BSKY_HANDLE)', () => {
        expect(loadConfig(makeEnv({ BSKY_APP_PASSWORD: 'xxxx-xxxx-xxxx-xxxx' })).bsky).toBeUndefined();
    });
});

describe('loadConfig - Typesafe Config', () => {
    test('should return typesafe = undefined when TYPESAFE_API_KEY is not set', () => {
        expect(loadConfig(makeEnv()).typesafe).toBeUndefined();
    });

    test('should return typesafe = undefined when TYPESAFE_API_KEY is an empty string', () => {
        expect(loadConfig(makeEnv({ TYPESAFE_API_KEY: '' })).typesafe).toBeUndefined();
    });

    test('should load typesafe config when TYPESAFE_API_KEY is set', () => {
        const config = loadConfig(makeEnv({ TYPESAFE_API_KEY: 'test-typesafe-key' }));

        expect(config.typesafe).toBeDefined();
        expect(config.typesafe?.apiKey).toBe('test-typesafe-key');
    });
});

describe('loadConfig - Zotero Config', () => {
    const ZOTERO_KEYS = ['ZOTERO_GROUP_ID', 'ZOTERO_USER_ID', 'ZOTERO_MAX_STORED_FILE_BYTES', 'ZOTERO_CROSSREF_MAILTO'];
    const zoteroEnv = (extra?: TestEnv) => makeEnv({ ZOTERO_API_KEY: 'test-zotero-key', ...extra });

    test('returns zotero = undefined when ZOTERO_API_KEY is not set', () => {
        expect(loadConfig(makeEnv()).zotero).toBeUndefined();
    });

    test('returns zotero = undefined when ZOTERO_API_KEY is an empty string', () => {
        expect(loadConfig(makeEnv({ ZOTERO_API_KEY: '' })).zotero).toBeUndefined();
    });

    test('defaults the shared group, Izzy account and stored-file cap when only the key is set', () => {
        expect(loadConfig(zoteroEnv()).zotero).toEqual({
            apiKey:             'test-zotero-key',
            groupId:            6_692_257,
            userId:             21_862_647,
            maxStoredFileBytes: 50 * 1024 * 1024,
        });
    });

    test('treats empty env overrides as unset', () => {
        const source = zoteroEnv(Object.fromEntries(ZOTERO_KEYS.map(key => [key, ''])));

        expect(loadConfig(source).zotero).toEqual({
            apiKey:             'test-zotero-key',
            groupId:            6_692_257,
            userId:             21_862_647,
            maxStoredFileBytes: 50 * 1024 * 1024,
        });
    });

    test('applies every env override', () => {
        const source = zoteroEnv({
            ZOTERO_GROUP_ID:              '42',
            ZOTERO_USER_ID:               '43',
            ZOTERO_MAX_STORED_FILE_BYTES: '1000',
            ZOTERO_CROSSREF_MAILTO:       'izzy@example.com',
        });

        expect(loadConfig(source).zotero).toEqual({
            apiKey:             'test-zotero-key',
            groupId:            42,
            userId:             43,
            maxStoredFileBytes: 1000,
            crossrefMailto:     'izzy@example.com',
        });
    });

    test.each(['ZOTERO_GROUP_ID', 'ZOTERO_USER_ID', 'ZOTERO_MAX_STORED_FILE_BYTES'])('rejects a negative %s as not a positive integer, before the schema sees it', (key) => {
        expect(() => loadConfig(zoteroEnv({ [key]: '-5' }))).toThrow(`env-var: "${key}" should be a positive integer`);
    });

    test('rejects an invalid crossref mailto, naming the setting', () => {
        const source = zoteroEnv({ ZOTERO_CROSSREF_MAILTO: 'not-an-email' });

        expect(() => loadConfig(source)).toThrow(ConfigValidationError);
        expect(() => loadConfig(source)).toThrow(/zotero\.crossrefMailto/);
    });

    test('ignores the Zotero settings when the key is not set', () => {
        expect(loadConfig(makeEnv({ ZOTERO_GROUP_ID: '-5' })).zotero).toBeUndefined();
    });
});

describe('config loader module surface', () => {
    test('exports exactly loadConfig, loadStorageDbPath and the two variable-name lists (the DynamoDB loader is retired)', () => {
        expect(Object.keys(loaderModule).toSorted((a, b) => a.localeCompare(b))).toEqual(['loadConfig', 'loadStorageDbPath', 'PLAIN_ENV_VAR_NAMES', 'SECRET_ENV_VAR_NAMES']);
    });
});

describe('loadConfig - Session Config', () => {
    test('session config has no mode field regardless of SESSION_MODE', () => {
        expect(loadConfig(makeEnv()).session).not.toHaveProperty('mode');
    });

    test('SESSION_MODE is ignored — the flag has been removed', () => {
        expect(loadConfig(makeEnv({ SESSION_MODE: 'oneshot' })).session).not.toHaveProperty('mode');
    });

    test('overrides compact threshold from SESSION_COMPACT_THRESHOLD_PERCENT', () => {
        expect(loadConfig(makeEnv({ SESSION_COMPACT_THRESHOLD_PERCENT: '20' })).session.compactThresholdPercent).toBe(20);
    });

    test('overrides shutdownDeadlineMs from SESSION_SHUTDOWN_DEADLINE_MS', () => {
        expect(loadConfig(makeEnv({ SESSION_SHUTDOWN_DEADLINE_MS: '30000' })).session.shutdownDeadlineMs).toBe(30_000);
    });

    test('defaults shutdownDeadlineMs to 120000 when SESSION_SHUTDOWN_DEADLINE_MS is unset', () => {
        expect(loadConfig(makeEnv()).session.shutdownDeadlineMs).toBe(120_000);
    });

    test('overrides turnWaitMs from SESSION_TURN_WAIT_MS', () => {
        expect(loadConfig(makeEnv({ SESSION_TURN_WAIT_MS: '15000' })).session.shutdownTurnWaitMs).toBe(15_000);
    });

    test('defaults shutdownTurnWaitMs to 60000 when SESSION_TURN_WAIT_MS is unset', () => {
        expect(loadConfig(makeEnv()).session.shutdownTurnWaitMs).toBe(60_000);
    });

    test('overrides dailyCostCeilingUsd from SESSION_DAILY_COST_CEILING_USD', () => {
        expect(loadConfig(makeEnv({ SESSION_DAILY_COST_CEILING_USD: '12.5' })).session.dailyCostCeilingUsd).toBe(12.5);
    });

    test('leaves dailyCostCeilingUsd undefined when SESSION_DAILY_COST_CEILING_USD is unset (ceiling disabled)', () => {
        expect(loadConfig(makeEnv()).session.dailyCostCeilingUsd).toBeUndefined();
    });

    test('defaults session.timezone to the resolved system timezone', () => {
        expect(loadConfig(makeEnv()).session.timezone).toBe(resolveTimezone());
    });

    // Q11: compaction threshold tuner band inputs, all independently optional (see schemas.test.ts).
    test('overrides compactThresholdMinPercent from SESSION_COMPACT_THRESHOLD_MIN_PERCENT', () => {
        expect(loadConfig(makeEnv({ SESSION_COMPACT_THRESHOLD_MIN_PERCENT: '40' })).session.compactThresholdMinPercent).toBe(40);
    });

    test('leaves compactThresholdMinPercent undefined when SESSION_COMPACT_THRESHOLD_MIN_PERCENT is unset', () => {
        expect(loadConfig(makeEnv()).session.compactThresholdMinPercent).toBeUndefined();
    });

    test('overrides compactThresholdMaxPercent from SESSION_COMPACT_THRESHOLD_MAX_PERCENT', () => {
        expect(loadConfig(makeEnv({ SESSION_COMPACT_THRESHOLD_MAX_PERCENT: '80' })).session.compactThresholdMaxPercent).toBe(80);
    });

    test('leaves compactThresholdMaxPercent undefined when SESSION_COMPACT_THRESHOLD_MAX_PERCENT is unset', () => {
        expect(loadConfig(makeEnv()).session.compactThresholdMaxPercent).toBeUndefined();
    });

    test('overrides compactTargetIntervalMs from SESSION_COMPACT_TARGET_INTERVAL_MS', () => {
        expect(loadConfig(makeEnv({ SESSION_COMPACT_TARGET_INTERVAL_MS: '900000' })).session.compactTargetIntervalMs).toBe(900_000);
    });

    test('leaves compactTargetIntervalMs undefined when SESSION_COMPACT_TARGET_INTERVAL_MS is unset', () => {
        expect(loadConfig(makeEnv()).session.compactTargetIntervalMs).toBeUndefined();
    });

    test('overrides reopenTaskWaitMs from SESSION_REOPEN_TASK_WAIT_MS', () => {
        expect(loadConfig(makeEnv({ SESSION_REOPEN_TASK_WAIT_MS: '45000' })).session.reopenTaskWaitMs).toBe(45_000);
    });

    test('defaults reopenTaskWaitMs to 120000 when SESSION_REOPEN_TASK_WAIT_MS is unset', () => {
        expect(loadConfig(makeEnv()).session.reopenTaskWaitMs).toBe(120_000);
    });

    test('rejects a SESSION_REOPEN_TASK_WAIT_MS that is not a positive integer', () => {
        expect(() => loadConfig(makeEnv({ SESSION_REOPEN_TASK_WAIT_MS: '0' }))).toThrow();
    });
});

describe('the environment variable lists (SECRET_ENV_VAR_NAMES, PLAIN_ENV_VAR_NAMES)', () => {
    const secretNames: readonly string[] = SECRET_ENV_VAR_NAMES;
    const plainNames: readonly string[] = PLAIN_ENV_VAR_NAMES;

    /** Every secret, set, so the secret reads behind each switch are reached. */
    const allSecrets: TestEnv = {
        CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token-12345',
        DISCORD_BOT_TOKEN:       'bot-token-123',
        EMAIL_PASSWORD:          'secret-password',
        BSKY_APP_PASSWORD:       'xxxx-xxxx-xxxx-xxxx',
        TYPESAFE_API_KEY:        'test-typesafe-key',
        ZOTERO_API_KEY:          'test-zotero-key',
        DATABASE_ENCRYPTION_KEY: 'test-database-key',
        UTRAQUE_LOCAL_TOKEN:     'local-secret',
    };

    /** The preview settings, all configured. */
    const previewEnv: TestEnv = {
        EMAIL_PREVIEW:                 'auto',
        EMAIL_PREVIEW_PORT:            '8791',
        EMAIL_PREVIEW_PUBLIC_BASE_URL: 'https://mac.tailnet.ts.net',
        EMAIL_PREVIEW_TTL_HOURS:       '24',
        EMAIL_PREVIEW_ALLOWED_LOGINS:  'craig@example.com',
    };

    /** Environments that between them reach every branch of the loader that reads a variable. */
    const branches: [string, TestEnv][] = [
        ['integrations off, perch on',      makeEnv()],
        ['integrations off, perch off',     makeEnv({ PERCH_ENABLED: 'false' })],
        ['perch test mode, forced slot',    makeEnv({ PERCH_TEST_MODE_TRIGGER_ON_STARTUP: 'true', PERCH_TEST_MODE_FORCE_SLOT: 'evening' })],
        ['email on, preview not configured', emailEnv()],
        ['email on, preview configured',    emailEnv(previewEnv)],
        ['Bluesky, TypeSafe and the gateway token', makeEnv({ BSKY_HANDLE: 'user.bsky.social', ...allSecrets })],
        ['Zotero on with every option',     makeEnv({ ZOTERO_API_KEY: 'test-zotero-key', ZOTERO_GROUP_ID: '1', ZOTERO_USER_ID: '2', ZOTERO_MAX_STORED_FILE_BYTES: '1048576', ZOTERO_CROSSREF_MAILTO: 'craig@example.com' })],
    ];

    /** The names the loader reads from `source`, in order (each name once). */
    function namesRead(source: TestEnv): string[] {
        const read = new Set<string>();
        const recording = new Proxy(source, {
            get(target, property) {
                if(typeof property === 'string') {
                    read.add(property);
                }
                return target[property as string];
            },
        });
        loadConfig(recording);
        return [...read];
    }

    test('the secret list is exactly the seven secrets of the 1Password item and the raw gateway token', () => {
        expect([...SECRET_ENV_VAR_NAMES]).toEqual([
            'CLAUDE_CODE_OAUTH_TOKEN',
            'DISCORD_BOT_TOKEN',
            'EMAIL_PASSWORD',
            'BSKY_APP_PASSWORD',
            'TYPESAFE_API_KEY',
            'ZOTERO_API_KEY',
            'DATABASE_ENCRYPTION_KEY',
            'UTRAQUE_LOCAL_TOKEN',
        ]);
    });

    test('no name is on a list twice, and the two lists share no name', () => {
        expect(new Set(secretNames).size).toBe(secretNames.length);
        expect(new Set(plainNames).size).toBe(plainNames.length);
        expect(plainNames.filter(name => secretNames.includes(name))).toEqual([]);
    });

    test.each(branches)('every name the loader reads is on exactly one list: %s', (_branch, source) => {
        const unclassified = namesRead(source).filter(name => !secretNames.includes(name) && !plainNames.includes(name));

        expect(unclassified).toEqual([]);
    });

    test('every name on either list is read on at least one branch', () => {
        const read = new Set(branches.flatMap(([, source]) => namesRead(source)));

        expect([...secretNames, ...plainNames].filter(name => !read.has(name))).toEqual([]);
    });
});

describe('loadConfig - the environment source', () => {
    /** Every name the loader reads, secret or plain. */
    const allNames: readonly string[] = [...SECRET_ENV_VAR_NAMES, ...PLAIN_ENV_VAR_NAMES];
    /** A value for every name that conflicts with whatever a test source holds. */
    const POISON = Object.fromEntries(allNames.map(name => [name, `process-poison-${name}`]));
    const originals = new Map<string, string | undefined>();

    beforeEach(() => {
        for(const name of allNames) {
            originals.set(name, process.env[name]);
        }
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

    test('an explicit source is the only place the loader reads, whatever the process environment holds', () => {
        // Email on, with every preview setting, so the preview helper's reads are covered too.
        const source = emailEnv({
            EMAIL_PREVIEW:                 'auto',
            EMAIL_PREVIEW_PORT:            '8791',
            EMAIL_PREVIEW_PUBLIC_BASE_URL: 'https://mac.tailnet.ts.net',
            EMAIL_PREVIEW_TTL_HOURS:       '24',
            EMAIL_PREVIEW_ALLOWED_LOGINS:  'craig@example.com',
            ZOTERO_API_KEY:                'test-zotero-key',
        });
        const expected = loadConfig(source);
        expect(expected.email?.preview?.port).toBe(8791);

        Object.assign(process.env, POISON);

        expect(loadConfig(source)).toEqual(expected);
        expect(loadStorageDbPath({})).not.toBe('process-poison-ISAMBARD_DB_PATH');
    });

    test('by default the loader reads the process environment', () => {
        for(const name of allNames) {
            delete process.env[name];
        }
        Object.assign(process.env, makeEnv(), {
            ISAMBARD_MAIN_MODEL: 'process-model',
            ZOTERO_API_KEY:      'process-zotero-key',
            ISAMBARD_DB_PATH:    '/process/test.sqlite',
        });

        const config = loadConfig();

        expect(config.agent.mainModel).toBe('process-model');
        expect(config.agent.oauthToken).toBe('test-oauth-token-12345');
        expect(config.zotero?.apiKey).toBe('process-zotero-key');
        expect(config.storage.dbPath).toBe('/process/test.sqlite');
        expect(loadStorageDbPath()).toBe('/process/test.sqlite');
    });
});
