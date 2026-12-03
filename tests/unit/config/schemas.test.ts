import { describe, test, expect } from 'bun:test';
import { homedir } from 'node:os';
import path from 'node:path';
import { channelIdSchema } from '@/config/discord-ids';
import {
    appConfigSchema,
    agentConfigSchema,
    agentGatewayConfigSchema,
    emailConfigSchema,
    emailPreviewConfigSchema,
    discordConfigSchema,
    bskyConfigSchema,
    browserConfigSchema,
    configSchema,
    quotaConfigSchema,
    perchConfigSchema,
    vectorIndexConfigSchema,
    idleSignalsConfigSchema,
    sessionConfigSchema,
    TaskBoardConfigSchema,
    DEFAULT_TASK_BOARD_CONFIG,
    guildIdSchema,
    typesafeConfigSchema,
    zoteroConfigSchema,
    storageConfigSchema,
    defaultStorageDbPath
} from '@/config/schemas';
import * as schemasModule from '@/config/schemas';
import { createGuildId } from '@/integrations/discord/types';
import { resolveTimezone } from '@/utils/time';

describe('guildIdSchema', () => {
    test.each(['', 'guild123'])('rejects %p with the canonical decimal-snowflake message', (input) => {
        const result = guildIdSchema.safeParse(input);
        expect(result.success).toBe(false);
        if(!result.success) {
            expect(result.error.issues[0]?.message).toBe('Discord ID must be a decimal snowflake');
        }
    });
});

describe('appConfigSchema', () => {
    test('accepts error as a log level', () => {
        const result = appConfigSchema.safeParse({ nodeEnv: 'test', logLevel: 'error', port: 3000 });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.logLevel).toBe('error');
        }
    });
    test('should coerce port from string to number', () => {
        const configWithStringPort = {
            nodeEnv:  'production',
            logLevel: 'warn',
            port:     '8080',
        };

        const result = appConfigSchema.safeParse(configWithStringPort);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.port).toBe(8080);
            expect(typeof result.data.port).toBe('number');
        }
    });

    test('should apply default logLevel when not provided', () => {
        const configWithoutLogLevel = {
            nodeEnv: 'test',
            port:    3000,
        };

        const result = appConfigSchema.safeParse(configWithoutLogLevel);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.logLevel).toBe('info');
        }
    });
});

describe('agentConfigSchema', () => {
    test('should reject empty oauthToken', () => {
        const invalidConfig = {
            oauthToken: '',
        };

        const result = agentConfigSchema.safeParse(invalidConfig);
        expect(result.success).toBe(false);
    });

    test('should default mainModel to "opus" when not provided', () => {
        const config = {
            oauthToken: 'test-token',
        };

        const result = agentConfigSchema.safeParse(config);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.mainModel).toBe('opus');
            expect(result.data.mainModel).not.toBe('');
        }
    });

    test('should accept a custom mainModel string', () => {
        const config = {
            oauthToken: 'test-token',
            mainModel:  'opus',
        };

        const result = agentConfigSchema.safeParse(config);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.mainModel).toBe('opus');
        }
    });

    test('should reject empty mainModel string', () => {
        const config = {
            oauthToken: 'test-token',
            mainModel:  '',
        };

        const result = agentConfigSchema.safeParse(config);
        expect(result.success).toBe(false);
    });

    test('should default fallbackModel to "sonnet" when not provided', () => {
        const config = {
            oauthToken: 'test-token',
        };

        const result = agentConfigSchema.safeParse(config);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.fallbackModel).toBe('sonnet');
            expect(result.data.fallbackModel).not.toBe('');
        }
    });

    test('should accept a custom fallbackModel string', () => {
        const config = {
            oauthToken:    'test-token',
            fallbackModel: 'sonnet',
        };

        const result = agentConfigSchema.safeParse(config);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.fallbackModel).toBe('sonnet');
        }
    });

    test('should reject empty fallbackModel string', () => {
        const config = {
            oauthToken:    'test-token',
            fallbackModel: '',
        };

        const result = agentConfigSchema.safeParse(config);
        expect(result.success).toBe(false);
    });

    // Session-peers block 5 (docs/plans/session-peers-and-quota.md): quota thresholds and the
    // perch ceiling.
    test('should fill in the whole quota block when it is not provided', () => {
        const result = agentConfigSchema.safeParse({ oauthToken: 'test-token' });

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.quota).toEqual({ pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] });
        }
    });

    test('should fill in each quota default individually when the block is partially provided', () => {
        const result = agentConfigSchema.safeParse({ oauthToken: 'test-token', quota: { perchPauseAtPercent: 80 } });

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.quota.perchPauseAtPercent).toBe(80);
            expect(result.data.quota.pollIntervalMs).toBe(300_000);
            expect(result.data.quota.notifyAtPercents).toEqual([75, 90]);
        }
    });

    test('should coerce quota notifyAtPercents strings (the env-var array form) to numbers', () => {
        const result = agentConfigSchema.safeParse({ oauthToken: 'test-token', quota: { notifyAtPercents: ['60', '80'] } });

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.quota.notifyAtPercents).toEqual([60, 80]);
        }
    });

    test('should reject a quota percent above 100', () => {
        expect(agentConfigSchema.safeParse({ oauthToken: 'test-token', quota: { perchPauseAtPercent: 101 } }).success).toBe(false);
        expect(agentConfigSchema.safeParse({ oauthToken: 'test-token', quota: { notifyAtPercents: [101] } }).success).toBe(false);
    });

    test('should reject a non-positive quota pollIntervalMs', () => {
        expect(agentConfigSchema.safeParse({ oauthToken: 'test-token', quota: { pollIntervalMs: 0 } }).success).toBe(false);
    });

    test('accepts the full utilization percentage at the notification and perch thresholds', () => {
        const result = quotaConfigSchema.safeParse({ perchPauseAtPercent: 100, notifyAtPercents: [100] });

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.perchPauseAtPercent).toBe(100);
            expect(result.data.notifyAtPercents).toEqual([100]);
        }
    });

    test('fills local utraque defaults when the gateway block is present', () => {
        const result = agentConfigSchema.safeParse({ oauthToken: 'test-token', gateway: {} });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.gateway).toEqual({
                enabled: true, baseUrl: 'http://127.0.0.1:8317', reportRequestTimeoutMs: 100_000,
            });
        }
    });

    test('rejects an invalid gateway URL or timeout', () => {
        expect(agentConfigSchema.safeParse({ oauthToken: 'test-token', gateway: { baseUrl: 'not a url' } }).success).toBe(false);
        expect(agentConfigSchema.safeParse({ oauthToken: 'test-token', gateway: { reportRequestTimeoutMs: 0 } }).success).toBe(false);
    });

    test('accepts one-character values where the gateway and model fields require only a non-empty string', () => {
        expect(agentGatewayConfigSchema.safeParse({ localToken: 'x' }).success).toBe(true);
        expect(agentConfigSchema.safeParse({ oauthToken: 'x', mainModel: 'x', fallbackModel: 'x' }).success).toBe(true);
    });
});

