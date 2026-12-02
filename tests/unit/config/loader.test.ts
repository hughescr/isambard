import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { homedir } from 'node:os';
import path from 'node:path';
import { channelIdSchema } from '@/config/discord-ids';
import { loadConfig, loadDynamoDBConfig, loadStorageDbPath, type SstResources, type DynamoDBResources } from '@/config/loader';
import type { EmailPreviewConfig } from '@/config/schemas';
import { ConfigValidationError } from '@/errors/config';
import { resolveTimezone } from '@/utils/time';

/**
 * Helper to create mock SstResources with sensible defaults.
 * Override specific resources by passing partial overrides.
 */
function createMockResources(
    overrides?: Partial<Record<keyof SstResources, { value: string | undefined }>>
): SstResources {
    const defaults: SstResources = {
        NodeEnv:               { value: 'development' },
        LogLevel:              { value: 'info' },
        Port:                  { value: '3000' },
        DiscordBotToken:       { value: 'bot-token-123' },
        DiscordApplicationId:  { value: 'app-id-456' },
        DiscordHomeGuildId:    { value: '111222333444555666' },
        ClaudeCodeOAuthToken:  { value: 'test-oauth-token-12345' },
        IsambardMainModel:     { value: 'sonnet' },
        IsambardFallbackModel: { value: 'sonnet' },
        // Email secrets default to undefined (email config is optional)
        EmailUser:             { value: undefined },
        EmailPassword:         { value: undefined },
        // Admin review surface: top-level and required, independent of email
        AdminDiscordUserId:    { value: '111111111111111111' },
        AdminDiscordChannelId: { value: '987654321098765432' },
        WildDuckApiUrl:        { value: undefined },
        // Bluesky secrets default to undefined (bsky config is optional)
        BskyHandle:            { value: undefined },
        BskyAppPassword:       { value: undefined },
        // Typesafe secret defaults to undefined (typesafe config is optional)
        TypesafeApiKey:        { value: undefined },
        // Zotero secret defaults to undefined (zotero config is optional)
        ZoteroApiKey:          { value: undefined },
        // Planned integrations (not yet implemented):
        // CaldavUrl:          { value: 'https://caldav.example.com' },
        // CaldavUsername:     { value: 'user' },
        // CaldavPassword:     { value: 'password' },
        // BoxClientId:        { value: 'box-client-id' },
        // BoxClientSecret:    { value: 'box-secret' },
    };
    return { ...defaults, ...overrides };
}

/** Minimal email resource overrides for full email config */
function emailResources(extra?: Partial<Record<keyof SstResources, { value: string | undefined }>>) {
    return createMockResources({
        EmailUser:             { value: 'user@rungie.com' },
        EmailPassword:         { value: 'secret-password' },
        AdminDiscordUserId:    { value: '111111111111111111' },
        AdminDiscordChannelId: { value: '987654321098765432' },
        WildDuckApiUrl:        { value: 'https://wildduck.example.com' },
        ...extra,
    });
}

/** Minimal bsky resource overrides for full bsky config */
function bskyResources(extra?: Partial<Record<keyof SstResources, { value: string | undefined }>>) {
    return createMockResources({
        BskyHandle:      { value: 'user.bsky.social' },
        BskyAppPassword: { value: 'xxxx-xxxx-xxxx-xxxx' },
        ...extra,
    });
}

