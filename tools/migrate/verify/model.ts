export interface Keys {
    PK: string
    SK: string
}

export interface Source extends Keys {
    fields: Record<string, unknown>
}

export interface ExpectedRow {
    table:  string
    values: Record<string, unknown>
}

export interface Expectation {
    rows:            ExpectedRow[]
    expiresAt?:      number
    tagsChanged?:    boolean
    accessChange?:   string
    previewChanged?: boolean
    /** The source's `GSI1PK`/`GSI1SK` strings are not the current-format values for its path and update time. */
    staleIndexKeys?: boolean
}

export class InvalidSource extends TypeError {
    constructor() {
        super('Unrepresentable DynamoDB export item');
    }
}