describe('emailConfigSchema', () => {
    const validEmailBase = {
        user:           'user@example.com',
        password:       'secure-password',
        wildDuckApiUrl: 'https://wildduck.example.com',
    };

    test('should apply default sseReconnectDelayMs = 5000 when not provided', () => {
        const result = emailConfigSchema.safeParse(validEmailBase);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.sseReconnectDelayMs).toBe(5000);
            expect(result.data.sseReconnectDelayMs).toBeGreaterThan(0);
        }
    });

    test('should apply default pollFallbackMs = 300000 when not provided', () => {
        const result = emailConfigSchema.safeParse(validEmailBase);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.pollFallbackMs).toBe(300_000);
            expect(result.data.pollFallbackMs).toBeGreaterThan(0);
            expect(result.data.pollFallbackMs).toBeLessThan(600_000);
        }
    });

    test('should apply default maxBodySizeBytes = 50000 when not provided', () => {
        const result = emailConfigSchema.safeParse(validEmailBase);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.maxBodySizeBytes).toBe(50_000);
            expect(result.data.maxBodySizeBytes).toBeGreaterThan(0);
            expect(result.data.maxBodySizeBytes).toBeLessThan(100_000);
        }
    });

    test('should apply default sendReservoirCapacity = 24 when not provided', () => {
        const result = emailConfigSchema.safeParse(validEmailBase);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.sendReservoirCapacity).toBe(24);
            expect(result.data.sendReservoirCapacity).toBeGreaterThan(0);
        }
    });

    test('should apply default sendReservoirRefillRatePerHour = 1 when not provided', () => {
        const result = emailConfigSchema.safeParse(validEmailBase);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.sendReservoirRefillRatePerHour).toBe(1);
            expect(result.data.sendReservoirRefillRatePerHour).toBeGreaterThan(0);
        }
    });

    test('should accept custom values for all optional fields', () => {
        const fullConfig = {
            ...validEmailBase,
            sseReconnectDelayMs:            10_000,
            pollFallbackMs:                 60_000,
            maxBodySizeBytes:               25_000,
            sendReservoirCapacity:          48,
            sendReservoirRefillRatePerHour: 2,
        };

        const result = emailConfigSchema.safeParse(fullConfig);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.sseReconnectDelayMs).toBe(10_000);
            expect(result.data.pollFallbackMs).toBe(60_000);
            expect(result.data.maxBodySizeBytes).toBe(25_000);
            expect(result.data.sendReservoirCapacity).toBe(48);
            expect(result.data.sendReservoirRefillRatePerHour).toBe(2);
        }
    });

    test('emailConfigSchema strips a stray adminDiscordChannelId (the admin review channel is top-level)', () => {
        const result = emailConfigSchema.safeParse({
            ...validEmailBase,
            adminDiscordChannelId: '987654321098765432',
        });

        expect(result.success).toBe(true);
        expect(result.data).not.toHaveProperty('adminDiscordChannelId');
    });

    test('accepts one-character email credentials', () => {
        expect(emailConfigSchema.safeParse({
            ...validEmailBase,
            user:     'x',
            password: 'x',
        }).success).toBe(true);
    });

    test('should reject config without wildDuckApiUrl (required field)', () => {
        const { wildDuckApiUrl: _unused, ...baseWithoutWildDuckUrl } = validEmailBase;
        const result = emailConfigSchema.safeParse(baseWithoutWildDuckUrl);
        expect(result.success).toBe(false);
    });

    test('should reject invalid wildDuckApiUrl (not a URL)', () => {
        const invalidConfig = {
            ...validEmailBase,
            wildDuckApiUrl: 'not-a-url',
        };

        const result = emailConfigSchema.safeParse(invalidConfig);
        expect(result.success).toBe(false);
    });

    test('should accept valid wildDuckApiUrl', () => {
        const config = {
            ...validEmailBase,
            wildDuckApiUrl: 'http://localhost:8080',
        };

        const result = emailConfigSchema.safeParse(config);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.wildDuckApiUrl).toBe('http://localhost:8080');
        }
    });

    test('should not include wildDuckAccountId field in parsed config', () => {
        const result = emailConfigSchema.safeParse(validEmailBase);
        expect(result.success).toBe(true);
        if(result.success) {
            expect('wildDuckAccountId' in result.data).toBe(false);
        }
    });
});

describe('discordConfigSchema', () => {
    test('should require botToken', () => {
        const missingToken = {
            applicationId: '123456789012345678',
        };

        const result = discordConfigSchema.safeParse(missingToken);
        expect(result.success).toBe(false);
    });

    test('accepts one-character bot and application IDs', () => {
        expect(discordConfigSchema.safeParse({
            botToken:      'x',
            applicationId: 'x',
            homeGuildId:   createGuildId('111222333444555666'),
        }).success).toBe(true);
    });

    test.each([
        ['123456789012345678', true],
        ['DM', false],
        ['guild', false],
        ['123guild', false],
        ['guild123', false],
    ])('validates homeGuildId %s as %s', (homeGuildId, expected) => {
        expect(discordConfigSchema.safeParse({
            botToken:      'x',
            applicationId: 'x',
            homeGuildId,
        }).success).toBe(expected);
    });

    test('should accept valid presence config', () => {
        const configWithPresence = {
            botToken:      'MTIzNDU2Nzg5MDEyMzQ1Njc4.GHIJKL.abcdefghijklmnopqrstuvwxyz0123456789AB',
            applicationId: '123456789012345678',
            homeGuildId:   createGuildId('111222333444555666'),
            presence:      {
                updateThrottleMs:      5000,
                idleTimeoutMs:         120_000,
                idleRefreshIntervalMs: 600_000,
            },
        };

        const result = discordConfigSchema.safeParse(configWithPresence);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.presence).toEqual({
                updateThrottleMs:      5000,
                idleTimeoutMs:         120_000,
                idleRefreshIntervalMs: 600_000,
            });
        }
    });

    test('should accept a task board config and apply its defaults', () => {
        const result = discordConfigSchema.safeParse({
            botToken:      'MTIzNDU2Nzg5MDEyMzQ1Njc4.GHIJKL.abcdefghijklmnopqrstuvwxyz0123456789AB',
            applicationId: '123456789012345678',
            homeGuildId:   createGuildId('111222333444555666'),
            taskBoard:     {},
        });

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.taskBoard).toEqual({
                enabled:           true,
                editIntervalMs:    3000,
                refreshIntervalMs: 10_000,
            });
        }
    });

    test('should leave taskBoard undefined when it is not provided', () => {
        const result = discordConfigSchema.safeParse({
            botToken:      'MTIzNDU2Nzg5MDEyMzQ1Njc4.GHIJKL.abcdefghijklmnopqrstuvwxyz0123456789AB',
            applicationId: '123456789012345678',
            homeGuildId:   createGuildId('111222333444555666'),
        });

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.taskBoard).toBeUndefined();
        }
    });

    test('should apply presence defaults when presence is provided without values', () => {
        const configWithEmptyPresence = {
            botToken:      'MTIzNDU2Nzg5MDEyMzQ1Njc4.GHIJKL.abcdefghijklmnopqrstuvwxyz0123456789AB',
            applicationId: '123456789012345678',
            homeGuildId:   createGuildId('111222333444555666'),
            presence:      {},
        };

        const result = discordConfigSchema.safeParse(configWithEmptyPresence);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.presence).toEqual({
                updateThrottleMs:      12_000,  // default (matches Discord rate limit)
                idleTimeoutMs:         60_000, // default
                idleRefreshIntervalMs: 300_000, // default
            });
        }
    });
});

