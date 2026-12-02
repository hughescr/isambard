import { z } from 'zod';
import type { Expectation, Source } from './model';

const stateBody = z.strictObject({ content: z.string(), updatedAt: z.iso.datetime() });

export function operationalState({ PK, SK, fields }: Source): Expectation {
    const owner = z.enum(['discord', 'bsky']).parse(PK.slice('OPERATIONAL_STATE#'.length));
    const { PK: _pk, SK: _sk, ...body } = fields;
    const { content, updatedAt } = stateBody.parse(body);
    return { rows: [{ table: 'operational_state', values: { owner, name: SK, content, updated_at: updatedAt } }] };
}
