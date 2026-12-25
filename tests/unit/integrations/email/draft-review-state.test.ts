import { describe, expect, mock, test } from 'bun:test';
import { EmailFolder } from '@/config';
import { DRAFT_STATE_FLAG, markDraftReviewState, searchDraftsByReviewState } from '@/integrations/email/draft-review-state';

describe('draft review state', () => {
    test('keeps the persisted admin-rejection keyword byte-identical', () => {
        expect(DRAFT_STATE_FLAG).toEqual({ rejected_by_admin: 'SendRejectedByAdmin' });
    });

    test('searches Drafts once with the mapped review-state keyword and returns the page', async () => {
        const searchByKeyword = mock(async () => ({ uids: [41, 42], hasMore: true }));
        const result = await searchDraftsByReviewState({ searchByKeyword }, 'rejected_by_admin');

        expect(result).toEqual({ uids: [41, 42], hasMore: true });
        expect(searchByKeyword).toHaveBeenCalledTimes(1);
        expect(searchByKeyword).toHaveBeenCalledWith(EmailFolder.Drafts, DRAFT_STATE_FLAG.rejected_by_admin);
    });

    test('marks one Drafts UID with the mapped review-state keyword', async () => {
        const updateMessageFlags = mock(async () => { /* intentionally empty */ });
        await markDraftReviewState({ updateMessageFlags }, 42, 'rejected_by_admin');

        expect(updateMessageFlags).toHaveBeenCalledTimes(1);
        expect(updateMessageFlags).toHaveBeenCalledWith(
            EmailFolder.Drafts,
            42,
            { addFlags: [DRAFT_STATE_FLAG.rejected_by_admin] }
        );
    });

    test('waits for the keyword write, so a failed write rejects the mark', async () => {
        const updateMessageFlags = mock(async () => {
            throw new Error('flag write failed');
        });

        await expect(markDraftReviewState({ updateMessageFlags }, 42, 'rejected_by_admin')).rejects.toThrow('flag write failed');
    });
});
