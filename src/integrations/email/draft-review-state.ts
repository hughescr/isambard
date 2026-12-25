import { EmailFolder } from '@/config';

export type DraftReviewState = 'rejected_by_admin';

/** Custom keyword flags. WildDuck's HTTP API takes them without a backslash; only IMAP system flags have one. */
export const DRAFT_STATE_FLAG = {
    rejected_by_admin: 'SendRejectedByAdmin',
} as const satisfies Record<DraftReviewState, string>;

interface DraftReviewStateReader {
    searchByKeyword: (mailboxPath: string, keyword: string) => Promise<{ uids: number[], hasMore: boolean }>
}

interface DraftReviewStateWriter {
    updateMessageFlags: (mailboxPath: string, uid: number, options: { addFlags?: string[] }) => Promise<void>
}

export async function searchDraftsByReviewState(
    client: DraftReviewStateReader,
    state: DraftReviewState
): ReturnType<DraftReviewStateReader['searchByKeyword']> {
    return client.searchByKeyword(EmailFolder.Drafts, DRAFT_STATE_FLAG[state]);
}

export async function markDraftReviewState(
    client: DraftReviewStateWriter,
    uid: number,
    state: DraftReviewState
): Promise<void> {
    // Stryker disable next-line LlmNullish: DRAFT_STATE_FLAG is a Record<DraftReviewState, string> and state is typed DraftReviewState, so the lookup is always a string and a ?? '' fallback can never be taken.
    await client.updateMessageFlags(EmailFolder.Drafts, uid, { addFlags: [DRAFT_STATE_FLAG[state]] });
}
