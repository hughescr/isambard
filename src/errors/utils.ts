/**
 * Utility Error Classes
 *
 * Error classes for utility operations.
 */

import { IsambardError } from './base';
import { ErrorCode } from './codes';
import { withReaderText } from './reader-text';

/**
 * Why a path was refused. The last six come from `utils/contained-fs.ts` (#157): a hard-linked
 * file, a symlinked or non-directory ancestor, a directory moved during a write, a file that grew or
 * shrank during a read, a file over the caller's byte cap, and a platform without the libc bindings
 * it needs.
 */
export type PathSecurityReason = 'outside_cwd' | 'is_symlink' | 'not_found' | 'not_file' | 'hardlinked' | 'not_directory' | 'changed_during_write' | 'changed_during_read' | 'too_large' | 'unsupported_platform';

/**
 * Error thrown when a file path fails security validation.
 */
export class PathSecurityError extends IsambardError {
    declare public readonly context: { path: string, reason: PathSecurityReason };

    constructor(message: string, path: string, reason: PathSecurityReason) {
        super(message, ErrorCode.PATH_SECURITY_ERROR, { path, reason });
        this.name = 'PathSecurityError';
    }
}

/**
 * Error thrown when a media processing operation fails.
 * Covers HEIC/image conversion, ffprobe metadata extraction,
 * ffmpeg spectrogram generation, video download, and subtitle extraction.
 */
export class MediaProcessingError extends IsambardError {
    declare public readonly context: { operation: string };
    readonly #detail:                string | undefined;

    /**
     * @param message - Isambard's own words, which the log shows
     * @param operation - The program or step that failed
     * @param detail - What the program printed or the library said. The text for the reader has it after the message; the log does not get it.
     * @param cause - The caught error, if any
     */
    constructor(message: string, operation: string, detail?: string, cause?: unknown) {
        super(message, ErrorCode.MEDIA_PROCESSING_ERROR, { operation });
        this.name = 'MediaProcessingError';
        this.#detail = detail;
        if(detail !== undefined) {
            withReaderText(this, `${message}: ${detail}`);
        }
        if(cause !== undefined) {
            this.cause = cause;
        }
    }

    /** What the program printed or the library said. Never log it. */
    get detail(): string | undefined {
        return this.#detail;
    }
}