describe('TaskBoardConfigSchema', () => {
    test('applies every default when given an empty object', () => {
        const result = TaskBoardConfigSchema.safeParse({});

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).toEqual({
                enabled:           true,
                editIntervalMs:    3000,
                refreshIntervalMs: 10_000,
            });
        }
    });

    test('accepts explicit values', () => {
        const result = TaskBoardConfigSchema.safeParse({
            enabled:           false,
            editIntervalMs:    500,
            refreshIntervalMs: 2500,
        });

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).toEqual({
                enabled:           false,
                editIntervalMs:    500,
                refreshIntervalMs: 2500,
            });
        }
    });

    test('rejects a non-boolean enabled', () => {
        expect(TaskBoardConfigSchema.safeParse({ enabled: 'yes' }).success).toBe(false);
    });

    test('rejects a zero or negative editIntervalMs', () => {
        expect(TaskBoardConfigSchema.safeParse({ editIntervalMs: 0 }).success).toBe(false);
        expect(TaskBoardConfigSchema.safeParse({ editIntervalMs: -1 }).success).toBe(false);
    });

    test('rejects a fractional editIntervalMs', () => {
        expect(TaskBoardConfigSchema.safeParse({ editIntervalMs: 1.5 }).success).toBe(false);
    });

    test('rejects a zero or negative refreshIntervalMs', () => {
        expect(TaskBoardConfigSchema.safeParse({ refreshIntervalMs: 0 }).success).toBe(false);
        expect(TaskBoardConfigSchema.safeParse({ refreshIntervalMs: -1 }).success).toBe(false);
    });

    test('rejects a fractional refreshIntervalMs', () => {
        expect(TaskBoardConfigSchema.safeParse({ refreshIntervalMs: 2.5 }).success).toBe(false);
    });

    test('DEFAULT_TASK_BOARD_CONFIG matches the schema defaults', () => {
        expect(DEFAULT_TASK_BOARD_CONFIG).toEqual(TaskBoardConfigSchema.parse({}));
    });
});

describe('storageConfigSchema (#155)', () => {
    test('the DynamoDB config schema is gone from the schemas module', () => {
        expect(Object.keys(schemasModule)).not.toContain('dynamoDBConfigSchema');
    });

    test('the default database file is under the given home directory', () => {
        expect(defaultStorageDbPath('/Users/izzy')).toBe('/Users/izzy/Library/Application Support/Isambard/isambard.sqlite');
    });

    test('the home directory defaults to the process user\'s', () => {
        expect(defaultStorageDbPath()).toBe(path.join(homedir(), 'Library', 'Application Support', 'Isambard', 'isambard.sqlite'));
    });

    test('dbPath defaults to the default file and accepts an absolute override', () => {
        expect(storageConfigSchema.parse({})).toEqual({ dbPath: defaultStorageDbPath() });
        expect(storageConfigSchema.parse({ dbPath: '/srv/x.sqlite' })).toEqual({ dbPath: '/srv/x.sqlite' });
    });

    test('dbPath must be absolute', () => {
        const result = storageConfigSchema.safeParse({ dbPath: 'x.sqlite' });
        expect(result.success).toBe(false);
        expect(result.error?.issues.map(issue => issue.message)).toEqual(['storage.dbPath must be an absolute path']);
    });

    test('the default is a plain absolute string under Application Support, built without touching the file system', () => {
        const parsed = storageConfigSchema.parse({});
        expect(typeof parsed.dbPath).toBe('string');
        expect(path.isAbsolute(parsed.dbPath)).toBe(true);
        expect(parsed.dbPath.endsWith('/Library/Application Support/Isambard/isambard.sqlite')).toBe(true);
    });

    test('an empty dbPath is refused rather than replaced by the default', () => {
        expect(storageConfigSchema.safeParse({ dbPath: '' }).success).toBe(false);
    });

    test('configSchema fills the storage block with the default when none is given', () => {
        const result = configSchema.safeParse({
            app:                   { nodeEnv: 'test', port: 1 },
            agent:                 { oauthToken: 'x' },
            discord:               { botToken: 'x', applicationId: 'x', homeGuildId: createGuildId('111222333444555666') },
            adminDiscordUserId:    'x',
            adminDiscordChannelId: 'x',
        });
        expect(result.data?.storage).toStrictEqual({ dbPath: defaultStorageDbPath() });
    });

    test('configSchema keeps an explicit storage block', () => {
        const result = configSchema.safeParse({
            app:                   { nodeEnv: 'test', port: 1 },
            agent:                 { oauthToken: 'x' },
            discord:               { botToken: 'x', applicationId: 'x', homeGuildId: createGuildId('111222333444555666') },
            adminDiscordUserId:    'x',
            adminDiscordChannelId: 'x',
            storage:               { dbPath: '/srv/x.sqlite' },
        });
        expect(result.data?.storage).toEqual({ dbPath: '/srv/x.sqlite' });
    });
});

