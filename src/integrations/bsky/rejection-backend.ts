import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { logger } from '@hughescr/logger';
import { z } from 'zod';
import { StoredBskyRejectionItemSchema, fromStoredReply, toStoredReply, type BskyRejectionItem } from './rejection-types';
import { DynamoTableAccess, createPrefixedKey } from '@/storage';

const REJECTION_PK        = 'BSKY#REJECTED';
const REJECTION_SK_PREFIX = 'REJECTION';
const pkSkOnlyRowSchema   = z.object({ PK: z.string(), SK: z.string() });

const TTL_DAYS = 30;
const MAX_RETRIES = 3;
const BATCH_SIZE = 25;

function rejectionSK(uuid: string): string {
    return createPrefixedKey(REJECTION_SK_PREFIX, uuid);
}

/**
 * DynamoDB backend for storing rejected Bluesky posts/DMs.
 * Allows the agent to see rejection reasons and retry with revised content.
 */
export class BskyRejectionBackend extends DynamoTableAccess {
    /**
     * Store a rejected Bluesky post or DM.
     */
    async recordRejection(item: BskyRejectionItem): Promise<void> {
        const stored = item.type === 'reply' ? toStoredReply(item) : item;
        await this.putItem({
            PK:  REJECTION_PK,
            SK:  rejectionSK(item.uuid),
            ...stored,
            TTL: BskyRejectionBackend.expiresAt(Date.now(), { days: TTL_DAYS }),
        });
    }

    /**
     * List all rejections, newest first.
     *
     * A row that fails to parse (malformed shape) or fails to unflatten into a domain
     * strong ref (e.g. a legacy row persisted with an empty parentUri/parentCid before
     * strong refs were validated) is logged and skipped rather than aborting the whole
     * listing — one bad row must not hide every other pending rejection from context.
     */
    async listRejections(): Promise<BskyRejectionItem[]> {
        const items = await this.query({
            KeyConditionExpression:    '#pk = :pk',
            ExpressionAttributeNames:  { '#pk': 'PK' },
            ExpressionAttributeValues: {
                ':pk': REJECTION_PK,
            },
        });

        const results: BskyRejectionItem[] = [];
        for(const item of items) {
            const parsedRow = StoredBskyRejectionItemSchema.safeParse(item);
            if(!parsedRow.success) {
                logger.warn({ error: parsedRow.error, msg: 'Skipping malformed Bluesky rejection row' });
                continue;
            }
            if(parsedRow.data.type === 'dm') {
                results.push(parsedRow.data);
                continue;
            }
            try {
                results.push(fromStoredReply(parsedRow.data));
            } catch (err) {
                logger.warn({ err, uuid: parsedRow.data.uuid, msg: 'Skipping Bluesky rejection row with an invalid strong ref' });
            }
        }

        // Sort newest first by rejectedAt timestamp (SK is now UUID, not time-ordered)
        return results.toSorted((a, b) => b.rejectedAt.localeCompare(a.rejectedAt));
    }

    /**
     * Delete a rejection by its UUID.
     */
    async deleteRejection(uuid: string): Promise<void> {
        await this.deleteItem({
            PK: REJECTION_PK,
            SK: rejectionSK(uuid),
        });
    }

    /**
     * Delete all stored rejections.
     * Returns the total number of items deleted.
     */
    async clearAll(): Promise<number> {
        const rawItems = await this.query({
            KeyConditionExpression:    '#pk = :pk',
            ExpressionAttributeNames:  { '#pk': 'PK' },
            ExpressionAttributeValues: {
                ':pk': REJECTION_PK,
            },
            ProjectionExpression: 'PK, SK',
        });
        const items = rawItems.map(item => pkSkOnlyRowSchema.parse(item));
        const batches = Array.from(
            { length: Math.ceil(items.length / BATCH_SIZE) },
            (_, index) => items.slice(
                // Stryker disable next-line llm: index is an integer Array.from index and BATCH_SIZE an integer constant, so Math.floor on their product is the identity
                index * BATCH_SIZE,
                (index + 1) * BATCH_SIZE
            )
        );

        let failedCount = 0;

        for(const batch of batches) {
            let unprocessed = batch;
            for(let attempt = 0; attempt < MAX_RETRIES; attempt++) {
                // eslint-disable-next-line no-await-in-loop -- sequential: each attempt depends on prior unprocessed items
                const result = await this.docClient.send(new BatchWriteCommand({
                    RequestItems: {
                        [this.tableName]: unprocessed.map(({ PK, SK }) => ({
                            DeleteRequest: { Key: { PK, SK } },
                        })),
                    },
                }));

                const leftover = result.UnprocessedItems?.[this.tableName];
                // Stryker disable next-line llm: array .length is never negative, so === 0 and <= 0 are equivalent
                if(!leftover || leftover.length === 0) {
                    unprocessed = [];
                    break;
                }
                unprocessed = leftover.flatMap(req => (req.DeleteRequest ? [req.DeleteRequest.Key as { PK: string, SK: string }] : []));
                if(attempt + 1 < MAX_RETRIES) {
                    const delay = 100 * (attempt + 1);
                    // eslint-disable-next-line no-await-in-loop -- sequential: backoff delay between retry attempts
                    await new Promise((resolve) => {
                        setTimeout(resolve, delay);
                    });
                }
            }

            if(unprocessed.length > 0) {
                failedCount += unprocessed.length;
                logger.warn({ count: unprocessed.length, msg: 'Some rejections could not be deleted after retries' });
            }
        }

        return items.length - failedCount;
    }
}
