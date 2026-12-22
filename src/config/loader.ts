import env from 'env-var';
import { configSchema, storageConfigSchema, type Config } from './schemas';
import { ConfigValidationError } from '@/errors';
import { resolveTimezone } from '@/utils';

/**
 * Where the loader reads its settings from: environment variable names to values. The default is
 * the real process environment; tests pass an explicit object so they never depend on it.
 */
export type EnvSource = Readonly<Record<string, string | undefined>>;

/**
 * The environment variables that hold secrets and are read by the loader: the seven secrets of the
 * `op run` environment file plus the raw gateway token. Anything that passes the environment on
 * to a subprocess uses this list to keep these values out of it. Every variable the loader reads
 * is on exactly one of this list and `PLAIN_ENV_VAR_NAMES`: the reader's `secret` accessor only
 * accepts a name from this list, its `plain` accessor only a name from the other.
 */
export const SECRET_ENV_VAR_NAMES = [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'DISCORD_BOT_TOKEN',
    'EMAIL_PASSWORD',
    'BSKY_APP_PASSWORD',
    'TYPESAFE_API_KEY',
    'ZOTERO_API_KEY',
    'DATABASE_ENCRYPTION_KEY',
    'UTRAQUE_LOCAL_TOKEN',
] as const;

/**
 * Every other environment variable the loader reads: settings, not secrets. A variable read
 * through the `plain` accessor must be on this list, so a new credential cannot be read as a plain
 * setting by accident; adding a read means adding its name to one list or the other.
 */
export const PLAIN_ENV_VAR_NAMES = [
    'NODE_ENV',
    'LOG_LEVEL',
    'PORT',
    'ISAMBARD_MAIN_MODEL',
    'ISAMBARD_FALLBACK_MODEL',
    'AGENT_QUOTA_POLL_INTERVAL_MS',
    'AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT',
    'AGENT_QUOTA_NOTIFY_AT_PERCENTS',
    'UTRAQUE_ENABLED',
    'ANTHROPIC_BASE_URL',
    'UTRAQUE_REPORT_TIMEOUT_MS',
    'DISCORD_APPLICATION_ID',
    'DISCORD_HOME_GUILD_ID',
    'PERCH_ENABLED',
    'PERCH_INTERRUPT_GRACE_MINUTES',
    'PERCH_TEST_MODE_TRIGGER_ON_STARTUP',
    'PERCH_TEST_MODE_FORCE_SLOT',
    'SESSION_COMPACT_THRESHOLD_PERCENT',
    'SESSION_SHUTDOWN_DEADLINE_MS',
    'SESSION_TURN_WAIT_MS',
    'SESSION_REOPEN_TASK_WAIT_MS',
    'SESSION_DAILY_COST_CEILING_USD',
    'SESSION_COMPACT_THRESHOLD_MIN_PERCENT',
    'SESSION_COMPACT_THRESHOLD_MAX_PERCENT',
    'SESSION_COMPACT_TARGET_INTERVAL_MS',
    'ADMIN_DISCORD_USER_ID',
    'ADMIN_DISCORD_CHANNEL_ID',
    'EMAIL_USER',
    'WILDDUCK_API_URL',
    'EMAIL_PREVIEW',
    'EMAIL_PREVIEW_PORT',
    'EMAIL_PREVIEW_PUBLIC_BASE_URL',
    'EMAIL_PREVIEW_TTL_HOURS',
    'EMAIL_PREVIEW_INBOUND_TTL_HOURS',
    'EMAIL_PREVIEW_ALLOWED_LOGINS',
    'BSKY_HANDLE',
    'ZOTERO_GROUP_ID',
    'ZOTERO_USER_ID',
    'ZOTERO_MAX_STORED_FILE_BYTES',
    'ZOTERO_CROSSREF_MAILTO',
    'VECTOR_INDEX_ENABLED',
    'VECTOR_INDEX_MODEL_SLUG',
    'VECTOR_INDEX_MODEL_QUANT',
    'ISAMBARD_DB_PATH',
] as const;

