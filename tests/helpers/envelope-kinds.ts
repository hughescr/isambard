/**
 * Test-owned lists of every {@link EnvelopeKind}, for table-driven tests that must stay exhaustive
 * as the union grows. The kind names are written once, as the keys of one object literal whose
 * `satisfies Record<EnvelopeKind, true>` makes typecheck fail when the union gains a member
 * (missing property) or loses one (unknown property); both lists below derive from it.
 *
 * @module tests/helpers/envelope-kinds
 */
import type { EnvelopeKind } from '@/agent/session/types';

const KIND_TABLE = {
    discord:      true,
    perch:        true,
    notification: true,
    catchup:      true,
    wrapup:       true,
    continuation: true,
    compact:      true,
    boot:         true,
    task:         true,
    peer:         true,
} satisfies Record<EnvelopeKind, true>;

/** Every {@link EnvelopeKind} member, in the union's order. */
// boundary cast: Object.keys widens to string[]; KIND_TABLE's `satisfies` guarantees its keys are exactly EnvelopeKind.
export const EVERY_ENVELOPE_KIND: readonly EnvelopeKind[] = Object.keys(KIND_TABLE) as EnvelopeKind[];

/** Every {@link EnvelopeKind} member except `'discord'`, in the union's order. */
export const EVERY_NON_DISCORD_ENVELOPE_KIND: readonly Exclude<EnvelopeKind, 'discord'>[] = EVERY_ENVELOPE_KIND.filter((kind): kind is Exclude<EnvelopeKind, 'discord'> => kind !== 'discord');