describe('configSchema', () => {
    test('should validate complete configuration with all sections', () => {
        const validConfig = {
            app: {
                nodeEnv:  'development',
                logLevel: 'info',
                port:     3000,
            },
            agent: {
                oauthToken: 'test-oauth-token-12345',
            },
            email: {
                user:           'user@example.com',
                password:       'secure-password',
                wildDuckApiUrl: 'https://wildduck.example.com',
            },
            adminDiscordUserId:    '111111111111111111',
            adminDiscordChannelId: '987654321098765432',
            discord:               {
                botToken:      'MTIzNDU2Nzg5MDEyMzQ1Njc4.GHIJKL.abcdefghijklmnopqrstuvwxyz0123456789AB',
                applicationId: '123456789012345678',
                homeGuildId:   createGuildId('111222333444555666'),
            },
        };

        const result = configSchema.safeParse(validConfig);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.email?.wildDuckApiUrl).toBe('https://wildduck.example.com');
            expect(result.data.email?.sseReconnectDelayMs).toBe(5000);
            expect(result.data.email?.pollFallbackMs).toBe(300_000);
        }
    });

    test('should apply defaults in nested schemas', () => {
        const configWithoutDefaults = {
            app: {
                nodeEnv: 'production',
                port:    8080,
                // logLevel should default to 'info'
            },
            agent: {
                oauthToken: 'test-token',
            },
            email: {
                user:           'user@example.com',
                password:       'secure-password',
                wildDuckApiUrl: 'https://wildduck.example.com',
            },
            adminDiscordUserId:    '111111111111111111',
            adminDiscordChannelId: '987654321098765432',
            discord:               {
                botToken:      'token',
                applicationId: '123',
                homeGuildId:   createGuildId('111222333444555666'),
            },
        };

        const result = configSchema.safeParse(configWithoutDefaults);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.app.logLevel).toBe('info');
            expect(result.data.session).toStrictEqual(sessionConfigSchema.parse({}));
            expect(result.data.storage).toStrictEqual({ dbPath: defaultStorageDbPath() });
        }
    });

    test('should coerce nested numeric values from strings', () => {
        const configWithStrings = {
            app: {
                nodeEnv:  'development',
                logLevel: 'info',
                port:     '3000',
            },
            agent: {
                oauthToken: 'test-token',
            },
            adminDiscordUserId:    '111111111111111111',
            adminDiscordChannelId: '987654321098765432',
            discord:               {
                botToken:      'token',
                applicationId: '123',
                homeGuildId:   createGuildId('111222333444555666'),
            },
            // Planned integrations are optional:
            // caldav: {
            //     url:      'https://caldav.example.com',
            //     username: 'user@example.com',
            //     password: 'secure-password',
            // },
            // email: {
            //     imapHost:      'imap.example.com',
            //     imapPort:      '993',
            //     user:          'user@example.com',
            //     password:      'secure-password',
            //     wildDuckApiUrl: 'https://wildduck.example.com',
            // },
            // box: {
            //     clientId:     'id',
            //     clientSecret: 'secret',
            // },
        };

        const result = configSchema.safeParse(configWithStrings);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.app.port).toBe(3000);
        }
    });

    test('accepts a one-character administrator ID', () => {
        expect(configSchema.safeParse({
            app:                   { nodeEnv: 'test', port: 1 },
            agent:                 { oauthToken: 'x' },
            discord:               { botToken: 'x', applicationId: 'x', homeGuildId: createGuildId('111222333444555666') },
            adminDiscordUserId:    'x',
            adminDiscordChannelId: 'x',
        }).success).toBe(true);
    });

    describe('top-level adminDiscordChannelId (admin review channel)', () => {
        const minimalConfig = {
            app:                { nodeEnv: 'test', port: 1 },
            agent:              { oauthToken: 'x' },
            discord:            { botToken: 'x', applicationId: 'x', homeGuildId: createGuildId('111222333444555666') },
            adminDiscordUserId: '111111111111111111',
        };

        test('configSchema rejects a config without adminDiscordChannelId', () => {
            expect(configSchema.safeParse(minimalConfig).success).toBe(false);
        });

        test('configSchema rejects an empty adminDiscordChannelId', () => {
            expect(configSchema.safeParse({ ...minimalConfig, adminDiscordChannelId: '' }).success).toBe(false);
        });

        test('configSchema brands a valid top-level adminDiscordChannelId as a ChannelId', () => {
            const result = configSchema.safeParse({ ...minimalConfig, adminDiscordChannelId: '987654321098765432' });

            expect(result.success).toBe(true);
            expect(result.data?.adminDiscordChannelId).toBe(channelIdSchema.parse('987654321098765432'));
        });
    });
});

