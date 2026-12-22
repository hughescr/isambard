import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { originalAgentQuery } from '../../setup';

test('the Agent SDK uses options.env instead of inheriting the host environment', async () => {
    const marker = 'ISAMBARD_SDK_ENV_TEST_HOST_ONLY';
    const childKey = 'ISAMBARD_SDK_ENV_TEST_EXPLICIT';
    // query() also stamps its SDK version onto the parent environment.
    const originalEnv = [marker, childKey, 'CLAUDE_AGENT_SDK_VERSION'].map(key => [key, process.env[key]] as const);
    const spawned = Promise.withResolvers<{ hasHostMarker: boolean, childValue: string | undefined } | undefined>();
    // eslint-disable-next-line unicorn/prefer-event-target -- The SDK's SpawnedProcess expects Node process events.
    const child = Object.assign(new EventEmitter(), {
        stdin:    new Writable({ write: (_chunk, _encoding, callback) => { callback(); } }),
        stdout:   new PassThrough(),
        exitCode: null as number | null,
        killed:   false,
        kill:     () => false,
    });
    process.env[marker] = 'host-only';
    process.env[childKey] = 'host-value';
    try {
        const query = originalAgentQuery({
            prompt:  'Unused test prompt',
            options: {
                // Keep the fallback path non-executable in case an SDK upgrade skips the spawn hook.
                pathToClaudeCodeExecutable: '/dev/null',
                env:                        { [childKey]: 'child-value' },
                spawnClaudeCodeProcess:     ({ env }) => {
                    // Capture only synthetic keys so an SDK regression cannot expose secrets in failure output.
                    spawned.resolve({ hasHostMarker: Object.hasOwn(env, marker), childValue: env[childKey] });
                    return child;
                },
            },
        });
        try {
            const next = query.next();
            const capturedEnv = await Promise.race([spawned.promise, next.then(() => undefined)]);
            // Simulate a clean process exit without waiting on the SDK's shutdown timeout.
            child.exitCode = 0;
            child.stdin.end();
            child.stdout.end();
            child.emit('exit', 0, null);
            const end = await next;
            expect(end.done).toBe(true);
            expect(capturedEnv).toEqual({ hasHostMarker: false, childValue: 'child-value' });
        } finally {
            query.close();
            spawned.resolve(undefined);
        }
    } finally {
        for(const [key, value] of originalEnv) {
            if(value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
});
