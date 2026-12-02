import { z } from 'zod';
import { InvalidSource, type Expectation, type Source } from './model';
import { createSessionId } from '@/storage';

const resumeBody = z.strictObject({ sessionId: z.string(), updatedAt: z.iso.datetime() });

export function sessionResume({ PK, SK, fields }: Source): Expectation {
    if(PK !== SK) {
        throw new InvalidSource();
    }
    const role = z.enum(['conversation', 'perch']).parse(PK.slice('TASK_SESSION#'.length));
    const { PK: _pk, SK: _sk, ...body } = fields;
    const { sessionId, updatedAt } = resumeBody.parse(body);
    return { rows: [{ table: 'session_resume', values: { role, session_id: createSessionId(sessionId), updated_at: updatedAt } }] };
}
