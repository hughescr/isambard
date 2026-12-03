import { describe, expect, test } from 'bun:test';
import {
    agentConfigSchema,
    agentGatewayConfigSchema,
    bskyConfigSchema,
    browserConfigSchema,
    configSchema,
    discordConfigSchema,
    emailConfigSchema,
    perchConfigSchema,
    quotaConfigSchema,
    sessionConfigSchema,
    storageConfigSchema
} from '@/config/schemas';

const agent = { oauthToken: 'x' };
const discord = { botToken: 'x', applicationId: 'x', homeGuildId: '111222333444555666' };
const email = { user: 'x', password: 'x', wildDuckApiUrl: 'https://example.com' };
const bsky = { handle: 'x', appPassword: 'x' };
const config = { app: { nodeEnv: 'test', port: 1 }, agent, discord, adminDiscordUserId: 'x', adminDiscordChannelId: 'x' };

describe('configuration schema boundaries', () => {
    test.each([
        ['gateway localToken', agentGatewayConfigSchema, {}, 'localToken'],
        ['agent mainModel', agentConfigSchema, agent, 'mainModel'],
        ['agent fallbackModel', agentConfigSchema, agent, 'fallbackModel'],
        ['email user', emailConfigSchema, email, 'user'],
        ['email password', emailConfigSchema, email, 'password'],
        ['discord botToken', discordConfigSchema, discord, 'botToken'],
        ['discord applicationId', discordConfigSchema, discord, 'applicationId'],
        ['bsky handle', bskyConfigSchema, bsky, 'handle'],
        ['bsky appPassword', bskyConfigSchema, bsky, 'appPassword'],
        ['config adminDiscordUserId', configSchema, config, 'adminDiscordUserId'],
        ['config adminDiscordChannelId', configSchema, config, 'adminDiscordChannelId'],
    ])('%s accepts one character but rejects an empty string', (_name, schema, base, field) => {
        expect(schema.safeParse({ ...base, [field]: '' }).success).toBe(false);
        expect(schema.safeParse({ ...base, [field]: 'x' }).success).toBe(true);
    });

    test('storage dbPath accepts the shortest absolute path but rejects empty, relative and home-relative paths', () => {
        expect(storageConfigSchema.safeParse({ dbPath: '/' }).success).toBe(true);
        for(const refused of ['', 'x', './x.sqlite', '../x.sqlite', 'dir/x.sqlite', '~/x.sqlite']) {
            const result = storageConfigSchema.safeParse({ dbPath: refused });
            expect(result.success).toBe(false);
            expect(result.error?.issues.map(issue => issue.message)).toEqual(['storage.dbPath must be an absolute path']);
        }
    });

    test('storage dbPath rejects a non-string value', () => {
        expect(storageConfigSchema.safeParse({ dbPath: 42 }).success).toBe(false);
        expect(storageConfigSchema.safeParse({ dbPath: null }).success).toBe(false);
    });

    test.each(['viewportWidth', 'viewportHeight'])('%s includes exactly the documented viewport range', (field) => {
        expect(browserConfigSchema.safeParse({ [field]: 319 }).success).toBe(false);
        expect(browserConfigSchema.safeParse({ [field]: 320 }).success).toBe(true);
        expect(browserConfigSchema.safeParse({ [field]: 4096 }).success).toBe(true);
        expect(browserConfigSchema.safeParse({ [field]: 4097 }).success).toBe(false);
    });

    test.each([
        ['quota perchPauseAtPercent', quotaConfigSchema, 'perchPauseAtPercent'],
        ['session compactThresholdMinPercent', sessionConfigSchema, 'compactThresholdMinPercent'],
        ['session compactThresholdMaxPercent', sessionConfigSchema, 'compactThresholdMaxPercent'],
    ])('%s accepts full utilization but rejects percentages above it', (_name, schema, field) => {
        expect(schema.safeParse({ [field]: 100 }).success).toBe(true);
        expect(schema.safeParse({ [field]: 101 }).success).toBe(false);
    });

    test('notification thresholds accept full utilization after coercion', () => {
        expect(quotaConfigSchema.parse({ notifyAtPercents: ['100'] }).notifyAtPercents).toEqual([100]);
        expect(quotaConfigSchema.safeParse({ notifyAtPercents: ['101'] }).success).toBe(false);
    });

    test('an enabled perch configuration supplies documented scheduling defaults', () => {
        expect(perchConfigSchema.parse({ timezone: 'UTC' })).toEqual({
            enabled:               true,
            timezone:              'UTC',
            intervalMinutes:       60,
            slotWindowMinutes:     45,
            wrapUpLeadMinutes:     5,
            interruptGraceMinutes: 2,
        });
    });
});