describe('perchConfigSchema', () => {
    test('keeps provided duration fields', () => {
        const result = perchConfigSchema.parse({ slotWindowMinutes: 30, wrapUpLeadMinutes: 7 })!;

        expect(result.slotWindowMinutes).toBe(30);
        expect(result.wrapUpLeadMinutes).toBe(7);
    });

    test('rejects non-positive duration fields', () => {
        expect(perchConfigSchema.safeParse({ slotWindowMinutes: 0 }).success).toBe(false);
        expect(perchConfigSchema.safeParse({ wrapUpLeadMinutes: 0 }).success).toBe(false);
    });

    test('supplies canonical duration defaults when no duration fields are provided', () => {
        const result = perchConfigSchema.parse({})!;

        expect(result.slotWindowMinutes).toBe(45);
        expect(result.wrapUpLeadMinutes).toBe(5);
    });

    test('applies the operational schedule defaults when only the feature is enabled', () => {
        const result = perchConfigSchema.safeParse({});

        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).toMatchObject({
                intervalMinutes:   60,
                slotWindowMinutes: 45,
                wrapUpLeadMinutes: 5,
            });
        }
    });

    test('should apply default enabled = true when not provided', () => {
        const configWithoutEnabled = {
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
        };

        const result = perchConfigSchema.safeParse(configWithoutEnabled);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.enabled).toBe(true);
        }
    });

    test('should accept enabled = true', () => {
        const configWithEnabled = {
            enabled:           true,
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
        };

        const result = perchConfigSchema.safeParse(configWithEnabled);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.enabled).toBe(true);
        }
    });

    test('should apply default timezone from system timezone when not provided', () => {
        const configWithoutTimezone = {
            enabled:           true,
            intervalMinutes:   60,
            slotWindowMinutes: 45,
        };

        const result = perchConfigSchema.safeParse(configWithoutTimezone);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.timezone).toBe(resolveTimezone());
        }
    });

    test('should accept custom timezone', () => {
        const configWithCustomTimezone = {
            enabled:           true,
            timezone:          'Europe/London',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
        };

        const result = perchConfigSchema.safeParse(configWithCustomTimezone);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.timezone).toBe('Europe/London');
        }
    });

    test('should accept testMode with forceSlot', () => {
        const configWithForceSlot = {
            enabled:           true,
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
            testMode:          {
                triggerOnStartup: true,
                forceSlot:        'pre-dawn' as const,
            },
        };

        const result = perchConfigSchema.safeParse(configWithForceSlot);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.testMode?.forceSlot).toBe('pre-dawn');
        }
    });

    test('should reject invalid forceSlot value', () => {
        const configWithInvalidForceSlot = {
            enabled:           true,
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
            testMode:          {
                triggerOnStartup: true,
                forceSlot:        'invalid-slot',
            },
        };

        const result = perchConfigSchema.safeParse(configWithInvalidForceSlot);
        expect(result.success).toBe(false);
    });

    test('should accept all valid forceSlot enum values', () => {
        const validSlots = ['pre-dawn', 'mid-morning', 'afternoon', 'evening', 'late-night'] as const;

        for(const slot of validSlots) {
            const config = {
                enabled:           true,
                timezone:          'America/Los_Angeles',
                intervalMinutes:   60,
                slotWindowMinutes: 45,
                testMode:          {
                    triggerOnStartup: true,
                    forceSlot:        slot,
                },
            };

            const result = perchConfigSchema.safeParse(config);
            expect(result.success).toBe(true);
            if(result.success) {
                expect(result.data?.testMode?.forceSlot).toBe(slot);
            }
        }
    });

    test('should ensure enabled defaults to true not false', () => {
        const configWithoutEnabled = {};

        const result = perchConfigSchema.safeParse(configWithoutEnabled);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.enabled).toBe(true);
            expect(result.data?.enabled).not.toBe(false);
        }
    });

    test('should ensure timezone defaults to system timezone not empty string', () => {
        const configWithoutTimezone = {};

        const result = perchConfigSchema.safeParse(configWithoutTimezone);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.timezone).toBe(resolveTimezone());
            expect(result.data?.timezone).not.toBe('');
            expect(result.data?.timezone.length).toBeGreaterThan(0);
        }
    });

    test('should apply default triggerOnStartup = false when not provided', () => {
        const configWithTestMode = {
            enabled:           true,
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
            testMode:          {},
        };

        const result = perchConfigSchema.safeParse(configWithTestMode);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.testMode?.triggerOnStartup).toBe(false);
        }
    });

    test('should accept testMode.triggerOnStartup = true', () => {
        const configWithTriggerOnStartup = {
            enabled:           true,
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
            testMode:          {
                triggerOnStartup: true,
            },
        };

        const result = perchConfigSchema.safeParse(configWithTriggerOnStartup);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.testMode?.triggerOnStartup).toBe(true);
        }
    });

    test('should accept testMode with all options', () => {
        const configWithAllOptions = {
            enabled:           true,
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
            testMode:          {
                triggerOnStartup: true,
                forceSlot:        'afternoon' as const,
            },
        };

        const result = perchConfigSchema.safeParse(configWithAllOptions);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.testMode?.forceSlot).toBe('afternoon');
            expect(result.data?.testMode?.triggerOnStartup).toBe(true);
        }
    });

    test('should apply default interruptGraceMinutes = 2 when not provided', () => {
        const configWithoutInterruptGrace = {
            enabled:           true,
            timezone:          'America/Los_Angeles',
            intervalMinutes:   60,
            slotWindowMinutes: 45,
        };

        const result = perchConfigSchema.safeParse(configWithoutInterruptGrace);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.interruptGraceMinutes).toBe(2);
        }
    });

    test('should accept a custom interruptGraceMinutes', () => {
        const configWithCustomInterruptGrace = {
            enabled:               true,
            timezone:              'America/Los_Angeles',
            intervalMinutes:       60,
            slotWindowMinutes:     45,
            interruptGraceMinutes: 7,
        };

        const result = perchConfigSchema.safeParse(configWithCustomInterruptGrace);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data?.interruptGraceMinutes).toBe(7);
        }
    });

    test('should reject a non-positive interruptGraceMinutes', () => {
        const configWithInvalidInterruptGrace = {
            enabled:               true,
            timezone:              'America/Los_Angeles',
            intervalMinutes:       60,
            slotWindowMinutes:     45,
            interruptGraceMinutes: 0,
        };

        const result = perchConfigSchema.safeParse(configWithInvalidInterruptGrace);
        expect(result.success).toBe(false);
    });
});

describe('browserConfigSchema', () => {
    test('should apply all defaults when given empty object', () => {
        const result = browserConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.backend).toBe('auto');
            expect(result.data.viewportWidth).toBe(1280);
            expect(result.data.viewportHeight).toBe(800);
            expect(result.data.navigationTimeoutMs).toBe(30_000);
            expect(result.data.actionTimeoutMs).toBe(10_000);
            expect(result.data.maxScreenshotBytes).toBe(2_000_000);
            expect(result.data.maxTextBytes).toBe(100_000);
            expect(result.data.dataStorePath).toBeUndefined();
            expect(result.data.chromePath).toBeUndefined();
            expect(result.data.allowlist).toBeUndefined();
        }
    });

    test('should accept backend = webkit', () => {
        const result = browserConfigSchema.safeParse({ backend: 'webkit' });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.backend).toBe('webkit');
            expect(result.data.backend).not.toBe('chrome');
        }
    });

    test('should accept backend = chrome', () => {
        const result = browserConfigSchema.safeParse({ backend: 'chrome' });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.backend).toBe('chrome');
            expect(result.data.backend).not.toBe('webkit');
        }
    });

    test('should reject invalid backend value', () => {
        const result = browserConfigSchema.safeParse({ backend: 'firefox' });
        expect(result.success).toBe(false);
    });

    test('should accept custom viewport dimensions', () => {
        const result = browserConfigSchema.safeParse({ viewportWidth: 1920, viewportHeight: 1080 });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.viewportWidth).toBe(1920);
            expect(result.data.viewportHeight).toBe(1080);
        }
    });

    test('should accept optional dataStorePath and chromePath', () => {
        const result = browserConfigSchema.safeParse({
            dataStorePath: '/tmp/browser-data',
            chromePath:    '/usr/bin/google-chrome',
        });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.dataStorePath).toBe('/tmp/browser-data');
            expect(result.data.chromePath).toBe('/usr/bin/google-chrome');
        }
    });

    test('should accept allowlist array', () => {
        const result = browserConfigSchema.safeParse({ allowlist: ['example.com', '*.github.com'] });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.allowlist).toEqual(['example.com', '*.github.com']);
        }
    });

    test('should ensure viewportWidth defaults to 1280 not 0', () => {
        const result = browserConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.viewportWidth).toBe(1280);
            expect(result.data.viewportWidth).toBeGreaterThan(0);
        }
    });

    test('should ensure viewportHeight defaults to 800 not 0', () => {
        const result = browserConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.viewportHeight).toBe(800);
            expect(result.data.viewportHeight).toBeGreaterThan(0);
        }
    });

    test('should ensure navigationTimeoutMs defaults to 30000 not 0', () => {
        const result = browserConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.navigationTimeoutMs).toBe(30_000);
            expect(result.data.navigationTimeoutMs).toBeGreaterThan(0);
        }
    });

    test('should ensure actionTimeoutMs defaults to 10000 not 0', () => {
        const result = browserConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.actionTimeoutMs).toBe(10_000);
            expect(result.data.actionTimeoutMs).toBeGreaterThan(0);
        }
    });

    test('should ensure maxScreenshotBytes defaults to 2000000 not 0', () => {
        const result = browserConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.maxScreenshotBytes).toBe(2_000_000);
            expect(result.data.maxScreenshotBytes).toBeGreaterThan(0);
        }
    });

    test('should ensure maxTextBytes defaults to 100000 not 0', () => {
        const result = browserConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.maxTextBytes).toBe(100_000);
            expect(result.data.maxTextBytes).toBeGreaterThan(0);
        }
    });

    // FIX 20: viewport dimensions have upper bound 4096
    test('should reject viewportWidth below 320', () => {
        const result = browserConfigSchema.safeParse({ viewportWidth: 100 });
        expect(result.success).toBe(false);
    });

    test('should reject viewportWidth above 4096', () => {
        const result = browserConfigSchema.safeParse({ viewportWidth: 99_999 });
        expect(result.success).toBe(false);
    });

    test('should reject viewportHeight below 320', () => {
        const result = browserConfigSchema.safeParse({ viewportHeight: 100 });
        expect(result.success).toBe(false);
    });

    test('should reject viewportHeight above 4096', () => {
        const result = browserConfigSchema.safeParse({ viewportHeight: 99_999 });
        expect(result.success).toBe(false);
    });

    test('should accept viewportWidth at 320 (min boundary)', () => {
        const result = browserConfigSchema.safeParse({ viewportWidth: 320 });
        expect(result.success).toBe(true);
    });

    test('should accept viewportWidth at 4096 (max boundary)', () => {
        const result = browserConfigSchema.safeParse({ viewportWidth: 4096 });
        expect(result.success).toBe(true);
    });

    test('should accept viewportHeight at 320 (min boundary)', () => {
        const result = browserConfigSchema.safeParse({ viewportHeight: 320 });
        expect(result.success).toBe(true);
    });

    test('should accept viewportHeight at 4096 (max boundary)', () => {
        const result = browserConfigSchema.safeParse({ viewportHeight: 4096 });
        expect(result.success).toBe(true);
    });

    test('enforces the viewport bounds immediately inside and outside each edge', () => {
        for(const dimension of ['viewportWidth', 'viewportHeight'] as const) {
            expect(browserConfigSchema.safeParse({ [dimension]: 319 }).success).toBe(false);
            expect(browserConfigSchema.safeParse({ [dimension]: 320 }).success).toBe(true);
            expect(browserConfigSchema.safeParse({ [dimension]: 4096 }).success).toBe(true);
            expect(browserConfigSchema.safeParse({ [dimension]: 4097 }).success).toBe(false);
        }
    });
});

