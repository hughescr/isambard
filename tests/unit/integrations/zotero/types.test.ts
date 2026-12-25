import { describe, expect, test } from 'bun:test';
import { zoteroItemSchema } from '@/integrations/zotero/types';

describe('zoteroItemSchema', () => {
    test.each([
        ['accepts a numeric', 7, true],
        ['rejects a non-numeric', 'not-a-number', false],
    ])('%s id for the user who created the item', (_label, id, accepted) => {
        const result = zoteroItemSchema.safeParse({
            key:     'ABCD2345',
            version: 1,
            meta:    { createdByUser: { id, username: 'someone' } },
            data:    { key: 'ABCD2345', version: 1, itemType: 'note' },
        });

        expect(result.success).toBe(accepted);
    });
});
