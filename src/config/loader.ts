import env from 'env-var';
import { Resource, type Resource as SstResource  } from 'sst';
import { configSchema, dynamoDBConfigSchema, storageConfigSchema, type Config, type DynamoDBConfig } from './schemas';
import { ConfigValidationError } from '@/errors';
import { resolveTimezone } from '@/utils';

/**
 * Keys in SST Resource that have a value property (configs and secrets).
 * Excludes App and IsambardMemory which have different shapes.
 */
type ConfigKeys = Exclude<keyof SstResource, 'App' | 'IsambardMemory'>;

/**
 * Extract value type from SST Resource property.
 * Properties with value get their value type; properties without get optional string.
 */
type ValueOf<T> = T extends { value: infer V } ? { value: V | undefined } : { value?: string };

/**
 * Type modeling the shape of SST's `Resource` object, restricted to the value properties.
 * Production code uses the full SST Resource; tests can use simpler mocks.
 */
export type SstResources = {
    [K in ConfigKeys]: ValueOf<SstResource[K]>
};

/**
 * Subset of Resource needed for DynamoDB config.
 */
export interface DynamoDBResources {
    IsambardMemory: { name: string }
}

/** An env var's value, with an empty string counted as unset. */
function nonEmptyEnv(name: string): string | undefined {
    const value = env.get(name).asString();
    return value === '' ? undefined : value;
}

/** A positive-integer env var, with an empty string counted as unset (env-var throws on ''). */
function positiveIntEnv(name: string): number | undefined {
    return nonEmptyEnv(name) === undefined ? undefined : env.get(name).asIntPositive();
}

/**
 * The raw draft preview settings (#158). Every one is optional, an empty value counts as unset,
 * and the schema supplies the defaults: automatic Tailscale setup on port 8787.
 */
function rawEmailPreviewConfig(): Record<string, unknown> {
    const allowedLogins = env.get('EMAIL_PREVIEW_ALLOWED_LOGINS').asArray();
    return {
        mode:          nonEmptyEnv('EMAIL_PREVIEW'),
        port:          nonEmptyEnv('EMAIL_PREVIEW_PORT'),
        publicBaseUrl: nonEmptyEnv('EMAIL_PREVIEW_PUBLIC_BASE_URL'),
        ttlHours:      nonEmptyEnv('EMAIL_PREVIEW_TTL_HOURS'),
        allowedLogins: allowedLogins?.length ? allowedLogins : undefined,
    };
}

/** The raw storage settings (#155): the database path, with an empty value counted as unset. */
function rawStorageConfig(): Record<string, unknown> {
    return { dbPath: nonEmptyEnv('ISAMBARD_DB_PATH') };
}

/**
 * The database path alone (#155), without loading the rest of the configuration: operator tools
 * use it without Discord or SST settings. The same rules as `loadConfig().storage.dbPath`.
 */
export function loadStorageDbPath(): string {
    const result = storageConfigSchema.safeParse(rawStorageConfig());
    if(!result.success) {
        // storageConfigSchema has one field; every issue belongs to dbPath.
        throw new ConfigValidationError('Storage config validation failed', result.error.issues.map(issue => ({ path: 'storage.dbPath', message: issue.message })));
    }
    return result.data.dbPath;
}

