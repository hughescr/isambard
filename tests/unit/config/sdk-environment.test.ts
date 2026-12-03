import { expect, test } from 'bun:test';
import { buildSdkEnvironment } from '../../../src/config';

test('session filtering only removes prefixes at the start and never edits the source', () => {
    const source = Object.freeze({ OP_TEST: 'remove', MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep', MY_SST_TEST: 'keep too' });
    expect(buildSdkEnvironment('session', source)).toStrictEqual({ MY_OP_TEST: 'keep', MY_AWS_TEST: 'also keep', MY_SST_TEST: 'keep too' });
});
