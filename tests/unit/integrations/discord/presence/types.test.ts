import { describe, test, expect } from 'bun:test';
import { ToolDescriptions } from '@/agent/session/synopsis-generator';
import { ToolStatusMap } from '@/integrations/discord/presence/types';

// ToolDescriptions and getToolDescription moved to the session core with the turn synopsis
// generator (#39); their own tests live in tests/unit/agent/session/synopsis-generator.test.ts.
describe('types.ts', () => {
    describe('ToolStatusMap vs ToolDescriptions alignment', () => {
        test('should have ToolDescriptions entries for all memory tools in ToolStatusMap', () => {
            // All memory tools in ToolStatusMap should have descriptions

            const memoryTools = Object.keys(ToolStatusMap).filter(k => k.startsWith('mcp__memory__'));
            // Guard: the loop below asserts nothing if the filter ever matches no tool
            expect(memoryTools.length).toBeGreaterThan(0);
            for(const tool of memoryTools) {
                expect(ToolDescriptions[tool]).toBeDefined();
            }
        });
    });

    describe('ToolStatusMap string literal values', () => {
        // Kill StringLiteral mutants on lines 85, 86, 87
        test('should have non-empty string values for all memory tools', () => {
            expect(ToolStatusMap.mcp__memory__storeUserMemory).toBe('Recording user memory...');
            expect(ToolStatusMap.mcp__memory__storeUserMemory).not.toBe('');
            expect(ToolStatusMap.mcp__memory__storeUserMemory.length).toBeGreaterThan(0);

            expect(ToolStatusMap.mcp__memory__logEvent).toBe('Logging event...');
            expect(ToolStatusMap.mcp__memory__logEvent).not.toBe('');
            expect(ToolStatusMap.mcp__memory__logEvent.length).toBeGreaterThan(0);

            expect(ToolStatusMap.mcp__memory__search).toBe('Searching memories...');
            expect(ToolStatusMap.mcp__memory__search).not.toBe('');
            expect(ToolStatusMap.mcp__memory__search.length).toBeGreaterThan(0);
        });

        test('should have distinct values for each tool (not all empty strings)', () => {
            const values = [
                ToolStatusMap.mcp__memory__storeUserMemory,
                ToolStatusMap.mcp__memory__logEvent,
                ToolStatusMap.mcp__memory__search
            ];

            // All should be non-empty
            for(const value of values) {
                expect(value).not.toBe('');
            }

            // All should be distinct
            const uniqueValues = new Set(values);
            expect(uniqueValues.size).toBe(values.length);
        });
    });
});
