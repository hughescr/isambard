/**
 * Builds the envelope of a perch slot from the slot table. The format of the `[PERCH ...]` text
 * belongs to `buildPerchEnvelope` (`@/agent/session`).
 *
 * On purpose, every slot carries the full perch context, and never only what changed since an
 * earlier turn (as the conversation's `ContextPolicy` does): perch turns are about an hour apart, so
 * each one must stand alone.
 *
 * @module agent/perch/envelope
 */
import { formatSlotName, getSlotConfig } from './schedule';
import type { PerchSlot } from './types';
import { buildPerchEnvelope, type QueryEnvelope } from '@/agent/session';
import type { SuggestionLevel } from '@/config';

/**
 * Maps a slot's {@link SuggestionLevel} onto the 0-3 scale `buildPerchEnvelope`'s
 * `suggestionLevel` renders as `Suggestion level: N of 3.`. `undefined` (the unscheduled slot,
 * which is not in the slot table) maps to 0 — off the bottom of the scale, since there is
 * no suggestion at all outside a defined window.
 */
function suggestionLevelToNumber(level: SuggestionLevel | undefined): number {
    switch(level) {
        case 'strongly_suggestive': {
            return 3;
        }
        case 'moderate': {
            return 2;
        }
        case 'open':
        case 'light_touch': {
            return 1;
        }
        case undefined: {
            return 0;
        }
    }
}

/** Computes a slot's `endsAt`: `slotWindowMinutes` after the trigger that started it. */
export function computeSlotEndsAt(trigger: Date, slotWindowMinutes: number): Date {
    return new Date(trigger.getTime() + slotWindowMinutes * 60_000);
}

/** Inputs to {@link buildPerchSlotEnvelope}. */
export interface BuildPerchSlotEnvelopeParams {
    slot:               PerchSlot
    now:                Date
    timezone:           string
    endsAt:             Date
    timeHeader:         string
    perchContext:       string
    backgroundSummary?: string
}

/**
 * Builds a perch-slot turn envelope: `formatSlotName(slot)` for the header's slot name,
 * `getSlotConfig(slot)`'s hint (empty for the unscheduled slot, which has none) and
 * {@link suggestionLevelToNumber}'s mapping of the slot's suggestion level, delegating the
 * actual header/body rendering to `buildPerchEnvelope` (`@/agent/session`, P6).
 * @param params Perch slot envelope inputs
 * @returns A `perch`-kind {@link QueryEnvelope}
 */
export function buildPerchSlotEnvelope(params: BuildPerchSlotEnvelopeParams): QueryEnvelope {
    const { slot, now, timezone, endsAt, timeHeader, perchContext, backgroundSummary } = params;
    const config = getSlotConfig(slot);

    return buildPerchEnvelope({
        slotName:        formatSlotName(slot),
        now,
        timezone,
        endsAt,
        suggestionLevel: suggestionLevelToNumber(config?.level),
        backgroundSummary,
        slotHint:        config?.hint ?? '',
        perchContext,
        timeHeader,
    });
}
