import { DryRunError } from './runtime';
import type { RecoveryResult, SessionRole } from '@/agent/session';
import type { ApprovedOutboundAction } from '@/services';
import { EXPIRING_TABLES, type ExpiryPassResult } from '@/storage/sqlite';

type Log = (line: string) => void;

export function reportFirstPass({ deleted, failed }: ExpiryPassResult, log: Log): void {
    log('Expiry (on this snapshot, as of this run):');
    const incomplete = new Set(failed);
    for(const table of EXPIRING_TABLES) {
        const count = deleted[table];
        if(count === undefined) {
            incomplete.add(table);
        } else {
            log(`Expiry deleted ${table}: ${count}`);
        }
    }
    if(incomplete.size > 0) {
        throw new DryRunError(`expiry first pass failed for: ${[...incomplete].join(', ')}`);
    }
}

type Action = Pick<ApprovedOutboundAction, 'id' | 'state' | 'type' | 'failureKind' | 'escalated'>;

interface ActionReader {
    listAll:               () => Promise<{ actions: readonly Action[], unreadable: number }>
    listOpen:              () => Promise<readonly Action[]>
    listOutcomeReportWork: (escalateBefore: string) => Promise<readonly Action[]>
}

export async function previewOutbound(backend: ActionReader, escalateBefore: string, log: Log): Promise<string[]> {
    const [{ actions, unreadable }, open, reportWork] = await Promise.all([
        backend.listAll(), backend.listOpen(), backend.listOutcomeReportWork(escalateBefore),
    ]);
    log(`Approved outbound actions: ${actions.length} readable, ${unreadable} unreadable`);
    if(unreadable > 0) {
        throw new DryRunError(`${unreadable} unreadable approved outbound action(s)`);
    }
    const unverified = open.filter(action => action.state === 'unverified');
    const transient = Map.groupBy(actions.filter(action => action.state === 'failed' && action.failureKind === 'transient'), action => action.type);
    const byService: (readonly [string, readonly Action[]])[] = transient.size === 0
        ? [['transient failures', []]]
        : [...transient].map(([type, rows]) => [`transient failures (${type})`, rows]);
    const groups: (readonly [string, readonly Action[]])[] = [
        ['unverified', unverified],
        ['escalated unverified', unverified.filter(action => action.escalated === true)],
        ...byService,
        ['outcome report / escalation', reportWork],
    ];
    const review: string[] = [];
    log('Outbound CANDIDATES (groups can overlap):');
    for(const [group, rows] of groups) {
        const count = `${group}: ${rows.length}`;
        if(rows.length === 0) {
            log(`  ${count}`);
        } else {
            log(`  ${count} [${rows.map(({ id }) => id).join(', ')}]`);
            review.push(count);
        }
    }
    return review;
}

type RecoveryCounts = Readonly<Record<keyof Omit<RecoveryResult, 'lastSessionId'>, ArrayLike<unknown>>>;

export function reportRecovery(role: SessionRole, resume: boolean, recovery: RecoveryCounts, log: Log): void {
    const decision = resume ? 'resume id present: would attempt resume if this role is enabled' : 'no resume id: would open fresh';
    log(`Session ${role}: ${decision}`);
    log(`Journal ${role}: ${recovery.lostTasks.length} lost tasks, ${recovery.undelivered.length} undelivered envelopes, ${recovery.deliveredEnvelopeIds.length} delivered ids`);
}
