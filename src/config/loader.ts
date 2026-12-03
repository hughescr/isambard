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
 * The environment variables that hold secrets and are read by the loader: the six secrets of the
 * `op run` environment file plus the raw gateway token. Anything that passes the environment on
 * to a subprocess uses this list to keep these values out of it. A secret cannot be added to the
 * loader without being added here: `secretEnv` only accepts a name from this list.
 */
export const SECRET_ENV_VAR_NAMES = [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'DISCORD_BOT_TOKEN',
    'EMAIL_PASSWORD',
    'BSKY_APP_PASSWORD',
    'TYPESAFE_API_KEY',
    'ZOTERO_API_KEY',
    'UTRAQUE_LOCAL_TOKEN',
] as const;

type SecretEnvVarName = (typeof SECRET_ENV_VAR_NAMES)[number];

/** One reader over one `EnvSource`, shared by every read the loader makes. */
function envReader(source: EnvSource) {
    return env.from(source);
}
type EnvReader = ReturnType<typeof envReader>;

/** An env var's value, with an empty string counted as unset. */
function nonEmptyEnv(reader: EnvReader, name: string): string | undefined {
    const value = reader.get(name).asString();
    return value === '' ? undefined : value;
}

/**
 * A secret's value, exactly as set. The one way the loader reads a secret, and it only accepts a
 * name from `SECRET_ENV_VAR_NAMES`. An empty secret needs no special case: each one is either
 * validated as non-empty or only switches its feature on when it is truthy.
 */
function secretEnv(reader: EnvReader, name: SecretEnvVarName): string | undefined {
    return reader.get(name).asString();
}

/** A positive-integer env var, with an empty string counted as unset (env-var throws on ''). */
function positiveIntEnv(reader: EnvReader, name: string): number | undefined {
    return nonEmptyEnv(reader, name) === undefined ? undefined : reader.get(name).asIntPositive();
}

/**
 * The raw draft preview settings (#158). Every one is optional, an empty value counts as unset,
 * and the schema supplies the defaults: automatic Tailscale setup on port 8787.
 */
