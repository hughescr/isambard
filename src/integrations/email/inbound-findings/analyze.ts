import { findAttachmentFindings, MAX_ATTACHMENT_NAME_UNITS } from './attachments';
import { findCharacterFindings } from './characters';
import { findInjectionFindings } from './injection';
import { findLinkFindings } from './links';
import { positionFindings, withPosition } from './position';
import type { Finding, InboundAnalysis, InboundAnalysisInput } from './types';

/**
 * Everything a reader of this email's text could want flagged, with where each finding sits.
 * Pure and deterministic: no I/O, no model, no network. Findings only inform; nothing here blocks.
 *
 * Order: body findings by `range.start` (ties in the order the checks run: characters, links,
 * injection wording, then the two position findings), then subject, from name, and attachments in
 * their given order. The injection wording check also reads the sender name and each attachment
 * name: both are given to Izzy as text. Each check lists at most 500 findings of one kind per
 * field and says how many more it left out; each is bounded in time and memory however large the
 * email is.
 */
export function analyzeInbound(input: InboundAnalysisInput): InboundAnalysis {
    const { subject, fromName, body, cutIndex, excerptEnd, attachments } = input;

    const bodyFindings = [
        ...findCharacterFindings(body, 'body'),
        ...findLinkFindings(body),
        ...findInjectionFindings(body, 'body')
    ].map(finding => withPosition(finding, cutIndex, excerptEnd));
    const inBody = [...bodyFindings, ...positionFindings({ body, cutIndex, excerptEnd })]
        .toSorted((a, b) => a.range!.start - b.range!.start);

    const inSubject = [...findCharacterFindings(subject, 'subject'), ...findInjectionFindings(subject, 'subject')];
    const inFrom = fromName === undefined ? [] : [...findCharacterFindings(fromName, 'from'), ...findInjectionFindings(fromName, 'from')];
    const inAttachments = attachments.flatMap((attachment, attachmentIndex): Finding[] => [
        ...findCharacterFindings(attachment.filename, 'attachment').map(finding => (finding.kind === 'analysis-incomplete'
            ? finding
            : { ...finding, evidence: attachment.filename.slice(0, MAX_ATTACHMENT_NAME_UNITS) })),
        ...findInjectionFindings(attachment.filename, 'attachment'),
        ...findAttachmentFindings(attachment)
    ].map(finding => ({ ...finding, attachmentIndex })));

    return { findings: [...inBody, ...inSubject, ...inFrom, ...inAttachments] };
}