describe('loadConfig', () => {
    describe('Happy Path', () => {
        test('should return properly typed Config object', () => {
            const resources = createMockResources();
            const config = loadConfig(resources);

            // App config
            expect(config.app.nodeEnv).toBe('development');
            expect(config.app.logLevel).toBe('info');
            expect(config.app.port).toBe(3000);

            // Agent config
            expect(config.agent.oauthToken).toBe('test-oauth-token-12345');

            // Discord config
            expect(config.discord.botToken).toBe('bot-token-123');
            expect(config.discord.applicationId).toBe('app-id-456');
            expect(config.discord.taskBoard).toEqual({ enabled: true, editIntervalMs: 3000, refreshIntervalMs: 10_000 });

            // Planned integrations should be undefined
            expect(config.email).toBeUndefined();

            // Browser config is always present (FIX 1: browser: {} added unconditionally)
            expect(config.browser).toBeDefined();
            expect(config.browser?.backend).toBe('auto');
            expect(config.browser?.viewportWidth).toBe(1280);
        });

        test('should map SST Resource names to schema fields correctly', () => {
            const resources = createMockResources({
                NodeEnv: { value: 'production' },
                Port:    { value: '8080' },
            });
            const config = loadConfig(resources);

            expect(config.app.nodeEnv).toBe('production');
            expect(config.app.port).toBe(8080);
        });

        test('should pass custom IsambardMainModel through to config.agent.mainModel', () => {
            const resources = createMockResources({
                IsambardMainModel: { value: 'opus' },
            });
            const config = loadConfig(resources);

            expect(config.agent.mainModel).toBe('opus');
            expect(config.agent.mainModel).not.toBe('sonnet');
        });

        test('should use default mainModel "opus" when IsambardMainModel value is undefined', () => {
            const resources = createMockResources({
                IsambardMainModel: { value: undefined },
            });
            const config = loadConfig(resources);

            expect(config.agent.mainModel).toBe('opus');
        });

        test('should pass custom IsambardFallbackModel through to config.agent.fallbackModel', () => {
            const resources = createMockResources({
                IsambardFallbackModel: { value: 'opus' },
            });
            const config = loadConfig(resources);

            expect(config.agent.fallbackModel).toBe('opus');
            expect(config.agent.fallbackModel).not.toBe('sonnet');
        });

        test('should use default fallbackModel "sonnet" when IsambardFallbackModel value is undefined', () => {
            const resources = createMockResources({
                IsambardFallbackModel: { value: undefined },
            });
            const config = loadConfig(resources);

            expect(config.agent.fallbackModel).toBe('sonnet');
        });
    });

    describe('Missing Resources', () => {
        test.each([
            { field: 'NodeEnv',              expectedPattern: /app\.nodeEnv/ },
            { field: 'DiscordBotToken',      expectedPattern: /discord\.botToken|botToken/ },
            { field: 'ClaudeCodeOAuthToken', expectedPattern: /agent\.oauthToken|oauthToken/ },
        ] as const)('should throw descriptive error when $field is undefined', ({ field, expectedPattern }) => {
            const resources = createMockResources({
                [field]: { value: undefined },
            });

            expect(() => loadConfig(resources)).toThrow(expectedPattern);
        });
    });

    describe('Malformed Values', () => {
        test('should throw error for invalid port: Port', () => {
            const resources = createMockResources({
                Port: { value: 'not-a-number' },
            });

            expect(() => loadConfig(resources)).toThrow(/Expected number|Invalid/i);
        });

        test('should throw error for invalid nodeEnv value', () => {
            const resources = createMockResources({
                NodeEnv: { value: 'invalid-env' },
            });

            expect(() => loadConfig(resources)).toThrow(/Invalid option|expected one of/i);
        });

        test('should throw error for empty ClaudeCodeOAuthToken', () => {
            const resources = createMockResources({
                ClaudeCodeOAuthToken: { value: '' },
            });

            expect(() => loadConfig(resources)).toThrow(/\[REDACTED\]/);
        });
    });

    describe('Secret Redaction (SECURITY CRITICAL)', () => {
        test.each([
            { field: 'DiscordBotToken',      fieldPath: 'discord.botToken' },
            { field: 'ClaudeCodeOAuthToken', fieldPath: 'agent.oauthToken' },
        ])('should show [REDACTED] for sensitive field errors: $fieldPath', ({ field, fieldPath }) => {
            const resources = createMockResources({
                [field]: { value: '' },
            });

            try {
                loadConfig(resources);
                expect.unreachable('Should have thrown an error');
            } catch (error: unknown) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                expect(errorMessage).toContain('[REDACTED]');
                expect(errorMessage).toContain(fieldPath);
            }
        });

        test('should redact based on case-insensitive matching (Token)', () => {
            const resources = createMockResources({
                DiscordBotToken: { value: undefined },
            });

            try {
                loadConfig(resources);
                expect.unreachable('Should have thrown an error');
            } catch (error: unknown) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                expect(errorMessage).toContain('[REDACTED]');
            }
        });

        test('should NOT redact non-sensitive field errors: app.port', () => {
            const resources = createMockResources({
                Port: { value: 'not-a-number' },
            });

            try {
                loadConfig(resources);
                expect.unreachable('Should have thrown an error');
            } catch (error: unknown) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                expect(errorMessage).not.toContain('[REDACTED]');
                expect(errorMessage).toContain('app.port');
                expect(errorMessage).toMatch(/Expected number|Invalid/i);
            }
        });

        test('should handle multiple errors with mixed sensitivity', () => {
            const resources = createMockResources({
                Port:            { value: 'invalid' },  // Non-sensitive
                DiscordBotToken: { value: '' },         // Sensitive
            });

            try {
                loadConfig(resources);
                expect.unreachable('Should have thrown an error');
            } catch (error: unknown) {
                const errorMessage = error instanceof Error ? error.message : String(error);

                // Sensitive fields should be redacted
                expect(errorMessage).toContain('[REDACTED]');
                expect(errorMessage).toContain('discord.botToken');

                // Non-sensitive fields should show actual errors
                expect(errorMessage).toContain('app.port');

                // Should have actual error messages for non-sensitive fields
                const parsed = JSON.parse(errorMessage.replace('Config validation failed: ', ''));
                const portError = parsed.find((item: { path: string }) => item.path === 'app.port');

                expect(portError?.message).not.toBe('[REDACTED]');
            }
        });
    });

    describe('Presence Config Defaults', () => {
        test('includes default presence config in discord config with exact values', () => {
            const resources = createMockResources();
            const config = loadConfig(resources);

            // Verify presence object structure and exact values
            const presence = config.discord.presence!;
            expect(presence.updateThrottleMs).toBe(12_000);
            expect(presence.idleTimeoutMs).toBe(60_000);
            expect(presence.idleRefreshIntervalMs).toBe(300_000);

            // Verify exact numeric values with range checks to catch mutations
            expect(presence.updateThrottleMs).toBeGreaterThan(0);
            expect(presence.updateThrottleMs).toBeLessThanOrEqual(12_000);
            expect(presence.idleTimeoutMs).toBeGreaterThan(0);
            expect(presence.idleTimeoutMs).toBeLessThan(120_000);
            expect(presence.idleRefreshIntervalMs).toBeGreaterThan(0);
            expect(presence.idleRefreshIntervalMs).toBeLessThan(600_000);
        });

        test('enables bsky-discover, bsky-notifications, activity-log idle signals; keeps for-you disabled', () => {
            const resources = createMockResources();
            const config = loadConfig(resources);

            const idleSignals = config.discord.presence?.idleSignals;
            expect(idleSignals).toBeDefined();
            expect(idleSignals!.bskyDiscoverEnabled).toBe(true);
            expect(idleSignals!.bskyForYouEnabled).toBe(false);
            expect(idleSignals!.bskyNotificationsEnabled).toBe(true);
            expect(idleSignals!.activityLogEnabled).toBe(true);
        });

        test('idleSignals cache TTLs are set to schema defaults (30min for bsky, 15min for activity)', () => {
            const resources = createMockResources();
            const config = loadConfig(resources);

            const idleSignals = config.discord.presence?.idleSignals;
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
            const resources = createMockResources();
            const config = loadConfig(resources);

            const taskBoard = config.discord.taskBoard!;
            expect(taskBoard.enabled).toBe(true);
            expect(taskBoard.editIntervalMs).toBe(3000);
            expect(taskBoard.refreshIntervalMs).toBe(10_000);

            expect(taskBoard.editIntervalMs).toBeGreaterThan(0);
            expect(taskBoard.editIntervalMs).toBeLessThan(taskBoard.refreshIntervalMs);
            expect(taskBoard.refreshIntervalMs).toBeLessThan(60_000);
        });
    });

    describe('Type Coercion', () => {
        test('should coerce string ports to numbers', () => {
            const resources = createMockResources({
                Port: { value: '9000' },
            });

            const config = loadConfig(resources);

            expect(config.app.port).toBe(9000);
            expect(typeof config.app.port).toBe('number');
        });

        test('should apply default logLevel when not provided and accept valid values', () => {
            const resourcesWithDefault = createMockResources({
                LogLevel: { value: undefined },
            });
            const configWithDefault = loadConfig(resourcesWithDefault);
            expect(configWithDefault.app.logLevel).toBe('info');

            const resourcesWithDebug = createMockResources({
                LogLevel: { value: 'debug' },
            });
            const configWithDebug = loadConfig(resourcesWithDebug);
            expect(configWithDebug.app.logLevel).toBe('debug');
        });
    });

    describe('Email Config', () => {
        test('should return email = undefined when EmailUser is not set', () => {
            const resources = createMockResources();
            const config = loadConfig(resources);

            expect(config.email).toBeUndefined();
        });

        test('should load email config when EmailUser is set', () => {
            const config = loadConfig(emailResources());

            expect(config.email).toBeDefined();
            expect(config.email?.user).toBe('user@rungie.com');
            expect(config.email?.wildDuckApiUrl).toBe('https://wildduck.example.com');
            expect(config.email).not.toHaveProperty('adminDiscordChannelId');
        });

        test('should apply schema defaults when email secrets are set', () => {
            const config = loadConfig(emailResources());

            expect(config.email?.pollFallbackMs).toBe(300_000);
            expect(config.email?.sseReconnectDelayMs).toBe(5000);
            expect(config.email?.maxBodySizeBytes).toBe(50_000);
            expect(config.email?.sendReservoirCapacity).toBe(24);
            expect(config.email?.sendReservoirRefillRatePerHour).toBe(1);
        });

        test('should load top-level adminDiscordUserId when email is set', () => {
            const config = loadConfig(emailResources());

            expect(config.adminDiscordUserId).toBe('111111111111111111');
            expect(config.adminDiscordUserId.length).toBeGreaterThan(0);
        });

        test('should fail validation when wildDuckApiUrl is not set', () => {
            const resources = emailResources({
                WildDuckApiUrl: { value: undefined },
            });

            expect(() => loadConfig(resources)).toThrow(/email\.wildDuckApiUrl|wildDuckApiUrl/i);
        });

        test('should wire wildDuckApiUrl from resource to config', () => {
            const config = loadConfig(emailResources({
                WildDuckApiUrl: { value: 'http://localhost:8080' },
            }));

            expect(config.email?.wildDuckApiUrl).toBe('http://localhost:8080');
        });
    });
});

