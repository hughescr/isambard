/**
 * Format bytes as human-readable string (e.g. "1.5MB", "245KB")
 */
export function formatBytes(bytes: number): string {
    // Stryker disable next-line llm: bytes is a number, so == and === agree, and negative sizes are outside the formatter's domain (the only call site passes a Discord attachment size)
    if(bytes === 0) {
        return '0B';
    }
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${Math.round(bytes / k ** i)}${sizes[i]}`;
}

/** The text of a message, followed by the notes about its attachments, one on each line. */
export function withAttachmentNotes(content: string, notes: string[]): string {
    return notes.length === 0 ? content : `${content}\n\n${notes.join('\n')}`;
}
