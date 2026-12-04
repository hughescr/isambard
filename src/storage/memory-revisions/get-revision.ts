import type { Database } from 'bun:sqlite';
import type { MemoryPath } from '../memory-tool/types';
import type { MemoryRevision, RevisionCause } from './types';

interface RevisionRow {
    id:                number
    path:              MemoryPath
    content:           string
    content_type:      string
    metadata:          string
    tags:              string
    created_at:        string
    source_updated_at: string
    superseded_at:     string
    cause:             RevisionCause
}

/**
 * The revision with this id, whole, or undefined when there is none. This file reads only: it imports
 * nothing from the backend, which uses it to restore a revision.
 */
export function getRevision(db: Database, id: number): MemoryRevision | undefined {
    const row = db.query<RevisionRow, { id: number }>(
        `SELECT id, path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause
         FROM memory_revisions WHERE id = $id`
    ).get({ id });
    if(row === null) {
        return undefined;
    }
    return {
        id:              row.id,
        path:            row.path,
        content:         row.content,
        contentType:     row.content_type,
        // ast-grep-ignore: no-unwrapped-json-parse -- the column's CHECK (json_valid, an array) guarantees the text is a JSON array; the capture trigger wrote strings from memory_tags.
        tags:            new Set(JSON.parse(row.tags) as string[]),
        // ast-grep-ignore: no-unwrapped-json-parse -- the column's CHECK (json_valid, an object) guarantees the text is a JSON object.
        metadata:        JSON.parse(row.metadata) as Record<string, unknown>,
        createdAt:       row.created_at,
        sourceUpdatedAt: row.source_updated_at,
        supersededAt:    row.superseded_at,
        cause:           row.cause,
    };
}
