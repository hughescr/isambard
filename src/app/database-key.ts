/**
 * Runs `load`, which reads the configuration from `environment`, and then takes
 * `DATABASE_ENCRYPTION_KEY` out of `environment`. A dependency can start a child process with the
 * whole process environment (node-llama-cpp does, to test and to build its native binary), which
 * `buildChildEnvironment` cannot filter, so the key must be gone before anything is started.
 *
 * Not covered: Bun starts the browser process of `Bun.WebView`, and any `Bun.spawn` without `env`,
 * with the environment that this process was started with, so a `Bun.spawn` always needs `env`.
 */
export function withholdDatabaseKey<T>(environment: Record<string, string | undefined>, load: () => T): T {
    try {
        return load();
    } finally {
        delete environment.DATABASE_ENCRYPTION_KEY;
    }
}