// Sequential (not concurrent) because these mutate process.env.
describe('loadConfig - email preview', () => {
    const PREVIEW_KEYS = ['EMAIL_PREVIEW', 'EMAIL_PREVIEW_PORT', 'EMAIL_PREVIEW_PUBLIC_BASE_URL', 'EMAIL_PREVIEW_TTL_HOURS', 'EMAIL_PREVIEW_ALLOWED_LOGINS'];

    afterEach(() => {
        for(const key of PREVIEW_KEYS) {
            delete process.env[key];
        }
    });

    test('sets the preview up automatically on port 8787 when nothing is configured', () => {
        expect(loadConfig(emailResources()).email?.preview).toEqual({ mode: 'auto', port: 8787, ttlHours: 168 });
    });

    test('treats empty values as unset', () => {
        for(const key of PREVIEW_KEYS) {
            process.env[key] = '';
        }

        expect(loadConfig(emailResources()).email?.preview).toEqual({ mode: 'auto', port: 8787, ttlHours: 168 });
    });

    test('turns the preview off with EMAIL_PREVIEW=off', () => {
        process.env.EMAIL_PREVIEW = 'off';

        expect(loadConfig(emailResources()).email?.preview?.mode).toBe('off');
    });

    test('loads every preview setting', () => {
        process.env.EMAIL_PREVIEW = 'auto';
        process.env.EMAIL_PREVIEW_PORT = '8791';
        process.env.EMAIL_PREVIEW_PUBLIC_BASE_URL = 'https://mac.tailnet.ts.net/';
        process.env.EMAIL_PREVIEW_TTL_HOURS = '24';
        process.env.EMAIL_PREVIEW_ALLOWED_LOGINS = 'craig@example.com, other@example.com';

        expect(loadConfig(emailResources()).email?.preview).toEqual({
            mode:          'auto',
            port:          8791,
            publicBaseUrl: 'https://mac.tailnet.ts.net',
            ttlHours:      24,
            allowedLogins: ['craig@example.com', 'other@example.com'],
        });
    });

    test.each<[string, string, string, EmailPreviewConfig]>([
        ['only the port', 'EMAIL_PREVIEW_PORT', '8791', { mode: 'auto', port: 8791, ttlHours: 168 }],
        ['only the base URL', 'EMAIL_PREVIEW_PUBLIC_BASE_URL', 'https://mac.tailnet.ts.net', { mode: 'auto', port: 8787, publicBaseUrl: 'https://mac.tailnet.ts.net', ttlHours: 168 }],
        ['only the logins', 'EMAIL_PREVIEW_ALLOWED_LOGINS', 'craig@example.com', { mode: 'auto', port: 8787, ttlHours: 168, allowedLogins: ['craig@example.com'] }],
    ])('accepts %s, defaulting the rest', (_label, key, value, expected) => {
        process.env[key] = value;

        expect(loadConfig(emailResources()).email?.preview).toEqual(expected);
    });

    test('fails validation for an unknown EMAIL_PREVIEW value, naming the setting', () => {
        process.env.EMAIL_PREVIEW = 'on';

        let caught: unknown;
        try {
            loadConfig(emailResources());
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(ConfigValidationError);
        expect(JSON.stringify((caught as ConfigValidationError).context)).toMatch(/email\.preview\.mode/);
    });

    test('fails validation for an http base URL', () => {
        process.env.EMAIL_PREVIEW_PORT = '8791';
        process.env.EMAIL_PREVIEW_PUBLIC_BASE_URL = 'http://mac.tailnet.ts.net';

        expect(() => loadConfig(emailResources())).toThrow(ConfigValidationError);
    });

    test('ignores preview settings when email is not configured', () => {
        process.env.EMAIL_PREVIEW_PORT = '8791';

        expect(loadConfig(createMockResources()).email).toBeUndefined();
    });
});

describe('loadConfig - vector index', () => {
    afterEach(() => {
        for(const key of [
            'VECTOR_INDEX_ENABLED',
            'VECTOR_INDEX_DB_PATH',
            'VECTOR_INDEX_MODEL_SLUG',
            'VECTOR_INDEX_MODEL_QUANT',
        ]) {
            delete process.env[key];
        }
    });

    test('exposes every vector-index override', () => {
        process.env.VECTOR_INDEX_ENABLED = 'false';
        process.env.VECTOR_INDEX_DB_PATH = '/tmp/vec-test.sqlite';
        process.env.VECTOR_INDEX_MODEL_SLUG = '4b';
        process.env.VECTOR_INDEX_MODEL_QUANT = 'Q4_K_M';

        expect(loadConfig(createMockResources()).vectorIndex).toEqual({
            enabled:    false,
            dbPath:     '/tmp/vec-test.sqlite',
            modelSlug:  '4b',
            modelQuant: 'Q4_K_M',
        });
    });
});

// Sequential (not concurrent) because these mutate process.env.
describe('storage.dbPath (#155)', () => {
    const defaultPath = path.join(homedir(), 'Library', 'Application Support', 'Isambard', 'isambard.sqlite');

    afterEach(() => {
        delete process.env.ISAMBARD_DB_PATH;
    });

    test('defaults to the absolute path under the home directory, in loadConfig and alone', () => {
        expect(loadConfig(createMockResources()).storage).toEqual({ dbPath: defaultPath });
        expect(loadStorageDbPath()).toBe(defaultPath);
    });

    test('an empty ISAMBARD_DB_PATH counts as unset', () => {
        process.env.ISAMBARD_DB_PATH = '';
        expect(loadStorageDbPath()).toBe(defaultPath);
    });

    test('ISAMBARD_DB_PATH overrides it', () => {
        process.env.ISAMBARD_DB_PATH = '/srv/izzy/test.sqlite';
        expect(loadConfig(createMockResources()).storage.dbPath).toBe('/srv/izzy/test.sqlite');
        expect(loadStorageDbPath()).toBe('/srv/izzy/test.sqlite');
    });

    test('a relative ISAMBARD_DB_PATH is refused', () => {
        process.env.ISAMBARD_DB_PATH = 'isambard.sqlite';
        const expected = [{ path: 'storage.dbPath', message: 'storage.dbPath must be an absolute path' }];
        let caught: unknown;
        try {
            loadStorageDbPath();
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(ConfigValidationError);
        expect((caught as ConfigValidationError).message).toBe(`Storage config validation failed: ${JSON.stringify(expected)}`);
        expect(() => loadConfig(createMockResources())).toThrow(JSON.stringify(expected));
    });
});

// Session-peers block 5: quota thresholds and the perch ceiling. Sequential (not concurrent)
// because these mutate process.env.
describe('loadConfig - Agent Quota Config', () => {
    afterEach(() => {
        delete process.env.AGENT_QUOTA_POLL_INTERVAL_MS;
        delete process.env.AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT;
        delete process.env.AGENT_QUOTA_NOTIFY_AT_PERCENTS;
        delete process.env.UTRAQUE_ENABLED;
        delete process.env.ANTHROPIC_BASE_URL;
        delete process.env.UTRAQUE_LOCAL_TOKEN;
        delete process.env.UTRAQUE_REPORT_TIMEOUT_MS;
    });

    test('should fall back to the schema defaults when no quota env vars are set', () => {
        const config = loadConfig(createMockResources());

        expect(config.agent.quota).toEqual({ pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] });
    });

    test('should load pollIntervalMs from AGENT_QUOTA_POLL_INTERVAL_MS', () => {
        process.env.AGENT_QUOTA_POLL_INTERVAL_MS = '60000';

        expect(loadConfig(createMockResources()).agent.quota.pollIntervalMs).toBe(60_000);
    });

    test('should load perchPauseAtPercent from AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT', () => {
        process.env.AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT = '80';

        expect(loadConfig(createMockResources()).agent.quota.perchPauseAtPercent).toBe(80);
    });

    test('should load notifyAtPercents from the comma-separated AGENT_QUOTA_NOTIFY_AT_PERCENTS', () => {
        process.env.AGENT_QUOTA_NOTIFY_AT_PERCENTS = '60,80';

        expect(loadConfig(createMockResources()).agent.quota.notifyAtPercents).toEqual([60, 80]);
    });

    test('should reject a perchPauseAtPercent above 100', () => {
        process.env.AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT = '150';

        expect(() => loadConfig(createMockResources())).toThrow(/perchPauseAtPercent|quota/);
    });

    test('enables the local utraque gateway by default', () => {
        expect(loadConfig(createMockResources()).agent.gateway).toEqual({
            enabled: true, baseUrl: 'http://127.0.0.1:8317', reportRequestTimeoutMs: 100_000,
        });
    });

    test('loads the gateway switch, URL, token and timeout from the environment', () => {
        process.env.UTRAQUE_ENABLED = 'false';
        process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9999';
        process.env.UTRAQUE_LOCAL_TOKEN = 'local-secret';
        process.env.UTRAQUE_REPORT_TIMEOUT_MS = '30000';
        expect(loadConfig(createMockResources()).agent.gateway).toEqual({
            enabled: false, baseUrl: 'http://127.0.0.1:9999', localToken: 'local-secret', reportRequestTimeoutMs: 30_000,
        });
    });
});

// Perch Config tests run sequentially (not concurrent) because they mutate process.env
describe('loadConfig - Perch Config', () => {
    afterEach(() => {
        delete process.env.PERCH_ENABLED;
        delete process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP;
        delete process.env.PERCH_TEST_MODE_FORCE_SLOT;
        delete process.env.PERCH_INTERRUPT_GRACE_MINUTES;
    });

    test('should load perch config when PERCH_ENABLED is true', () => {
        process.env.PERCH_ENABLED = 'true';
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch).toBeDefined();
        expect(config.perch?.enabled).toBe(true);
        expect(config.perch?.timezone).toBe(resolveTimezone());
        expect(config.perch?.intervalMinutes).toBe(60);
        expect(config.perch?.slotWindowMinutes).toBe(45);
        expect(config.perch?.testMode).toBeUndefined();
    });

    test('should default interruptGraceMinutes to 2 when PERCH_INTERRUPT_GRACE_MINUTES is unset', () => {
        process.env.PERCH_ENABLED = 'true';
        delete process.env.PERCH_INTERRUPT_GRACE_MINUTES;
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch?.interruptGraceMinutes).toBe(2);
    });

    test('should load interruptGraceMinutes from PERCH_INTERRUPT_GRACE_MINUTES', () => {
        process.env.PERCH_ENABLED = 'true';
        process.env.PERCH_INTERRUPT_GRACE_MINUTES = '9';
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch?.interruptGraceMinutes).toBe(9);
    });

    test('should load perch test mode when triggerOnStartup is true', () => {
        process.env.PERCH_ENABLED = 'true';
        process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP = 'true';
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch?.testMode).toBeDefined();
        expect(config.perch?.testMode?.triggerOnStartup).toBe(true);
        expect(config.perch?.testMode?.forceSlot).toBeUndefined();
    });

    test('should load perch test mode with forceSlot', () => {
        process.env.PERCH_ENABLED = 'true';
        process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP = 'true';
        process.env.PERCH_TEST_MODE_FORCE_SLOT = 'pre-dawn';
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch?.testMode?.forceSlot).toBe('pre-dawn');
    });

    test('should default perch to enabled when PERCH_ENABLED is undefined', () => {
        delete process.env.PERCH_ENABLED;
        const resources = createMockResources();
        const config = loadConfig(resources);

        // With the new default, undefined becomes 'true'
        expect(config.perch).toBeDefined();
        expect(config.perch?.enabled).toBe(true);
    });

    test('should set perch to undefined when PERCH_ENABLED is false', () => {
        process.env.PERCH_ENABLED = 'false';
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch).toBeUndefined();
    });

    test('should handle undefined PERCH_ENABLED env var (default behavior)', () => {
        delete process.env.PERCH_ENABLED;
        const resources = createMockResources();

        expect(() => loadConfig(resources)).not.toThrow();
        const config = loadConfig(resources);
        // With the new default, undefined becomes 'true'
        expect(config.perch).toBeDefined();
        expect(config.perch?.enabled).toBe(true);
    });

    test('should handle undefined PERCH_TEST_MODE_TRIGGER_ON_STARTUP (default behavior)', () => {
        process.env.PERCH_ENABLED = 'true';
        delete process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP;
        const resources = createMockResources();

        expect(() => loadConfig(resources)).not.toThrow();
        const config = loadConfig(resources);
        expect(config.perch?.testMode).toBeUndefined();
    });

    test('should handle PERCH_ENABLED = undefined and not throw', () => {
        delete process.env.PERCH_ENABLED;
        const resources = createMockResources();

        const config = loadConfig(resources);
        // Should not throw, and perch should be enabled (default)
        expect(config.perch).toBeDefined();
        expect(config.perch?.enabled).toBe(true);
    });

    test('should handle both PERCH_ENABLED and PERCH_TEST_MODE_TRIGGER_ON_STARTUP = undefined', () => {
        delete process.env.PERCH_ENABLED;
        delete process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP;
        const resources = createMockResources();

        const config = loadConfig(resources);
        // Should not throw, and perch should be enabled (default) with no test mode (default)
        expect(config.perch).toBeDefined();
        expect(config.perch?.enabled).toBe(true);
        expect(config.perch?.testMode).toBeUndefined();
    });

    test('should load perch test mode with triggerOnStartup = true', () => {
        process.env.PERCH_ENABLED = 'true';
        process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP = 'true';
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch?.testMode?.triggerOnStartup).toBe(true);
    });

    test('should set testMode to undefined when triggerOnStartup is not true', () => {
        process.env.PERCH_ENABLED = 'true';
        delete process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP;
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch?.testMode).toBeUndefined();
    });

    test('should load perch test mode with all options', () => {
        process.env.PERCH_ENABLED = 'true';
        process.env.PERCH_TEST_MODE_FORCE_SLOT = 'afternoon';
        process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP = 'true';
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.perch?.testMode?.forceSlot).toBe('afternoon');
        expect(config.perch?.testMode?.triggerOnStartup).toBe(true);
    });

    test('should handle undefined PERCH_TEST_MODE_FORCE_SLOT env var', () => {
        process.env.PERCH_ENABLED = 'true';
        process.env.PERCH_TEST_MODE_TRIGGER_ON_STARTUP = 'true';
        delete process.env.PERCH_TEST_MODE_FORCE_SLOT;
        const resources = createMockResources();

        expect(() => loadConfig(resources)).not.toThrow();
        const config = loadConfig(resources);
        expect(config.perch?.testMode?.triggerOnStartup).toBe(true);
        expect(config.perch?.testMode?.forceSlot).toBeUndefined();
    });
});

