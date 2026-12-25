import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import {

    channelStorageRecordSchema,

    WELL_KNOWN_CHANNELS,
    wellKnownChannelSchema,

    type WellKnownChannel
} from '../../../../../src/integrations/discord/channel-registry/types';
import { createChannelId, createGuildId } from '../../../../../src/integrations/discord/types';

describe('channel-registry/types', () => {
    describe('wellKnownChannelSchema', () => {
        it('should accept valid well-known channel types', () => {
            const validChannels: WellKnownChannel[] = ['general', 'catch-up', 'perch-time', 'fallback'];
            for(const channel of validChannels) {
                expect(wellKnownChannelSchema.parse(channel)).toBe(channel);
            }
        });

        it('should reject invalid channel types', () => {
            expect(() => wellKnownChannelSchema.parse('invalid')).toThrow(z.ZodError);
            expect(() => wellKnownChannelSchema.parse('')).toThrow(z.ZodError);
            expect(() => wellKnownChannelSchema.parse(null)).toThrow(z.ZodError);
            expect(() => wellKnownChannelSchema.parse(undefined)).toThrow(z.ZodError);
        });

        it('should match WELL_KNOWN_CHANNELS constant', () => {
            expect(WELL_KNOWN_CHANNELS).toEqual(['general', 'catch-up', 'perch-time', 'fallback']);
            // Verify all constants are valid
            for(const channel of WELL_KNOWN_CHANNELS) {
                expect(wellKnownChannelSchema.parse(channel)).toBe(channel);
            }
        });
    });

    describe('channelStorageRecordSchema', () => {
        const validRecord = {
            channelId: createChannelId('123456789'),
            guildId:   createGuildId('987654321'),
            createdAt: '2024-01-01T00:00:00.000Z',
            updatedAt: '2024-01-01T00:00:00.000Z',
        };

        it('should default isMuted to false when not specified', () => {
            const result = channelStorageRecordSchema.parse(validRecord);
            expect(result.isMuted).toBe(false);
        });

        it('should accept explicit isMuted values', () => {
            const mutedRecord = { ...validRecord, isMuted: true };
            const result = channelStorageRecordSchema.parse(mutedRecord);
            expect(result.isMuted).toBe(true);

            const unmutedRecord = { ...validRecord, isMuted: false };
            const result2 = channelStorageRecordSchema.parse(unmutedRecord);
            expect(result2.isMuted).toBe(false);
        });

        it('should accept optional isWellKnown field', () => {
            const withWellKnown = { ...validRecord, isWellKnown: 'general' as const };
            const result = channelStorageRecordSchema.parse(withWellKnown);
            expect(result.isWellKnown).toBe('general');
        });

        it('should reject missing required fields', () => {
            const missing = { ...validRecord };
            delete (missing as Partial<typeof missing>).channelId;
            expect(() => channelStorageRecordSchema.parse(missing)).toThrow(z.ZodError);
        });
    });
});
