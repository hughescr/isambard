import { defaultCutIndex } from './body-text';
import { analyzeInbound, cardExcerpt, type Finding } from './inbound-findings';
import type { WildDuckEmailMetadata } from './wildduck-client';

/** What the inbound preview page and the Discord card show about one inbound email. */
export interface InboundReview {
    /** The whole text Izzy can read: the uncut body when it was cut, else the body. */
    body:       string
    /** UTF-16 index in `body` where Izzy's default view ends; undefined when the body was not cut. */
    cutIndex:   number | undefined
    /**
     * UTF-16 index in `body` where the Discord card excerpt ends. Never past the cut, and past the
     * end of `body` when the card showed all of it, trailing whitespace the preview drops included.
     */
    excerptEnd: number
    findings:   Finding[]
}

/**
 * The review of an email as `getEmailContent` gives it to Izzy: `email` is what
 * `wildDuckClient.getFullMessage` returns, so the text, the cut and the attachments are the ones
 * Izzy gets. The card excerpt is taken from the cut `bodyText`, as the card builds it, but ends no
 * later than the cut: the generated "[body truncated: …]" line after the cut is not in the body.
 *
 * The tool joins its lines with newlines and trims the whole answer. The body is the last thing in
 * it only when it was not cut (no full-body line follows) and the message has no attachments (an
 * attachment always adds the heading and at least one line, even when saving it failed); then
 * whatever `trim` removes from its end never reaches Izzy, so it is not shown here either.
 */
export function analyzeInboundEmail(email: WildDuckEmailMetadata): InboundReview {
    const body = email.fullBodyText ?? (email.attachmentMeta.length === 0 ? email.bodyText.trimEnd() : email.bodyText);
    const cutIndex = defaultCutIndex(email);
    const cardEnd = cardExcerpt(email.bodyText).end;
    const excerptEnd = cutIndex === undefined ? cardEnd : Math.min(cardEnd, cutIndex);
    const { findings } = analyzeInbound({
        subject:     email.subject,
        fromName:    email.from.name,
        body,
        cutIndex,
        excerptEnd,
        attachments: email.attachmentMeta.map(({ filename, contentType }) => ({ filename, contentType })),
    });
    return { body, cutIndex, excerptEnd, findings };
}