describe('loadConfig - adminDiscordUserId', () => {
    test('should throw when AdminDiscordUserId is not set (now required)', () => {
        const resources = createMockResources({
            AdminDiscordUserId: { value: undefined },
        });

        expect(() => loadConfig(resources)).toThrow(/adminDiscordUserId/i);
    });

    test('should load top-level adminDiscordUserId when AdminDiscordUserId is set', () => {
        const resources = createMockResources({
            AdminDiscordUserId: { value: '111111111111111111' },
        });
        const config = loadConfig(resources);

        expect(config.adminDiscordUserId).toBe('111111111111111111');
    });

    test('should load adminDiscordUserId independent of email config', () => {
        const resources = createMockResources({
            AdminDiscordUserId: { value: '222222222222222222' },
            // EmailUser is NOT set — email config will be undefined
        });
        const config = loadConfig(resources);

        expect(config.email).toBeUndefined();
        expect(config.adminDiscordUserId).toBe('222222222222222222');
    });
});

describe('loadConfig - adminDiscordChannelId', () => {
    test('should throw when AdminDiscordChannelId is not set (required at top level)', () => {
        const resources = createMockResources({
            AdminDiscordChannelId: { value: undefined },
        });

        expect(() => loadConfig(resources)).toThrow(/adminDiscordChannelId/i);
    });

    test('loads top-level adminDiscordChannelId with email disabled', () => {
        const resources = createMockResources({
            AdminDiscordChannelId: { value: '555555555555555555' },
            // EmailUser is NOT set — email config will be undefined
        });
        const config = loadConfig(resources);

        expect(config.adminDiscordChannelId).toBe(channelIdSchema.parse('555555555555555555'));
        expect(config.email).toBeUndefined();
    });
});