describe('vectorIndexConfigSchema', () => {
    test('should apply all defaults when given empty object', () => {
        const result = vectorIndexConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).toStrictEqual({ enabled: true, modelSlug: '0.6b', modelQuant: 'Q8_0' });
        }
    });

    test('should ensure enabled defaults to true not false', () => {
        const result = vectorIndexConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.enabled).toBe(true);
            expect(result.data.enabled).not.toBe(false);
        }
    });

    test('should accept enabled = false', () => {
        const result = vectorIndexConfigSchema.safeParse({ enabled: false });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.enabled).toBe(false);
        }
    });

    test('has no database path of its own: the vector tables live in the main database, so a stray dbPath is dropped', () => {
        const result = vectorIndexConfigSchema.safeParse({ dbPath: '/data/vec.sqlite' });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).not.toHaveProperty('dbPath');
            expect(result.data).toStrictEqual({ enabled: true, modelSlug: '0.6b', modelQuant: 'Q8_0' });
        }
    });

    test('should ensure modelSlug defaults to 0.6b not 4b', () => {
        const result = vectorIndexConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.modelSlug).toBe('0.6b');
            expect(result.data.modelSlug).not.toBe('4b');
        }
    });

    test('should accept modelSlug = 4b', () => {
        const result = vectorIndexConfigSchema.safeParse({ modelSlug: '4b' });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.modelSlug).toBe('4b');
        }
    });

    test('should reject invalid modelSlug value', () => {
        const result = vectorIndexConfigSchema.safeParse({ modelSlug: '2b' });
        expect(result.success).toBe(false);
    });

    test('should ensure modelQuant defaults to Q8_0 not Q4_K_M', () => {
        const result = vectorIndexConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.modelQuant).toBe('Q8_0');
            expect(result.data.modelQuant).not.toBe('Q4_K_M');
        }
    });

    test('should accept modelQuant = Q4_K_M', () => {
        const result = vectorIndexConfigSchema.safeParse({ modelQuant: 'Q4_K_M' });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.modelQuant).toBe('Q4_K_M');
        }
    });

    test('should reject invalid modelQuant value', () => {
        const result = vectorIndexConfigSchema.safeParse({ modelQuant: 'Q2_K' });
        expect(result.success).toBe(false);
    });

    test('should accept fully populated config', () => {
        const config = {
            enabled:    false,
            modelSlug:  '4b',
            modelQuant: 'Q4_K_M',
        };
        const result = vectorIndexConfigSchema.safeParse(config);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).toStrictEqual({ enabled: false, modelSlug: '4b', modelQuant: 'Q4_K_M' });
        }
    });
});

describe('bskyConfigSchema', () => {
    const validBskyBase = {
        handle:      'user.bsky.social',
        appPassword: 'xxxx-xxxx-xxxx-xxxx',
    };

    test('should accept valid config with all fields', () => {
        const config = {
            ...validBskyBase,
            serviceUrl: 'https://custom.bsky.app',
        };

        const result = bskyConfigSchema.safeParse(config);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.handle).toBe('user.bsky.social');
            expect(result.data.appPassword).toBe('xxxx-xxxx-xxxx-xxxx');
            expect(result.data.serviceUrl).toBe('https://custom.bsky.app');
        }
    });

    test('should apply default serviceUrl when not provided', () => {
        const result = bskyConfigSchema.safeParse(validBskyBase);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.serviceUrl).toBe('https://bsky.social');
        }
    });

    test('should reject empty handle', () => {
        const result = bskyConfigSchema.safeParse({
            ...validBskyBase,
            handle: '',
        });
        expect(result.success).toBe(false);
    });

    test('should reject empty appPassword', () => {
        const result = bskyConfigSchema.safeParse({
            ...validBskyBase,
            appPassword: '',
        });
        expect(result.success).toBe(false);
    });

    test('accepts one-character handles and app passwords', () => {
        expect(bskyConfigSchema.safeParse({ handle: 'x', appPassword: 'x' }).success).toBe(true);
    });
});

describe('typesafeConfigSchema', () => {
    test('should accept a non-empty apiKey', () => {
        const result = typesafeConfigSchema.safeParse({ apiKey: 'test-typesafe-key' });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.apiKey).toBe('test-typesafe-key');
        }
    });

    test('should reject an empty apiKey', () => {
        const result = typesafeConfigSchema.safeParse({ apiKey: '' });
        expect(result.success).toBe(false);
    });

    test('should reject a missing apiKey', () => {
        const result = typesafeConfigSchema.safeParse({});
        expect(result.success).toBe(false);
    });

    test('accepts a one-character apiKey', () => {
        expect(typesafeConfigSchema.safeParse({ apiKey: 'x' }).success).toBe(true);
    });
});

