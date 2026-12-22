import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { originalAgentQuery } from '../../setup';

test('the Agent SDK uses options.env instead of inheriting the host environment', async () => {
    const marker = 'ISAMBARD_SDK_ENV_TEST_HOST_ONLY';
    // query() also stamps its SDK version onto the parent environment.
    const originalEnv = [marker, 'CLAUDE_AGENT_SDK_VERSION'].map(key => [key, process.env[key]] as const);
    const spawned = Promise.withResolvers<Record<string, string | undefined> | undefined>();
    // eslint-disable-next-line unicorn/prefer-event-target -- The SDK's SpawnedProcess expects Node process events.
    const child = Object.assign(new EventEmitter(), {
        stdin:    new Writable({ write: (_chunk, _encoding, callback) => { callback(); } }),
        stdout:   new PassThrough(),
        exitCode: null as number | null,
        killed:   false,
        kill:     () => false,
    });
    process.env[marker] = 'host-only';
    try {
        const query = originalAgentQuery({
            prompt:  'Unused test prompt',
            options: {
                pathToClaudeCodeExecutable: process.execPath,
                env:                        { ISAMBARD_SDK_ENV_TEST_CHILD_ONLY: 'child-only' },
                spawnClaudeCodeProcess:     ({ env }) => {
                    spawned.resolve({ ...env });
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
            expect(capturedEnv).toHaveProperty('ISAMBARD_SDK_ENV_TEST_CHILD_ONLY', 'child-only');
            expect(capturedEnv).not.toHaveProperty(marker);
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
