import { describe, expect, it } from 'bun:test';
import { classifyClaudeError } from '../../../src/agent/claude-retry';

describe('classifyClaudeError', () => {
    it.each([
        { message: 'Connection failed: ECONNRESET' },
        { message: 'ETIMEDOUT while reading' },
        { message: 'Connection refused: ECONNREFUSED' },
        { message: 'ECONNRESET behind a client error', status: 400 },
        { message: 'Too Many Requests', status: 429 },
        { message: 'Internal Server Error', status: 500 },
        { message: 'Overloaded', status: 529 },
        { message: '', status: 503 },
    ])('allows a repeat after %j', (failure) => {
        expect(classifyClaudeError(failure)).toEqual({ category: 'transient', message: failure.message });
    });

    it.each([
        { message: 'error_max_turns' },
        { message: 'getaddrinfo ENOTFOUND' },
        { message: '' },
        { message: 'Bad Request', status: 400 },
        { message: 'Unauthorized', status: 401 },
        { message: 'no answer of an error', status: 200 },
    ])('allows no repeat after %j', (failure) => {
        expect(classifyClaudeError(failure)).toEqual({ category: 'permanent', message: failure.message });
    });
});
