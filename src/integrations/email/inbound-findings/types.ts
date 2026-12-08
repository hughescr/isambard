export type FindingKind = 'invisible-character' | 'bidi-control' | 'control-character' | 'tag-character' | 'mixed-script' | 'link-mismatch' | 'injection' | 'attachment' | 'analysis-incomplete' | 'past-card-excerpt' | 'past-default-cut';

export type FindingField = 'body' | 'subject' | 'from' | 'attachment';

export interface Finding {
    kind:             FindingKind
    /** Short lower-case noun phrase used in the one-line summary, e.g. "run of invisible characters", "suspicious link". Same for every finding of one kind. */
    label:            string
    /** One or two plain-English sentences: why this matters to someone deciding whether to let Izzy read the email. */
    why:              string
    /** True for pattern guesses (injection wording, link labels): prompts for judgement, not verdicts. */
    heuristic:        boolean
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