describe('loadConfig - Bsky Config', () => {
    test('should return bsky = undefined when BskyHandle is not set', () => {
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.bsky).toBeUndefined();
    });

    test('should load bsky config when BskyHandle and BskyAppPassword are set', () => {
        const config = loadConfig(bskyResources());

        expect(config.bsky).toBeDefined();
        expect(config.bsky?.handle).toBe('user.bsky.social');
        expect(config.bsky?.appPassword).toBe('xxxx-xxxx-xxxx-xxxx');
    });

    test('should apply default serviceUrl when no serviceUrl is provided', () => {
        const config = loadConfig(bskyResources());

        expect(config.bsky?.serviceUrl).toBe('https://bsky.social');
    });

    test('should not set bsky config when only BskyHandle is provided (missing BskyAppPassword)', () => {
        const resources = createMockResources({
            BskyHandle: { value: 'izzy.rungie.com' },
            // BskyAppPassword remains undefined
        });
        const config = loadConfig(resources);
        expect(config.bsky).toBeUndefined();
    });
});

describe('loadConfig - Typesafe Config', () => {
    test('should return typesafe = undefined when TypesafeApiKey is not set', () => {
        const resources = createMockResources();
        const config = loadConfig(resources);

        expect(config.typesafe).toBeUndefined();
    });

    test('should return typesafe = undefined when TypesafeApiKey is an empty string', () => {
        const resources = createMockResources({ TypesafeApiKey: { value: '' } });
        const config = loadConfig(resources);

        expect(config.typesafe).toBeUndefined();
    });

    test('should load typesafe config when TypesafeApiKey is set', () => {
        const resources = createMockResources({ TypesafeApiKey: { value: 'test-typesafe-key' } });
        const config = loadConfig(resources);

        expect(config.typesafe).toBeDefined();
        expect(config.typesafe?.apiKey).toBe('test-typesafe-key');
    });
});