function rawEmailPreviewConfig(reader: EnvReader): Record<string, unknown> {
    const allowedLogins = reader.get('EMAIL_PREVIEW_ALLOWED_LOGINS').asArray();
    return {
        mode:          nonEmptyEnv(reader, 'EMAIL_PREVIEW'),
        port:          nonEmptyEnv(reader, 'EMAIL_PREVIEW_PORT'),
        publicBaseUrl: nonEmptyEnv(reader, 'EMAIL_PREVIEW_PUBLIC_BASE_URL'),
        ttlHours:      nonEmptyEnv(reader, 'EMAIL_PREVIEW_TTL_HOURS'),
        allowedLogins: allowedLogins?.length ? allowedLogins : undefined,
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
 * environment is supplied at start by `op run --env-file=isambard.op.env`; every read below goes
 * through the one reader made from `source`. An empty value counts as unset.
 */
export function loadConfig(source: EnvSource = process.env): Config {
    const reader = envReader(source);
    const emailUser = nonEmptyEnv(reader, 'EMAIL_USER');
    const bskyHandle = nonEmptyEnv(reader, 'BSKY_HANDLE');
    const bskyAppPassword = secretEnv(reader, 'BSKY_APP_PASSWORD');
    const typesafeApiKey = secretEnv(reader, 'TYPESAFE_API_KEY');
    const zoteroApiKey = secretEnv(reader, 'ZOTERO_API_KEY');
    const emailPassword = secretEnv(reader, 'EMAIL_PASSWORD');
    const rawConfig = {
        // Defaults for an unset or empty value: development, debug and port 3000.
        app: {
            nodeEnv:  nonEmptyEnv(reader, 'NODE_ENV') ?? 'development',
            logLevel: nonEmptyEnv(reader, 'LOG_LEVEL') ?? 'debug',
            port:     nonEmptyEnv(reader, 'PORT') ?? '3000',
        },
        agent: {
            oauthToken:    secretEnv(reader, 'CLAUDE_CODE_OAUTH_TOKEN'),
            mainModel:     nonEmptyEnv(reader, 'ISAMBARD_MAIN_MODEL'),
            // Left unset, agentConfigSchema supplies the default 'sonnet'.
            fallbackModel: nonEmptyEnv(reader, 'ISAMBARD_FALLBACK_MODEL'),
            // Session-peers block 5: quota thresholds and the perch ceiling. Every field is an
            // optional env-var override — left unset, Zod's quotaConfigSchema fills the default.
            quota:         {
                // Stryker disable next-line llm: asInt differs from asIntPositive only for negative values, which quotaConfigSchema's .positive() rejects, so loadConfig throws either way and only the error's identity changes
                pollIntervalMs:      reader.get('AGENT_QUOTA_POLL_INTERVAL_MS').asIntPositive(),
                // Stryker disable next-line llm: asInt differs from asIntPositive only for negative values, which quotaConfigSchema's .positive() rejects, so loadConfig throws either way and only the error's identity changes
                perchPauseAtPercent: reader.get('AGENT_QUOTA_PERCH_PAUSE_AT_PERCENT').asIntPositive(),
                // asArray()'s own default delimiter is ',' — passing it explicitly only adds a
                // string literal whose mutant is equivalent (env-var reads the delimiter as
                // `delimiter || ','`, so an empty one still splits on commas).
                notifyAtPercents:    reader.get('AGENT_QUOTA_NOTIFY_AT_PERCENTS').asArray(),
            },
            gateway: {
                enabled:                reader.get('UTRAQUE_ENABLED').default('true').asBool(),
                baseUrl:                reader.get('ANTHROPIC_BASE_URL').default('http://127.0.0.1:8317').asString(),
                localToken:             secretEnv(reader, 'UTRAQUE_LOCAL_TOKEN'),
                reportRequestTimeoutMs: reader.get('UTRAQUE_REPORT_TIMEOUT_MS').asIntPositive(),
            },
        },
        discord: {
            botToken:      secretEnv(reader, 'DISCORD_BOT_TOKEN'),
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
        perch: reader.get('PERCH_ENABLED').default('true').asBool()
            ? {
                enabled:               true,
                timezone:              resolveTimezone(),
                intervalMinutes:       60,
                slotWindowMinutes:     45,
                interruptGraceMinutes: reader.get('PERCH_INTERRUPT_GRACE_MINUTES').default('2').asIntPositive(),
                testMode:              reader.get('PERCH_TEST_MODE_TRIGGER_ON_STARTUP').default('false').asBool()
                    ? {
                        triggerOnStartup: true,
                        forceSlot:        reader.get('PERCH_TEST_MODE_FORCE_SLOT').asString() as 'pre-dawn' | 'mid-morning' | 'afternoon' | 'evening' | 'late-night' | undefined,
                    }
                    : undefined,
            }
            : undefined,
        session: {
            compactThresholdPercent:    reader.get('SESSION_COMPACT_THRESHOLD_PERCENT').asIntPositive(),
            shutdownDeadlineMs:         reader.get('SESSION_SHUTDOWN_DEADLINE_MS').asIntPositive(),
            shutdownTurnWaitMs:         reader.get('SESSION_TURN_WAIT_MS').asIntPositive(),
            reopenTaskWaitMs:           reader.get('SESSION_REOPEN_TASK_WAIT_MS').asIntPositive(),
            dailyCostCeilingUsd:        reader.get('SESSION_DAILY_COST_CEILING_USD').asFloatPositive(),
            timezone:                   resolveTimezone(),
            compactThresholdMinPercent: reader.get('SESSION_COMPACT_THRESHOLD_MIN_PERCENT').asIntPositive(),
            compactThresholdMaxPercent: reader.get('SESSION_COMPACT_THRESHOLD_MAX_PERCENT').asIntPositive(),
            compactTargetIntervalMs:    reader.get('SESSION_COMPACT_TARGET_INTERVAL_MS').asIntPositive(),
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
            enabled:    reader.get('VECTOR_INDEX_ENABLED').default('true').asBool(),
            modelSlug:  reader.get('VECTOR_INDEX_MODEL_SLUG').asString() as '0.6b' | '4b' | undefined,
            modelQuant: reader.get('VECTOR_INDEX_MODEL_QUANT').asString() as 'Q8_0' | 'Q4_K_M' | undefined,
        },
        storage: rawStorageConfig(reader),
        // Planned integrations (not read yet): CalDAV and Box would add their own variable names here.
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
