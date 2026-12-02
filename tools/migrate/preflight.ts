import type { SessionRole } from '../../src/agent/session/types';
import type { ClassificationResult } from './classify';
import type { LiveRows } from './cutoff';
import { compareText, type LegacyKeys } from './legacy/shared';

const KNOWN_SESSION_ROLES: Record<SessionRole, true> = { conversation: true, perch: true };

export interface PreflightCheck {
    id:      string
    message: string
    /** The offending rows; a check fails exactly when this is nonempty. */
    rows:    LegacyKeys[]
    /** Extra report lines for a failing check; empty for checks whose rows say everything. */
    details: string[]
}

function check(id: string, message: string, rows: LegacyKeys[], details: string[] = []): PreflightCheck {
    return { id, message, rows, details };
}

/**
 * The running program takes allowlist membership from the single index row, not from the
 * per-person rows, so the two must agree. An index row with no `personIds` attribute and no person
 * rows is the state after the last member was removed, and passes, as does a table with neither.
 */
function allowlistIndexMismatch({ rows, allowlistIndex }: ClassificationResult): PreflightCheck {
    const indexIds = new Set(allowlistIndex?.personIds);
    const personRows = rows.allowlistPerson;
    const rowIds = new Set<string>(personRows.map(row => row.value.personId));
    const indexOnly = [...indexIds].filter(id => !rowIds.has(id)).toSorted(compareText);
    const rowsOnly = personRows.filter(row => !indexIds.has(row.value.personId));
    const keys = [
        ...allowlistIndex !== undefined && indexOnly.length > 0 ? [allowlistIndex.keys] : [],
        ...rowsOnly.map(row => row.keys),
    ];
    const details = [
        ...allowlistIndex === undefined && rowsOnly.length > 0 ? ['no allowlist index row'] : [],
        ...indexOnly.length > 0 ? [`in index only: ${indexOnly.join(', ')}`] : [],
        ...rowsOnly.length > 0 ? [`in person rows only: ${rowsOnly.map(row => row.value.personId).toSorted(compareText).join(', ')}`] : [],
    ];
    return check('allowlist-index-mismatch', 'Allowlist index row and person rows list different people', keys, details);
}

/**
 * `live` holds the rows that survive the expiry cutoff; `classification` holds every decoded row.
 * The running program ignores the TTL when it dequeues the outbox and when it lists approved
 * actions, so an expired row still in the table is still work in flight: those two checks read all
 * decoded rows.
 */
export function preflight(live: LiveRows, classification: ClassificationResult): PreflightCheck[] {
    const personIds = new Set(live.contact.map(row => row.value.personId));
    const assignedChannels = live.discordChannel.filter(row => row.value.wellKnown !== undefined);
    const byRole = Map.groupBy(assignedChannels, row => row.value.wellKnown);
    const duplicateChannels = [...byRole.values()].flatMap(group => (group.length > 1 ? group.map(row => row.keys) : []));
    const { approvedAction, outbox } = classification.rows;
    return [
        check('approval-in-flight', 'Approved or sending actions must be settled', approvedAction.filter(row => row.value.state === 'approved' || row.value.state === 'sending').map(row => row.keys)),
        check('allowlist-contact-missing', 'Allowlist person has no live contact', live.allowlistPerson.filter(row => !personIds.has(row.value.personId)).map(row => row.keys)),
        check('duplicate-channel-role', 'Several channels share a well-known role', duplicateChannels),
        check('unknown-session-role', 'Unknown session-resume role', live.sessionResume.filter(row => !Object.hasOwn(KNOWN_SESSION_ROLES, row.value.role)).map(row => row.keys)),
        check('outbox-not-empty', 'Outbox must be empty', outbox.map(row => row.keys)),
        allowlistIndexMismatch(classification),
    ];
}
