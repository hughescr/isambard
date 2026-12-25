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
 * The review of an email as `getEmailContent` gives it to Izzy: `email` must be what
 * `wildDuckClient.getFullMessage` returns. The card excerpt ends no later than the cut, because the
 * generated "[body truncated: …]" line after it is not in the body.
 *
 * The tool trims its whole answer, and the body is the last thing in it when it was not cut and the
 * message has no attachments. Then what `trim` removes never reaches Izzy, so it is not shown here
 * either.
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
