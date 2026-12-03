/** Error for the memory-vec-store module. */
import { ErrorCode } from './codes';
import { StorageError } from './storage';

export class VectorIndexError extends StorageError {
    constructor(
        message: string,
        code: ErrorCode = ErrorCode.VECTOR_INDEX_ERROR,
        context?: Record<string, unknown>
    ) {
        super(message, code, context);
        this.name = 'VectorIndexError';
    }
}