describe('zoteroConfigSchema', () => {
    test('rejects an empty apiKey and accepts a one-character one', () => {
        expect(zoteroConfigSchema.safeParse({ apiKey: '' }).success).toBe(false);
        expect(zoteroConfigSchema.safeParse({ apiKey: 'x' }).success).toBe(true);
    });
});

describe('idleSignalsConfigSchema', () => {
    test('all feature flags default to false', () => {
        const result = idleSignalsConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.bskyDiscoverEnabled).toBe(false);
            expect(result.data.bskyForYouEnabled).toBe(false);
            expect(result.data.bskyNotificationsEnabled).toBe(false);
            expect(result.data.activityLogEnabled).toBe(false);
        }
    });

    test('TTL defaults are sensible (30min for bsky, 15min for activity)', () => {
        const result = idleSignalsConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.bskyDiscoverCacheMs).toBe(30 * 60_000);
            expect(result.data.bskyForYouCacheMs).toBe(30 * 60_000);
            expect(result.data.bskyNotificationsCacheMs).toBe(30 * 60_000);
            expect(result.data.activityLogCacheMs).toBe(15 * 60_000);
        }
    });

    test('feature flags can be enabled independently', () => {
        const result = idleSignalsConfigSchema.safeParse({ bskyDiscoverEnabled: true });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.bskyDiscoverEnabled).toBe(true);
            expect(result.data.bskyForYouEnabled).toBe(false);
        }
    });

    test('TTL values can be overridden', () => {
        const result = idleSignalsConfigSchema.safeParse({ bskyDiscoverCacheMs: 5000, activityLogCacheMs: 60_000 });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.bskyDiscoverCacheMs).toBe(5000);
            expect(result.data.activityLogCacheMs).toBe(60_000);
            // Other TTLs still default
            expect(result.data.bskyForYouCacheMs).toBe(30 * 60_000);
        }
    });

    test('rejects non-positive TTL values', () => {
        const result = idleSignalsConfigSchema.safeParse({ bskyDiscoverCacheMs: 0 });
        expect(result.success).toBe(false);
    });

    test('rejects negative TTL values', () => {
        const result = idleSignalsConfigSchema.safeParse({ activityLogCacheMs: -1 });
        expect(result.success).toBe(false);
    });

    test('all flags on with custom TTLs round-trips correctly', () => {
        const input = {
            bskyDiscoverEnabled:      true,
            bskyForYouEnabled:        true,
            bskyNotificationsEnabled: true,
            activityLogEnabled:       true,
            bskyDiscoverCacheMs:      10_000,
            bskyForYouCacheMs:        20_000,
            bskyNotificationsCacheMs: 30_000,
            activityLogCacheMs:       40_000,
        };
        const result = idleSignalsConfigSchema.safeParse(input);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).toStrictEqual(input);
        }
    });

    test('PresenceConfigSchema accepts idleSignals as optional sub-key', () => {
        const result = discordConfigSchema.safeParse({
            botToken:      'token123',
            applicationId: '123456789012345678',
            homeGuildId:   '987654321098765432',
            presence:      {
                idleSignals: { bskyDiscoverEnabled: true },
            },
        });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.presence?.idleSignals?.bskyDiscoverEnabled).toBe(true);
            expect(result.data.presence?.idleSignals?.bskyForYouEnabled).toBe(false);
        }
    });

    test('PresenceConfigSchema works without idleSignals', () => {
        const result = discordConfigSchema.safeParse({
            botToken:      'token123',
            applicationId: '123456789012345678',
            homeGuildId:   '987654321098765432',
        });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.presence?.idleSignals).toBeUndefined();
        }
    });
});

describe('sessionConfigSchema', () => {
    test('applies all session defaults', () => {
        expect(sessionConfigSchema.parse({})).toStrictEqual({
            compactThresholdPercent: 60,
            humanWaitTargetMs:       10_000,
            humanWaitCeilingMs:      30_000,
            bootEventsWindowMs:      24 * 60 * 60 * 1000,
            shutdownTurnWaitMs:      60_000,
            shutdownDeadlineMs:      120_000,
            reopenTaskWaitMs:        120_000,
            debounceMs:              250,
            timezone:                resolveTimezone(),
        });
    });

    test('has no mode field — an unrecognized mode input is silently stripped, not rejected', () => {
        const result = sessionConfigSchema.safeParse({ mode: 'oneshot' });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data).not.toHaveProperty('mode');
        }
    });

    test('silently strips legacy perch millisecond fields', () => {
        const toMillisecondField = (prefix: string) => `${prefix}Ms`;
        const legacyFields = {
            [toMillisecondField('perchWrapUpLead')]:     300_000,
            [toMillisecondField('perchInterruptGrace')]: 120_000,
        };
        const result = sessionConfigSchema.safeParse(legacyFields);
        expect(result.success).toBe(true);
        if(result.success) {
            for(const field of Object.keys(legacyFields)) {
                expect(result.data).not.toHaveProperty(field);
            }
        }
    });

    test('dailyCostCeilingUsd is undefined by default (the ceiling is disabled)', () => {
        expect(sessionConfigSchema.parse({}).dailyCostCeilingUsd).toBeUndefined();
    });

    test('accepts a positive dailyCostCeilingUsd', () => {
        expect(sessionConfigSchema.parse({ dailyCostCeilingUsd: 5.5 }).dailyCostCeilingUsd).toBe(5.5);
    });

    test('rejects a zero or negative dailyCostCeilingUsd', () => {
        expect(sessionConfigSchema.safeParse({ dailyCostCeilingUsd: 0 }).success).toBe(false);
        expect(sessionConfigSchema.safeParse({ dailyCostCeilingUsd: -1 }).success).toBe(false);
    });

    test('accepts an explicit timezone override', () => {
        expect(sessionConfigSchema.parse({ timezone: 'America/New_York' }).timezone).toBe('America/New_York');
    });

    // Q11: compactThresholdMinPercent/compactThresholdMaxPercent/compactTargetIntervalMs are
    // independently-optional band inputs for the compaction threshold tuner (compaction-tuner.ts)
    // — no default, no cross-field validation here (band collapse is resolved in the tuner).
    test('compactThresholdMinPercent, compactThresholdMaxPercent, and compactTargetIntervalMs are undefined by default', () => {
        const parsed = sessionConfigSchema.parse({});
        expect(parsed.compactThresholdMinPercent).toBeUndefined();
        expect(parsed.compactThresholdMaxPercent).toBeUndefined();
        expect(parsed.compactTargetIntervalMs).toBeUndefined();
    });

    test('accepts valid values for compactThresholdMinPercent, compactThresholdMaxPercent, and compactTargetIntervalMs', () => {
        const parsed = sessionConfigSchema.parse({
            compactThresholdMinPercent: 40,
            compactThresholdMaxPercent: 80,
            compactTargetIntervalMs:    900_000,
        });
        expect(parsed.compactThresholdMinPercent).toBe(40);
        expect(parsed.compactThresholdMaxPercent).toBe(80);
        expect(parsed.compactTargetIntervalMs).toBe(900_000);
    });

    test('rejects a non-integer compactThresholdMinPercent', () => {
        expect(sessionConfigSchema.safeParse({ compactThresholdMinPercent: 40.5 }).success).toBe(false);
    });

    test('rejects a non-positive compactThresholdMinPercent', () => {
        expect(sessionConfigSchema.safeParse({ compactThresholdMinPercent: 0 }).success).toBe(false);
        expect(sessionConfigSchema.safeParse({ compactThresholdMinPercent: -5 }).success).toBe(false);
    });

    test('rejects a compactThresholdMinPercent above 100', () => {
        expect(sessionConfigSchema.safeParse({ compactThresholdMinPercent: 101 }).success).toBe(false);
    });

    test('rejects a non-integer compactThresholdMaxPercent', () => {
        expect(sessionConfigSchema.safeParse({ compactThresholdMaxPercent: 80.1 }).success).toBe(false);
    });

    test('rejects a non-positive compactThresholdMaxPercent', () => {
        expect(sessionConfigSchema.safeParse({ compactThresholdMaxPercent: 0 }).success).toBe(false);
        expect(sessionConfigSchema.safeParse({ compactThresholdMaxPercent: -5 }).success).toBe(false);
    });

    test('rejects a compactThresholdMaxPercent above 100', () => {
        expect(sessionConfigSchema.safeParse({ compactThresholdMaxPercent: 101 }).success).toBe(false);
    });

    test('accepts the maximum percentage for either compaction-threshold band edge', () => {
        expect(sessionConfigSchema.safeParse({ compactThresholdMinPercent: 100, compactThresholdMaxPercent: 100 }).success).toBe(true);
    });

    test('rejects a non-integer compactTargetIntervalMs', () => {
        expect(sessionConfigSchema.safeParse({ compactTargetIntervalMs: 900_000.5 }).success).toBe(false);
    });

    test('rejects a non-positive compactTargetIntervalMs', () => {
        expect(sessionConfigSchema.safeParse({ compactTargetIntervalMs: 0 }).success).toBe(false);
        expect(sessionConfigSchema.safeParse({ compactTargetIntervalMs: -1 }).success).toBe(false);
    });

    // #97: how long a requested reopen waits for the old session's background tasks.
    test('accepts a positive integer reopenTaskWaitMs', () => {
        expect(sessionConfigSchema.parse({ reopenTaskWaitMs: 1 }).reopenTaskWaitMs).toBe(1);
    });

    test('rejects a non-integer reopenTaskWaitMs', () => {
        expect(sessionConfigSchema.safeParse({ reopenTaskWaitMs: 60_000.5 }).success).toBe(false);
    });

    test('rejects a non-positive reopenTaskWaitMs', () => {
        expect(sessionConfigSchema.safeParse({ reopenTaskWaitMs: 0 }).success).toBe(false);
        expect(sessionConfigSchema.safeParse({ reopenTaskWaitMs: -1 }).success).toBe(false);
    });
});