// Sequential (not concurrent) because these mutate process.env.
describe('loadConfig - Zotero Config', () => {
    const ZOTERO_KEYS = ['ZOTERO_GROUP_ID', 'ZOTERO_USER_ID', 'ZOTERO_MAX_STORED_FILE_BYTES', 'ZOTERO_CROSSREF_MAILTO'];
    const zoteroResources = () => createMockResources({ ZoteroApiKey: { value: 'test-zotero-key' } });

    afterEach(() => {
        for(const key of ZOTERO_KEYS) {
            delete process.env[key];
        }
    });

    test('returns zotero = undefined when ZoteroApiKey is not set', () => {
        expect(loadConfig(createMockResources()).zotero).toBeUndefined();
    });

    test('returns zotero = undefined when ZoteroApiKey is an empty string', () => {
        expect(loadConfig(createMockResources({ ZoteroApiKey: { value: '' } })).zotero).toBeUndefined();
    });

    test('defaults the shared group, Izzy account and stored-file cap when only the key is set', () => {
        expect(loadConfig(zoteroResources()).zotero).toEqual({
            apiKey:             'test-zotero-key',
            groupId:            6_692_257,
            userId:             21_862_647,
            maxStoredFileBytes: 50 * 1024 * 1024,
        });
    });

    test('treats empty env overrides as unset', () => {
        for(const key of ZOTERO_KEYS) {
            process.env[key] = '';
        }

        expect(loadConfig(zoteroResources()).zotero).toEqual({
            apiKey:             'test-zotero-key',
            groupId:            6_692_257,
            userId:             21_862_647,
            maxStoredFileBytes: 50 * 1024 * 1024,
        });
    });

    test('applies every env override', () => {
        process.env.ZOTERO_GROUP_ID = '42';
        process.env.ZOTERO_USER_ID = '43';
        process.env.ZOTERO_MAX_STORED_FILE_BYTES = '1000';
        process.env.ZOTERO_CROSSREF_MAILTO = 'izzy@example.com';

        expect(loadConfig(zoteroResources()).zotero).toEqual({
            apiKey:             'test-zotero-key',
            groupId:            42,
            userId:             43,
            maxStoredFileBytes: 1000,
            crossrefMailto:     'izzy@example.com',
        });
    });

    test.each(['ZOTERO_GROUP_ID', 'ZOTERO_USER_ID', 'ZOTERO_MAX_STORED_FILE_BYTES'])('rejects a non-positive %s', (key) => {
        process.env[key] = '-5';

        expect(() => loadConfig(zoteroResources())).toThrow();
    });

    test('rejects an invalid crossref mailto, naming the setting', () => {
        process.env.ZOTERO_CROSSREF_MAILTO = 'not-an-email';

        expect(() => loadConfig(zoteroResources())).toThrow(ConfigValidationError);
        expect(() => loadConfig(zoteroResources())).toThrow(/zotero\.crossrefMailto/);
    });

    test('redacts an apiKey validation issue', () => {
        const resources = createMockResources({ ZoteroApiKey: { value: 123 as unknown as string } });

        try {
            loadConfig(resources);
            expect.unreachable('Should have thrown an error');
        } catch (error: unknown) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            expect(errorMessage).toContain('zotero.apiKey');
            expect(errorMessage).toContain('[REDACTED]');
            expect(errorMessage).not.toMatch(/expected string/i);
        }
    });
});

