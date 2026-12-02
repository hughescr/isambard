import { isDeepStrictEqual } from 'node:util';
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { compareDatabase } from './compare';
import { identify, projections } from './identify';
import type { LocatedRow } from './journal-order';
import type { Expectation, Keys, Source } from './model';
import { rejectExportedOutbox } from './outbox';
import { readExportLine } from './reader';
import { differ, newReport, type VerifyResult } from './report';
import type { Store } from './tables';

export type { Difference, VerifyResult } from './report';

interface State {
    report:        VerifyResult
    expected:      Map<string, LocatedRow[]>
    seen:          Set<string>
    indexMembers:  Set<string>
    cutoffSeconds: number
}

function readMembership(source: Source): Set<string> {
    const value = source.fields.personIds;
    // Removing the last member removes the attribute, not necessarily the INDEX item itself.
    if(value === undefined) {
        return new Set();
    }
    // Throws unless this is a set of strings; the caller reports any throw as an unreadable item.
    return z.set(z.string()).parse(value);
}

/** Like the other lists, only for memories that are migrated: an expired one is never read back. */
function listNormalisations(report: VerifyResult, keys: Keys, expectation: Expectation): void {
    if(expectation.previewChanged) {
        report.previewChanges.push(keys);
    }
    if(expectation.staleIndexKeys) {
        report.staleIndexKeys.push(keys);
    }
    if(expectation.tagsChanged) {
        report.tagCaseChanges.push(keys);
    }
    if(expectation.accessChange) {
        report.accessNormalisations.push({ keys, reason: expectation.accessChange });
    }
}

function account(state: State, source: Source, store: Store, keys: Keys): void {
    const { report } = state;
    const identity = JSON.stringify([keys.PK, keys.SK]);
    if(state.seen.has(identity)) {
        differ(report, { store, keys, table: 'export', column: 'duplicate', expected: 1, found: 2 });
        return;
    }
    state.seen.add(identity);
    if(store === 'allowlistIndex') {
        state.indexMembers = readMembership(source);
    } else if(store === 'unknown') {
        differ(report, { store, keys, table: 'export', column: 'itemType', expected: 'known', found: identity });
    } else if(store === 'approvedAction' && (source.fields.state === 'approved' || source.fields.state === 'sending')) {
        differ(report, { store, keys, table: 'export', column: 'approval-in-flight', expected: false, found: true });
    } else if(Object.hasOwn(projections, store)) {
        const expectation = projections[store as keyof typeof projections](source);
        if(expectation.expiresAt !== undefined && expectation.expiresAt <= state.cutoffSeconds) {
            report.counts[store].expired++;
            return;
        }
        listNormalisations(report, keys, expectation);
        for(const { table, values } of expectation.rows) {
            const batch = state.expected.get(table);
            if(batch) {
                batch.push({ keys, values });
            } else {
                state.expected.set(table, [{ keys, values }]);
            }
        }
        report.counts[store].expected += expectation.rows.length;
    }
}

function consumeLine(state: State, line: string, ordinal: number): void {
    let store: Store = 'unknown';
    let keys: Keys | null = null;
    try {
        const item = readExportLine(line);
        keys = item.keys;
        store = identify(keys);
        if(store === 'outbox') {
            rejectExportedOutbox(state.report, keys);
        } else {
            account(state, item.decode(), store, keys);
        }
    } catch{
        // Neither zod diagnostics nor thrown SQL/JSON text is safe to put into the public report.
        differ(state.report, { store, table: 'export', keys, column: keys ? 'item' : 'line', line: ordinal, expected: 'readable', found: line });
    }
    state.report.counts[store].exported++;
}

/** Read one line at a time. Keep expected rows/keys, not a second copy of the whole 56k-item export. */
export async function verifyDatabase(db: Database, exportLines: Iterable<string> | AsyncIterable<string>, options: { cutoffMs: number }): Promise<VerifyResult> {
    const report = newReport();
    const state: State = { report, expected: new Map(), seen: new Set(), indexMembers: new Set(), cutoffSeconds: Math.floor(options.cutoffMs / 1000) };
    if(!Number.isFinite(options.cutoffMs)) {
        differ(report, { store: 'database', table: 'cutoff', keys: null, column: 'cutoffMs', expected: 'finite', found: options.cutoffMs });
        return report;
    }
    let ordinal = 0;
    try {
        for await (const line of exportLines) {
            consumeLine(state, line, ++ordinal);
            report.linesRead = ordinal;
        }
    } catch{
        differ(report, { store: 'unknown', table: 'export', keys: null, column: 'stream', line: ordinal + 1, expected: 'complete', found: undefined });
    }
    const people = new Set(state.expected.get('allowlist')?.map(row => row.values.person_id));
    if(!isDeepStrictEqual(people, state.indexMembers)) {
        differ(report, { store: 'allowlistIndex', keys: { PK: 'PERSON#ALLOWLIST', SK: 'INDEX' }, table: 'allowlist', column: 'personIds', expected: [...state.indexMembers], found: [...people] });
    }
    try {
        compareDatabase(db, state.expected, report);
    } catch{
        differ(report, { store: 'database', table: 'database', column: 'read', keys: null, expected: 'readable', found: undefined });
    }
    return report;
}