type SecretEnvVarName = (typeof SECRET_ENV_VAR_NAMES)[number];
type PlainEnvVarName = (typeof PLAIN_ENV_VAR_NAMES)[number];

/**
 * One reader over one `EnvSource`, shared by every read the loader makes. The unrestricted
 * `env-var` reader stays inside this function; the loader sees only the two typed accessors.
 * `plain` starts a read of a setting, `secret` returns a secret's value exactly as set: an empty
 * secret needs no special case, since each one is either validated as non-empty or only switches
 * its feature on when it is truthy.
 */
function envReader(source: EnvSource) {
    const variables = env.from(source);
    return {
        plain:  (name: PlainEnvVarName) => variables.get(name),
        secret: (name: SecretEnvVarName): string | undefined => variables.get(name).asString(),
    };
}
type EnvReader = ReturnType<typeof envReader>;

/** An env var's value, with an empty string counted as unset. */
function nonEmptyEnv(reader: EnvReader, name: PlainEnvVarName): string | undefined {
    // Stryker disable next-line LlmNullish: an unset variable reads as undefined, and `?? ''` would turn that into '' which the next line maps straight back to undefined, so the result is identical
    const value = reader.plain(name).asString();
    return value === '' ? undefined : value;
}

/** A positive-integer env var, with an empty string counted as unset (env-var throws on ''). */
function positiveIntEnv(reader: EnvReader, name: PlainEnvVarName): number | undefined {
    // Stryker disable next-line LlmNullish: the two reads of the variable agree for any EnvSource that holds values (a plain record, process.env), so once the first read is non-empty asIntPositive() returns a number or throws and never undefined; `?? 0` could differ only for a source whose getter returns different values on successive reads, which is not a source this loader is given.
    return nonEmptyEnv(reader, name) === undefined ? undefined : reader.plain(name).asIntPositive();
}

/**
 * The raw draft preview settings (#158). Every one is optional, an empty value counts as unset,
 * and the schema supplies the defaults: automatic Tailscale setup on port 8787.
 */
function rawEmailPreviewConfig(reader: EnvReader): Record<string, unknown> {
    const allowedLogins = reader.plain('EMAIL_PREVIEW_ALLOWED_LOGINS').asArray();
    return {
        mode:            nonEmptyEnv(reader, 'EMAIL_PREVIEW'),
        port:            nonEmptyEnv(reader, 'EMAIL_PREVIEW_PORT'),
        publicBaseUrl:   nonEmptyEnv(reader, 'EMAIL_PREVIEW_PUBLIC_BASE_URL'),
        ttlHours:        nonEmptyEnv(reader, 'EMAIL_PREVIEW_TTL_HOURS'),
        inboundTtlHours: nonEmptyEnv(reader, 'EMAIL_PREVIEW_INBOUND_TTL_HOURS'),
        allowedLogins:   allowedLogins?.length ? allowedLogins : undefined,
    };
}

/** The raw storage settings (#155): the database path, with an empty value counted as unset. */
function rawStorageConfig(reader: EnvReader): Record<string, unknown> {
    return { dbPath: nonEmptyEnv(reader, 'ISAMBARD_DB_PATH') };
}

/**
 * The database path alone (#155), without loading the rest of the configuration: operator tools
 * use it without Discord settings. The same rules as `loadConfig().storage.dbPath`.
 */
export function loadStorageDbPath(source: EnvSource = process.env): string {
    const result = storageConfigSchema.safeParse(rawStorageConfig(envReader(source)));
    if(!result.success) {
        // storageConfigSchema has one field; every issue belongs to dbPath.
        throw new ConfigValidationError('Storage config validation failed', result.error.issues.map(issue => ({ path: 'storage.dbPath', message: issue.message })));
    }
    return result.data.dbPath;
}