export function loadConfig(resources: SstResources = Resource): Config {
    const rawConfig = {
        app: {
            nodeEnv:  resources.NodeEnv.value,
            logLevel: resources.LogLevel.value,
            port:     resources.Port.value,
        },
        agent: {
            oauthToken:    resources.ClaudeCodeOAuthToken.value,
            mainModel:     resources.IsambardMainModel.value,
            fallbackModel: resources.IsambardFallbackModel.value,
            // Session-peers block 5: quota thresholds and the perch ceiling. Every field is an
            // optional env-var override — left unset, Zod's quotaConfigSchema fills the default.
            quota:         {
                // Stryker disable next-line llm: asInt differs from asIntPositive only for negative values, which quotaConfigSchema's .positive() rejects, so loadConfig throws either way and only the error's identity changes
                pollIntervalMs:      env.get('AGENT_QUOTA_POLL_INTERVAL_MS').asIntPositive(),
                // Stryker disable next-line llm: asInt differs from asIntPositive only for negative values, which quotaConfigSchema's .positive() rejects, so loadConfig throws either way and only the error's identity changes
                perchPauseAtPercent: env.get('AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT').asIntPositive(),
                // asArray()'s own default delimiter is ',' — passing it explicitly only adds a
                // string literal whose mutant is equivalent (env-var reads the delimiter as
                // `delimiter || ','`, so an empty one still splits on commas).
                notifyAtPercents:    env.get('AGENT_QUOTA_NOTIFY_AT_PERCENTS').asArray(),
            },
            gateway: {
                enabled:                env.get('UTRAQUE_ENABLED').default('true').asBool(),
                baseUrl:                env.get('ANTHROPIC_BASE_URL').default('http://127.0.0.1:8317').asString(),
                localToken:             env.get('UTRAQUE_LOCAL_TOKEN').asString(),
                reportRequestTimeoutMs: env.get('UTRAQUE_REPORT_TIMEOUT_MS').asIntPositive(),
            },
        },
        discord: {
            botToken:      resources.DiscordBotToken.value,
            applicationId: resources.DiscordApplicationId.value,
            homeGuildId:   resources.DiscordHomeGuildId.value,
            // Discord presence configuration controls how bot status updates are displayed.
            // These values balance responsiveness with API rate limit compliance.
            presence:      {
                updateThrottleMs:      12_000,       // Throttle Discord API calls to avoid rate limiting (12s cooldown)
                idleTimeoutMs:         60_000,        // Transition to idle after 1 minute of inactivity
                idleRefreshIntervalMs: 300_000,       // Refresh idle status every 5 minutes to maintain visibility
                idleSignals:           {
                    bskyDiscoverEnabled:      true,
                    bskyForYouEnabled:        false,  // 10-item payload would dominate the snapshot menu
                    bskyNotificationsEnabled: true,
                    activityLogEnabled:       true,
                },
            },
            // Let TaskBoardConfigSchema supply the task board defaults.
            taskBoard: {},
        },
        perch: env.get('PERCH_ENABLED').default('true').asBool()
            ? {
                enabled:               true,
                timezone:              resolveTimezone(),
                intervalMinutes:       60,
                slotWindowMinutes:     45,
                interruptGraceMinutes: env.get('PERCH_INTERRUPT_GRACE_MINUTES').default('2').asIntPositive(),
                testMode:              env.get('PERCH_TEST_MODE_TRIGGER_ON_STARTUP').default('false').asBool()
                    ? {
                        triggerOnStartup: true,
                        forceSlot:        env.get('PERCH_TEST_MODE_FORCE_SLOT').asString() as 'pre-dawn' | 'mid-morning' | 'afternoon' | 'evening' | 'late-night' | undefined,
                    }
                    : undefined,
            }
            : undefined,
        session: {
            compactThresholdPercent:    env.get('SESSION_COMPACT_THRESHOLD_PERCENT').asIntPositive(),
            shutdownDeadlineMs:         env.get('SESSION_SHUTDOWN_DEADLINE_MS').asIntPositive(),
            shutdownTurnWaitMs:         env.get('SESSION_TURN_WAIT_MS').asIntPositive(),
            reopenTaskWaitMs:           env.get('SESSION_REOPEN_TASK_WAIT_MS').asIntPositive(),
            dailyCostCeilingUsd:        env.get('SESSION_DAILY_COST_CEILING_USD').asFloatPositive(),
            timezone:                   resolveTimezone(),
            compactThresholdMinPercent: env.get('SESSION_COMPACT_THRESHOLD_MIN_PERCENT').asIntPositive(),
            compactThresholdMaxPercent: env.get('SESSION_COMPACT_THRESHOLD_MAX_PERCENT').asIntPositive(),
            compactTargetIntervalMs:    env.get('SESSION_COMPACT_TARGET_INTERVAL_MS').asIntPositive(),
        },
        adminDiscordUserId:    resources.AdminDiscordUserId.value,
        adminDiscordChannelId: resources.AdminDiscordChannelId.value,
        email:                 resources.EmailUser.value
            ? {
                user:           resources.EmailUser.value,
                password:       resources.EmailPassword.value,
                wildDuckApiUrl: resources.WildDuckApiUrl.value,
                preview:        rawEmailPreviewConfig(),
            }
            : undefined,
        bsky: resources.BskyHandle.value && resources.BskyAppPassword.value
            ? {
                handle:      resources.BskyHandle.value,
                appPassword: resources.BskyAppPassword.value,
            }
            : undefined,
        typesafe: resources.TypesafeApiKey.value
            ? { apiKey: resources.TypesafeApiKey.value }
            : undefined,
        // Zotero (#157): an empty/unset key means "not configured", so no client or MCP server is built.
        zotero: resources.ZoteroApiKey.value
            ? {
                apiKey:             resources.ZoteroApiKey.value,
                groupId:            positiveIntEnv('ZOTERO_GROUP_ID'),
                userId:             positiveIntEnv('ZOTERO_USER_ID'),
                maxStoredFileBytes: positiveIntEnv('ZOTERO_MAX_STORED_FILE_BYTES'),
                crossrefMailto:     nonEmptyEnv('ZOTERO_CROSSREF_MAILTO'),
            }
            : undefined,
        // Browser config: unconditionally provide an empty object so Zod fills in all defaults.
        // Feature gating is done at runtime (process.platform === 'darwin') in src/index.ts.
        browser:     {},
        // Vector index config: provide env-var overrides or let Zod fill in all defaults.
        vectorIndex: {
            enabled:    env.get('VECTOR_INDEX_ENABLED').default('true').asBool(),
            dbPath:     env.get('VECTOR_INDEX_DB_PATH').asString(),
            modelSlug:  env.get('VECTOR_INDEX_MODEL_SLUG').asString() as '0.6b' | '4b' | undefined,
            modelQuant: env.get('VECTOR_INDEX_MODEL_QUANT').asString() as 'Q8_0' | 'Q4_K_M' | undefined,
        },
        storage: rawStorageConfig(),
        // Planned integrations (commented out until implemented):
        // caldav: {
        //     url:      resources.CaldavUrl.value,
        //     username: resources.CaldavUsername.value,
        //     password: resources.CaldavPassword.value,
        // },
        // box: {
        //     clientId:     resources.BoxClientId.value,
        //     clientSecret: resources.BoxClientSecret.value,
        // },
    };

    const result = configSchema.safeParse(rawConfig);

    if(!result.success) {
        const sensitiveFields = ['password', 'token', 'secret', 'apikey'];
        const safeErrors = result.error.issues.map((issue) => {
            const path = issue.path.join('.');
            const isSensitive = issue.path.some(p =>
                // Stryker disable next-line StringMethodArgSwap,llm: all sensitive-bearing config-schema keys end with password, token, secret, or apikey, so includes and endsWith are equivalent through loadConfig
                sensitiveFields.some(sf => String(p).toLowerCase().includes(sf)));
            return {
                path,
                message: isSensitive ? '[REDACTED]' : issue.message,
            };
        });
        throw new ConfigValidationError('Config validation failed', safeErrors);
    }

    return result.data;
}

export function loadDynamoDBConfig(resources: DynamoDBResources): DynamoDBConfig {
    const rawConfig = {
        tableName: resources.IsambardMemory.name,
    };

    const result = dynamoDBConfigSchema.safeParse(rawConfig);

    if(!result.success) {
        // dynamoDBConfigSchema has one flat field; every issue belongs to tableName.
        throw new ConfigValidationError('DynamoDB config validation failed', result.error.issues.map(issue => ({ path: 'tableName', message: issue.message })));
    }

    return result.data;
}