describe('loadDynamoDBConfig', () => {
    test('should load valid DynamoDB configuration', () => {
        const resources: DynamoDBResources = {
            IsambardMemory: { name: 'IsambardMemory' },
        };
        const config = loadDynamoDBConfig(resources);
        expect(config.tableName).toBe('IsambardMemory');
    });

    test('should throw on missing tableName', () => {
        const resources: DynamoDBResources = {
            IsambardMemory: { name: '' },
        };
        expect(() => loadDynamoDBConfig(resources)).toThrow('DynamoDB config validation failed');
        try {
            loadDynamoDBConfig(resources);
        } catch (error) {
            expect(error).toBeInstanceOf(ConfigValidationError);
            expect((error as ConfigValidationError).context.validationErrors[0]?.path).toBe('tableName');
        }
    });

    test('should handle different table names', () => {
        const resources: DynamoDBResources = {
            IsambardMemory: { name: 'CustomTableName' },
        };
        const config = loadDynamoDBConfig(resources);
        expect(config.tableName).toBe('CustomTableName');
    });
});

/** Restores `process.env[name]` to `original` (deleting the key when `original` is `undefined`), keeping each session-config env-var restore in `afterEach` below a single call. */
function restoreEnv(name: string, original: string | undefined): void {
    if(original === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = original;
    }
}