/**
 * Loads and validates the configuration from `source` (the process environment by default). The
 * environment is supplied at start by `scripts/start.sh` (`bun run start`), which runs
 * `op run --env-file=isambard.op.env --env-file=isambard.local.env`
 * (the secret references, then the plain settings); every read below goes through the one reader
 * made from `source`. An empty value counts as unset.
 */
export function loadConfig(source: EnvSource = process.env): Config {
    const reader = envReader(source);
    const emailUser = nonEmptyEnv(reader, 'EMAIL_USER');
    const bskyHandle = nonEmptyEnv(reader, 'BSKY_HANDLE');
    const bskyAppPassword = reader.secret('BSKY_APP_PASSWORD');
    const typesafeApiKey = reader.secret('TYPESAFE_API_KEY');
    const zoteroApiKey = reader.secret('ZOTERO_API_KEY');
    const emailPassword = reader.secret('EMAIL_PASSWORD');
    const rawConfig = {
        // Defaults for an unset or empty value: development, debug and port 3000.
        app: {
            nodeEnv:  nonEmptyEnv(reader, 'NODE_ENV') ?? 'development',
            logLevel: nonEmptyEnv(reader, 'LOG_LEVEL') ?? 'debug',
            port:     nonEmptyEnv(reader, 'PORT') ?? '3000',
        },
        agent: {
            oauthToken:    reader.secret('CLAUDE_CODE_OAUTH_TOKEN'),
            mainModel:     nonEmptyEnv(reader, 'ISAMBARD_MAIN_MODEL'),
            // Left unset, agentConfigSchema supplies the default 'sonnet'.
            fallbackModel: nonEmptyEnv(reader, 'ISAMBARD_FALLBACK_MODEL'),
            // Session-peers block 5: quota thresholds and the perch ceiling. Every field is an
            // optional env-var override — left unset, Zod's quotaConfigSchema fills the default.
            quota:         {
                // Stryker disable next-line llm: asInt differs from asIntPositive only for negative values, which quotaConfigSchema's .positive() rejects, so loadConfig throws either way and only the error's identity changes
                pollIntervalMs:      reader.plain('AGENT_QUOTA_POLL_INTERVAL_MS').asIntPositive(),
                // Stryker disable next-line llm: asInt differs from asIntPositive only for negative values, which quotaConfigSchema's .positive() rejects, so loadConfig throws either way and only the error's identity changes
                perchPauseAtPercent: reader.plain('AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT').asIntPositive(),
                // asArray()'s own default delimiter is ',' — passing it explicitly only adds a
                // string literal whose mutant is equivalent (env-var reads the delimiter as
                // `delimiter || ','`, so an empty one still splits on commas).
                notifyAtPercents:    reader.plain('AGENT_QUOTA_NOTIFY_AT_PERCENTS').asArray(),
            },
            gateway: {
                enabled:                reader.plain('UTRAQUE_ENABLED').default('true').asBool(),
                baseUrl:                reader.plain('ANTHROPIC_BASE_URL').default('http://127.0.0.1:8317').asString(),
                localToken:             reader.secret('UTRAQUE_LOCAL_TOKEN'),
                reportRequestTimeoutMs: reader.plain('UTRAQUE_REPORT_TIMEOUT_MS').asIntPositive(),
            },
        },
        discord: {
            botToken:      reader.secret('DISCORD_BOT_TOKEN'),
            applicationId: nonEmptyEnv(reader, 'DISCORD_APPLICATION_ID'),
            homeGuildId:   nonEmptyEnv(reader, 'DISCORD_HOME_GUILD_ID'),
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
        perch: reader.plain('PERCH_ENABLED').default('true').asBool()
            ? {
                enabled:               true,
                timezone:              resolveTimezone(),
                intervalMinutes:       60,
                slotWindowMinutes:     45,
                interruptGraceMinutes: reader.plain('PERCH_INTERRUPT_GRACE_MINUTES').default('2').asIntPositive(),
                testMode:              reader.plain('PERCH_TEST_MODE_TRIGGER_ON_STARTUP').default('false').asBool()
                    ? {
                        triggerOnStartup: true,
                        forceSlot:        reader.plain('PERCH_TEST_MODE_FORCE_SLOT').asString() as 'pre-dawn' | 'mid-morning' | 'afternoon' | 'evening' | 'late-night' | undefined,
                    }
                    : undefined,
            }
            : undefined,
        session: {
            compactThresholdPercent:    reader.plain('SESSION_COMPACT_THRESHOLD_PERCENT').asIntPositive(),
            shutdownDeadlineMs:         reader.plain('SESSION_SHUTDOWN_DEADLINE_MS').asIntPositive(),
            shutdownTurnWaitMs:         reader.plain('SESSION_TURN_WAIT_MS').asIntPositive(),
            reopenTaskWaitMs:           reader.plain('SESSION_REOPEN_TASK_WAIT_MS').asIntPositive(),
            dailyCostCeilingUsd:        reader.plain('SESSION_DAILY_COST_CEILING_USD').asFloatPositive(),
            timezone:                   resolveTimezone(),
            compactThresholdMinPercent: reader.plain('SESSION_COMPACT_THRESHOLD_MIN_PERCENT').asIntPositive(),
            compactThresholdMaxPercent: reader.plain('SESSION_COMPACT_THRESHOLD_MAX_PERCENT').asIntPositive(),
            compactTargetIntervalMs:    reader.plain('SESSION_COMPACT_TARGET_INTERVAL_MS').asIntPositive(),
        },
        adminDiscordUserId:    nonEmptyEnv(reader, 'ADMIN_DISCORD_USER_ID'),
        adminDiscordChannelId: nonEmptyEnv(reader, 'ADMIN_DISCORD_CHANNEL_ID'),
        // Email is on when EMAIL_USER is set; it then needs the password and the API URL.
        email:                 emailUser
            ? {
                user:           emailUser,
                password:       emailPassword,
                wildDuckApiUrl: nonEmptyEnv(reader, 'WILDDUCK_API_URL'),
                preview:        rawEmailPreviewConfig(reader),
            }
            : undefined,
        // Bluesky needs both the handle and the app password.
        bsky: bskyHandle && bskyAppPassword
            ? {
                handle:      bskyHandle,
                appPassword: bskyAppPassword,
            }
            : undefined,
        typesafe: typesafeApiKey
            ? { apiKey: typesafeApiKey }
            : undefined,
        // Zotero (#157): an empty/unset key means "not configured", so no client or MCP server is built.
        zotero: zoteroApiKey
            ? {
                apiKey:             zoteroApiKey,
                groupId:            positiveIntEnv(reader, 'ZOTERO_GROUP_ID'),
                userId:             positiveIntEnv(reader, 'ZOTERO_USER_ID'),
                maxStoredFileBytes: positiveIntEnv(reader, 'ZOTERO_MAX_STORED_FILE_BYTES'),
                crossrefMailto:     nonEmptyEnv(reader, 'ZOTERO_CROSSREF_MAILTO'),
            }
            : undefined,
        // Browser config: unconditionally provide an empty object so Zod fills in all defaults.
        // Feature gating is done at runtime (process.platform === 'darwin') in src/index.ts.
        browser:     {},
        // Vector index config: provide env-var overrides or let Zod fill in all defaults.
        vectorIndex: {
            enabled:    reader.plain('VECTOR_INDEX_ENABLED').default('true').asBool(),
            modelSlug:  reader.plain('VECTOR_INDEX_MODEL_SLUG').asString() as '0.6b' | '4b' | undefined,
            modelQuant: reader.plain('VECTOR_INDEX_MODEL_QUANT').asString() as 'Q8_0' | 'Q4_K_M' | undefined,
        },
        storage: { ...rawStorageConfig(reader), encryptionKey: reader.secret('DATABASE_ENCRYPTION_KEY') },
        // Planned integrations (not read yet): Box would add its own variable names here.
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
