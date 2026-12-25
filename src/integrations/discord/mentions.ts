/** Whether the raw text of a Discord message mentions a user; `<@!id>` is the older form of a mention. */
export function mentionsUser(content: string, userId: string): boolean {
    return content.includes(`<@${userId}>`) || content.includes(`<@!${userId}>`);
}