describe('loadConfig - Session Config', () => {
    let originalSessionMode: string | undefined;
    let originalCompactThresholdPercent: string | undefined;
    let originalShutdownDeadlineMs: string | undefined;
    let originalTurnWaitMs: string | undefined;
    let originalDailyCostCeilingUsd: string | undefined;
    let originalCompactThresholdMinPercent: string | undefined;
    let originalCompactThresholdMaxPercent: string | undefined;
    let originalCompactTargetIntervalMs: string | undefined;
    let originalReopenTaskWaitMs: string | undefined;

    beforeEach(() => {
        originalReopenTaskWaitMs = process.env.SESSION_REOPEN_TASK_WAIT_MS;
        originalSessionMode = process.env.SESSION_MODE;
        originalCompactThresholdPercent = process.env.SESSION_COMPACT_THRESHOLD_PERCENT;
        originalShutdownDeadlineMs = process.env.SESSION_SHUTDOWN_DEADLINE_MS;
        originalTurnWaitMs = process.env.SESSION_TURN_WAIT_MS;
        originalDailyCostCeilingUsd = process.env.SESSION_DAILY_COST_CEILING_USD;
        originalCompactThresholdMinPercent = process.env.SESSION_COMPACT_THRESHOLD_MIN_PERCENT;
        originalCompactThresholdMaxPercent = process.env.SESSION_COMPACT_THRESHOLD_MAX_PERCENT;
        originalCompactTargetIntervalMs = process.env.SESSION_COMPACT_TARGET_INTERVAL_MS;
    });

    afterEach(() => {
        restoreEnv('SESSION_MODE', originalSessionMode);
        restoreEnv('SESSION_COMPACT_THRESHOLD_PERCENT', originalCompactThresholdPercent);
        restoreEnv('SESSION_SHUTDOWN_DEADLINE_MS', originalShutdownDeadlineMs);
        restoreEnv('SESSION_TURN_WAIT_MS', originalTurnWaitMs);
        restoreEnv('SESSION_DAILY_COST_CEILING_USD', originalDailyCostCeilingUsd);
        restoreEnv('SESSION_COMPACT_THRESHOLD_MIN_PERCENT', originalCompactThresholdMinPercent);
        restoreEnv('SESSION_COMPACT_THRESHOLD_MAX_PERCENT', originalCompactThresholdMaxPercent);
        restoreEnv('SESSION_COMPACT_TARGET_INTERVAL_MS', originalCompactTargetIntervalMs);
        restoreEnv('SESSION_REOPEN_TASK_WAIT_MS', originalReopenTaskWaitMs);
    });

    test('session config has no mode field regardless of SESSION_MODE', () => {
        delete process.env.SESSION_MODE;
        expect(loadConfig(createMockResources()).session).not.toHaveProperty('mode');
    });

    test('SESSION_MODE is ignored — the flag has been removed', () => {
        process.env.SESSION_MODE = 'oneshot';
        expect(loadConfig(createMockResources()).session).not.toHaveProperty('mode');
    });

    test('overrides compact threshold from SESSION_COMPACT_THRESHOLD_PERCENT', () => {
        process.env.SESSION_COMPACT_THRESHOLD_PERCENT = '20';
        expect(loadConfig(createMockResources()).session.compactThresholdPercent).toBe(20);
    });

    test('overrides shutdownDeadlineMs from SESSION_SHUTDOWN_DEADLINE_MS', () => {
        process.env.SESSION_SHUTDOWN_DEADLINE_MS = '30000';
        expect(loadConfig(createMockResources()).session.shutdownDeadlineMs).toBe(30_000);
    });

    test('defaults shutdownDeadlineMs to 120000 when SESSION_SHUTDOWN_DEADLINE_MS is unset', () => {
        delete process.env.SESSION_SHUTDOWN_DEADLINE_MS;
        expect(loadConfig(createMockResources()).session.shutdownDeadlineMs).toBe(120_000);
    });

    test('overrides turnWaitMs from SESSION_TURN_WAIT_MS', () => {
        process.env.SESSION_TURN_WAIT_MS = '15000';
        expect(loadConfig(createMockResources()).session.shutdownTurnWaitMs).toBe(15_000);
    });

    test('defaults shutdownTurnWaitMs to 60000 when SESSION_TURN_WAIT_MS is unset', () => {
        delete process.env.SESSION_TURN_WAIT_MS;
        expect(loadConfig(createMockResources()).session.shutdownTurnWaitMs).toBe(60_000);
    });

    test('overrides dailyCostCeilingUsd from SESSION_DAILY_COST_CEILING_USD', () => {
        process.env.SESSION_DAILY_COST_CEILING_USD = '12.5';
        expect(loadConfig(createMockResources()).session.dailyCostCeilingUsd).toBe(12.5);
    });

    test('leaves dailyCostCeilingUsd undefined when SESSION_DAILY_COST_CEILING_USD is unset (ceiling disabled)', () => {
        delete process.env.SESSION_DAILY_COST_CEILING_USD;
        expect(loadConfig(createMockResources()).session.dailyCostCeilingUsd).toBeUndefined();
    });

    test('defaults session.timezone to the resolved system timezone', () => {
        expect(loadConfig(createMockResources()).session.timezone).toBe(resolveTimezone());
    });

    // Q11: compaction threshold tuner band inputs, all independently optional (see schemas.test.ts).
    test('overrides compactThresholdMinPercent from SESSION_COMPACT_THRESHOLD_MIN_PERCENT', () => {
        process.env.SESSION_COMPACT_THRESHOLD_MIN_PERCENT = '40';
        expect(loadConfig(createMockResources()).session.compactThresholdMinPercent).toBe(40);
    });

    test('leaves compactThresholdMinPercent undefined when SESSION_COMPACT_THRESHOLD_MIN_PERCENT is unset', () => {
        delete process.env.SESSION_COMPACT_THRESHOLD_MIN_PERCENT;
        expect(loadConfig(createMockResources()).session.compactThresholdMinPercent).toBeUndefined();
    });

    test('overrides compactThresholdMaxPercent from SESSION_COMPACT_THRESHOLD_MAX_PERCENT', () => {
        process.env.SESSION_COMPACT_THRESHOLD_MAX_PERCENT = '80';
        expect(loadConfig(createMockResources()).session.compactThresholdMaxPercent).toBe(80);
    });

    test('leaves compactThresholdMaxPercent undefined when SESSION_COMPACT_THRESHOLD_MAX_PERCENT is unset', () => {
        delete process.env.SESSION_COMPACT_THRESHOLD_MAX_PERCENT;
        expect(loadConfig(createMockResources()).session.compactThresholdMaxPercent).toBeUndefined();
    });

    test('overrides compactTargetIntervalMs from SESSION_COMPACT_TARGET_INTERVAL_MS', () => {
        process.env.SESSION_COMPACT_TARGET_INTERVAL_MS = '900000';
        expect(loadConfig(createMockResources()).session.compactTargetIntervalMs).toBe(900_000);
    });

    test('leaves compactTargetIntervalMs undefined when SESSION_COMPACT_TARGET_INTERVAL_MS is unset', () => {
        delete process.env.SESSION_COMPACT_TARGET_INTERVAL_MS;
        expect(loadConfig(createMockResources()).session.compactTargetIntervalMs).toBeUndefined();
    });

    test('overrides reopenTaskWaitMs from SESSION_REOPEN_TASK_WAIT_MS', () => {
        process.env.SESSION_REOPEN_TASK_WAIT_MS = '45000';
        expect(loadConfig(createMockResources()).session.reopenTaskWaitMs).toBe(45_000);
    });

    test('defaults reopenTaskWaitMs to 120000 when SESSION_REOPEN_TASK_WAIT_MS is unset', () => {
        delete process.env.SESSION_REOPEN_TASK_WAIT_MS;
        expect(loadConfig(createMockResources()).session.reopenTaskWaitMs).toBe(120_000);
    });

    test('rejects a SESSION_REOPEN_TASK_WAIT_MS that is not a positive integer', () => {
        process.env.SESSION_REOPEN_TASK_WAIT_MS = '0';
        expect(() => loadConfig(createMockResources())).toThrow();
    });
});
