import { formatAddressForDisplay, type EmailMetadata } from './types';

/** The parts of a message the `getEmailContent` text is built from. */
export type EmailContentParts = Pick<EmailMetadata, 'from' | 'to' | 'cc' | 'subject' | 'date' | 'bodyText'>;

/** What the caller adds after the body: it saves files, so it alone has their paths. */
export interface EmailContentExtras {
    /** The line naming the file with the whole body, when the body was cut. */
    fullBodyLine?:    string
    /** One line per saved attachment; none means no Attachments heading. */
    attachmentLines?: readonly string[]
}

/**
 * The lines of the text `getEmailContent` returns for a message, as Izzy reads them: From, To, Cc
 * (only when there is one), Subject and Date (ISO), a blank line, the body (cut as `messageBody`
 * cuts it), the full-body line when there is one, and, when there are attachment lines, an
 * `Attachments:` heading (led by a line break) and those lines. The caller joins them with `\n`.
 * The inbound preview page uses this too, so its header lines match the tool's.
 */
export function formatEmailContentLines(email: EmailContentParts, extras: EmailContentExtras = {}): string[] {
    const { fullBodyLine, attachmentLines = [] } = extras;
    return [
        `From: ${formatAddressForDisplay(email.from)}`,
        `To: ${email.to.map(addr => formatAddressForDisplay(addr)).join(', ')}`,
        email.cc.length > 0 ? `Cc: ${email.cc.map(addr => formatAddressForDisplay(addr)).join(', ')}` : undefined,
        `Subject: ${email.subject}`,
        `Date: ${email.date.toISOString()}`,
        '',
        email.bodyText,
        fullBodyLine,
        ...(attachmentLines.length > 0 ? ['\nAttachments:', ...attachmentLines] : []),
    ].filter(line => line !== undefined);
}
