import { describe, expect, test } from 'bun:test';
import { counted } from '../../../src/agent/email-tool-text';

describe('counted', () => {
    test.each([
        [0, '0 messages'],
        [1, '1 message'],
        [2, '2 messages'],
        [-1, '-1 messages'],
        [-2, '-2 messages'],
    ])('%i is written as %j', (count, text) => {
        expect(counted(count, 'message', 'messages')).toBe(text);
    });
});
