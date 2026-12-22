/** Slot on the host object (`globalThis` in production) that keeps the key across hot reloads. */
const KEY_SLOT = '__isambardDatabaseEncryptionKey';

/**
 * Runs `load`, which reads the configuration from `environment`, and then takes
 * `DATABASE_ENCRYPTION_KEY` out of `environment`. A dependency can start a child process with the
 * whole process environment (node-llama-cpp does, to test and to build its native binary), which
 * `buildChildEnvironment` cannot filter, so the key must be gone before anything is started.
 * Bun's `--hot` evaluates the entry again in the same process: `host` keeps the key, and it is back
 * in `environment` only while `load` runs.
 *
 * Not covered: Bun starts the browser process of `Bun.WebView`, and any `Bun.spawn` without `env`,
 * with the environment that this process was started with, so a `Bun.spawn` always needs `env`.
 */
export function withholdDatabaseKey<T>(host: Record<string, unknown>, environment: Record<string, string | undefined>, load: () => T): T {
    const key = environment.DATABASE_ENCRYPTION_KEY ?? host[KEY_SLOT];
    if(typeof key !== 'string') {
        return load();
    }
    host[KEY_SLOT] = key;
    environment.DATABASE_ENCRYPTION_KEY = key;
    try {
        return load();
    } finally {
        delete environment.DATABASE_ENCRYPTION_KEY;
    }
}
