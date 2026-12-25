import type { FINDING_KINDS } from './kinds';

/** A kind in {@link FINDING_KINDS}, which holds its label and whether it is a guess. */
export type FindingKind = keyof typeof FINDING_KINDS;

export type FindingField = 'body' | 'subject' | 'from' | 'attachment';

export interface Finding {
    kind:             FindingKind
    /** One or two plain-English sentences: why this matters to someone deciding whether to let Izzy read the email. */
    why:              string
    field:            FindingField
    /** UTF-16 [start, end) in the uncut body; only when field is 'body'. */
    range?:           { start: number, end: number }
    /** The matched text (or attachment name), raw; the renderer escapes it and draws invisible characters visibly. */
    evidence:         string
    /** Body findings only: where the range sits relative to Izzy's default cut. Absent when the body was not cut. */
    cut?:             'above' | 'below' | 'straddles'
    /** Body findings only: true when the range starts at or after the end of the Discord card excerpt. */
    pastCardExcerpt?: boolean
    /** Attachment findings only: the index of the attachment in `InboundAnalysisInput.attachments`, which tells apart attachments that share a name. */
    attachmentIndex?: number
}

export interface InboundAnalysisInput {
    subject:     string
    fromName?:   string
    /** The uncut text Izzy can read (fullBodyText when the body was cut, else bodyText). */
    body:        string
    /** UTF-16 index in `body` where Izzy's default view ends; undefined when not cut. */
    cutIndex?:   number
    /** UTF-16 index in `body` where the Discord card excerpt ends (from cardExcerpt). */
    excerptEnd:  number
    attachments: { filename: string, contentType: string }[]
}

export interface InboundAnalysis {
    /** Ordered: body findings by range.start, then subject, from, attachment. */
    findings: Finding[]
}