describe('emailPreviewConfigSchema', () => {
    const base = { port: 8791, publicBaseUrl: 'https://mac.tailnet.ts.net' };

    test('defaults to automatic Tailscale setup on port 8787 with the 168-hour TTL', () => {
        expect(emailPreviewConfigSchema.parse({})).toEqual({ mode: 'auto', port: 8787, ttlHours: 168 });
    });

    test('accepts both modes', () => {
        expect(emailPreviewConfigSchema.parse({ mode: 'auto' }).mode).toBe('auto');
        expect(emailPreviewConfigSchema.parse({ mode: 'off' }).mode).toBe('off');
    });

    test('keeps a manual public base URL, leaving allowedLogins unset', () => {
        expect(emailPreviewConfigSchema.parse(base)).toEqual({ mode: 'auto', port: 8791, publicBaseUrl: 'https://mac.tailnet.ts.net', ttlHours: 168 });
    });

    test('coerces string port and TTL values from the environment', () => {
        expect(emailPreviewConfigSchema.parse({ ...base, port: '8792', ttlHours: '24' })).toMatchObject({ port: 8792, ttlHours: 24 });
    });

    test('strips a trailing slash from the public base URL', () => {
        expect(emailPreviewConfigSchema.parse({ ...base, publicBaseUrl: 'https://mac.tailnet.ts.net/' }).publicBaseUrl).toBe('https://mac.tailnet.ts.net');
    });

    test('keeps a path on the public base URL', () => {
        expect(emailPreviewConfigSchema.parse({ ...base, publicBaseUrl: 'https://mac.tailnet.ts.net/preview/' }).publicBaseUrl).toBe('https://mac.tailnet.ts.net/preview');
    });

    test.each([
        ['an unknown mode', { mode: 'on' }],
        ['an http base URL', { publicBaseUrl: 'http://mac.tailnet.ts.net' }],
        ['a base URL whose scheme only starts with https', { publicBaseUrl: 'httpsx://mac.tailnet.ts.net' }],
        ['a base URL whose scheme only ends with https', { publicBaseUrl: 'xhttps://mac.tailnet.ts.net' }],
        ['port 0', { port: 0 }],
        ['port 65536', { port: 65_536 }],
        ['a fractional port', { port: 80.5 }],
        ['a zero TTL', { ttlHours: 0 }],
        ['a fractional TTL', { ttlHours: 1.5 }],
        ['an empty allowedLogins list', { allowedLogins: [] }],
        ['a blank login', { allowedLogins: ['craig@example.com', '  '] }],
    ])('rejects %s', (_label, patch) => {
        expect(emailPreviewConfigSchema.safeParse({ ...base, ...patch }).success).toBe(false);
    });

    test('accepts the port range bounds', () => {
        expect(emailPreviewConfigSchema.parse({ ...base, port: 1 }).port).toBe(1);
        expect(emailPreviewConfigSchema.parse({ ...base, port: 65_535 }).port).toBe(65_535);
    });

    test('trims and lower-cases allowed logins', () => {
        expect(emailPreviewConfigSchema.parse({ ...base, allowedLogins: [' Craig@Example.com ', 'b@example.com'] }).allowedLogins).toEqual(['craig@example.com', 'b@example.com']);
    });

    test('accepts a single one-character allowed login', () => {
        expect(emailPreviewConfigSchema.parse({ ...base, allowedLogins: [' A '] }).allowedLogins).toEqual(['a']);
    });

    test('is optional on emailConfigSchema', () => {
        const email = { user: 'u@example.com', password: 'p', wildDuckApiUrl: 'https://wildduck.example.com' };
        expect(emailConfigSchema.parse(email).preview).toBeUndefined();
        expect(emailConfigSchema.parse({ ...email, preview: base }).preview).toEqual({ ...base, mode: 'auto', ttlHours: 168 });
    });
});
