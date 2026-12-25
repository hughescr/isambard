import { describe, it, expect } from 'bun:test';
import { MediaProcessingError, readerText } from '@/errors';
import {
    extractEmbeddedSubtitles,
    transcribeWithWhisperKit,
    getSubtitlesOrTranscription
} from '@/utils/media/video/subtitle-extractor';
import type { VideoMetadata, SpawnRunner } from '@/utils/media/video/types';

function makeTextRunner(stdout: string, exitCode = 0): SpawnRunner {
    return async (): Promise<{ stdout: string, stderr: string, exitCode: number }> => ({ stdout, stderr: '', exitCode });
}

function makeFailRunner(stderr: string, exitCode = 1): SpawnRunner {
    return async (): Promise<{ stdout: string, stderr: string, exitCode: number }> => ({ stdout: '', stderr, exitCode });
}

const SAMPLE_SRT = '1\n00:00:01,000 --> 00:00:03,000\nHello world\n';
const SAMPLE_WHISPERKIT_OUTPUT = '[00:00:01.000 --> 00:00:03.500]  SPEAKER_00: Hello world\n';

const MINIMAL_METADATA: VideoMetadata = {
    duration: 60, width: 1920, height: 1080, videoCodec: 'h264', frameRate: 30, subtitleTracks: [],
};

const METADATA_WITH_SUBTITLES: VideoMetadata = {
    ...MINIMAL_METADATA,
    subtitleTracks: [{ streamIndex: 2, subtitleOrdinal: 0, language: 'eng', title: 'English' }],
};

describe('extractEmbeddedSubtitles', () => {
    it('maps ffmpeg using the subtitle ordinal, not the container stream index', async () => {
        const calls: string[][] = [];
        const run: SpawnRunner = async (args) => {
            calls.push(args);
            return { stdout: SAMPLE_SRT, stderr: '', exitCode: 0 };
        };

        await extractEmbeddedSubtitles('/test/video.mp4', 0, run);
        expect(calls).toEqual([['ffmpeg', '-i', '/test/video.mp4', '-map', '0:s:0', '-f', 'srt', 'pipe:1']]);
    });

    it('returns SRT text from ffmpeg stdout', async () => {
        await expect(extractEmbeddedSubtitles('/test/video.mp4', 0, makeTextRunner(SAMPLE_SRT))).resolves.toBe(SAMPLE_SRT);
    });

    it('throws MediaProcessingError when ffmpeg exits with non-zero code', async () => {
        await expect(extractEmbeddedSubtitles('/test/video.mp4', 0, makeFailRunner('no subtitle track'))).rejects.toBeInstanceOf(MediaProcessingError);
    });

    it('includes ffmpeg stderr in a non-zero-exit error and labels its operation', async () => {
        try {
            await extractEmbeddedSubtitles('/test/video.mp4', 0, makeFailRunner('no subtitle track', 9));
            expect.unreachable('extractEmbeddedSubtitles should throw');
        } catch (error) {
            expect(error).toBeInstanceOf(MediaProcessingError);
            const mediaError = error as MediaProcessingError;
            expect(mediaError.message).toBe('Subtitle extraction failed with exit code 9');
            expect(readerText(mediaError)).toBe('Subtitle extraction failed with exit code 9: no subtitle track');
            expect(mediaError.context.operation).toBe('ffmpeg-subtitle');
        }
    });

    it('uses the ffmpeg exit-code fallback when stderr is empty', async () => {
        try {
            await extractEmbeddedSubtitles('/test/video.mp4', 0, makeFailRunner('', 9));
            expect.unreachable('extractEmbeddedSubtitles should throw');
        } catch (error) {
            expect(error).toBeInstanceOf(MediaProcessingError);
            expect(readerText(error)).toBe('Subtitle extraction failed with exit code 9: ffmpeg exited with code 9');
        }
    });
});

describe('transcribeWithWhisperKit', () => {
    it('passes audio and report paths as exact WhisperKit arguments', async () => {
        const calls: string[][] = [];
        const run: SpawnRunner = async (args) => {
            calls.push(args);
            return { stdout: '', stderr: '', exitCode: 0 };
        };

        await transcribeWithWhisperKit('/test/video.mp4', '/tmp/report', run);
        expect(calls).toEqual([['whisperkit-cli', 'transcribe', '--audio-path', '/test/video.mp4', '--diarization', '--report', '--report-path', '/tmp/report']]);
    });

    it('returns a transcribed outcome with parsed segments', async () => {
        const result = await transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeTextRunner(SAMPLE_WHISPERKIT_OUTPUT));
        expect(result).toEqual({
            kind:     'transcribed',
            segments: [{ startTime: 1, endTime: 3.5, speaker: 'SPEAKER_00', text: 'Hello world' }],
        });
    });

    it('returns an empty outcome when no timestamped segments are parsed', async () => {
        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeTextRunner('Processing audio...'))).resolves.toEqual({ kind: 'empty' });
    });

    it('returns an unavailable outcome with the command diagnostic', async () => {
        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeFailRunner('model unavailable', 7))).resolves.toEqual({
            kind: 'unavailable', reason: 'model unavailable',
        });
    });

    it('reports the exit code when WhisperKit fails with empty stderr', async () => {
        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeFailRunner('', 7))).resolves.toEqual({
            kind: 'unavailable', reason: 'whisperkit-cli exited with code 7',
        });
    });
});

describe('getSubtitlesOrTranscription', () => {
    it('returns subtitles as the selected source and passes its ordinal to ffmpeg', async () => {
        const calls: string[][] = [];
        const run: SpawnRunner = async (args) => {
            calls.push(args);
            return { stdout: SAMPLE_SRT, stderr: '', exitCode: 0 };
        };

        await expect(getSubtitlesOrTranscription('/test/video.mp4', METADATA_WITH_SUBTITLES, '/tmp/out', run)).resolves.toEqual({
            kind: 'subtitles', subtitleOrdinal: 0, outcome: { kind: 'extracted', text: SAMPLE_SRT },
        });
        expect(calls).toEqual([['ffmpeg', '-i', '/test/video.mp4', '-map', '0:s:0', '-f', 'srt', 'pipe:1']]);
    });

    it('keeps an empty-stderr subtitle failure as a diagnostic value', async () => {
        await expect(getSubtitlesOrTranscription('/test/video.mp4', METADATA_WITH_SUBTITLES, '/tmp/out', makeFailRunner('', 7))).resolves.toEqual({
            kind:            'subtitles',
            subtitleOrdinal: 0,
            outcome:         { kind: 'unavailable', reason: 'ffmpeg exited with code 7' },
        });
    });

    it('treats a negative ffmpeg exit code as a subtitle failure', async () => {
        await expect(getSubtitlesOrTranscription('/test/video.mp4', METADATA_WITH_SUBTITLES, '/tmp/out', makeFailRunner('killed by signal', -9))).resolves.toEqual({
            kind:            'subtitles',
            subtitleOrdinal: 0,
            outcome:         { kind: 'unavailable', reason: 'killed by signal' },
        });
    });

    it.each(['\n', ' ', ' \t\r\n '])('uses the exit-code fallback detail when ffmpeg stderr is whitespace-only (%j)', async (stderr) => {
        await expect(extractEmbeddedSubtitles('/test/video.mp4', 0, makeFailRunner(stderr, 3))).rejects.toMatchObject({
            message: 'Subtitle extraction failed with exit code 3',
            context: { operation: 'ffmpeg-subtitle' },
            detail:  'ffmpeg exited with code 3',
        });
    });

    it('keeps non-blank ffmpeg stderr verbatim, whitespace included', async () => {
        await expect(extractEmbeddedSubtitles('/test/video.mp4', 0, makeFailRunner(' bad stream\n', 3))).rejects.toMatchObject({
            message: 'Subtitle extraction failed with exit code 3',
            context: { operation: 'ffmpeg-subtitle' },
            detail:  ' bad stream\n',
        });
    });

    it('transcribes the video path into the output directory, not the other way round', async () => {
        const calls: string[][] = [];
        const run: SpawnRunner = async (args) => {
            calls.push(args);
            return { stdout: SAMPLE_WHISPERKIT_OUTPUT, stderr: '', exitCode: 0 };
        };

        await getSubtitlesOrTranscription('/test/video.mp4', MINIMAL_METADATA, '/tmp/out', run);

        expect(calls).toEqual([[
            'whisperkit-cli', 'transcribe', '--audio-path', '/test/video.mp4', '--diarization', '--report', '--report-path', '/tmp/out',
        ]]);
    });

    it('only converts MediaProcessingError subtitle failures to an unavailable outcome', async () => {
        const unexpected = new Error('runner invariant failed');
        const run: SpawnRunner = async () => {
            throw unexpected;
        };
        await expect(getSubtitlesOrTranscription('/test/video.mp4', METADATA_WITH_SUBTITLES, '/tmp/out', run)).rejects.toBe(unexpected);
    });

    it('passes on the detail of a runner-thrown MediaProcessingError as it stands, even when it has none', async () => {
        const run: SpawnRunner = async () => {
            throw new MediaProcessingError('failed', 'ffmpeg-subtitle');
        };

        const source = await getSubtitlesOrTranscription('/test/video.mp4', METADATA_WITH_SUBTITLES, '/tmp/out', run);

        expect(source as unknown).toEqual({ kind: 'subtitles', subtitleOrdinal: 0, outcome: { kind: 'unavailable', reason: undefined } });
    });

    it('returns transcription as the selected source when no subtitles exist', async () => {
        await expect(getSubtitlesOrTranscription('/test/video.mp4', MINIMAL_METADATA, '/tmp/out', makeTextRunner(SAMPLE_WHISPERKIT_OUTPUT))).resolves.toEqual({
            kind:    'transcription',
            outcome: {
                kind:     'transcribed',
                segments: [{ startTime: 1, endTime: 3.5, speaker: 'SPEAKER_00', text: 'Hello world' }],
            },
        });
    });
});

describe('WhisperKit timestamp and segment edge cases', () => {
    it('parses multi-hour comma timestamps using the full time arithmetic', async () => {
        const output = '[01:23:45,125 --> 01:23:46,875]  SPEAKER_00: Comma fraction\n';

        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeTextRunner(output))).resolves.toEqual({
            kind:     'transcribed',
            segments: [{ startTime: 5025.125, endTime: 5026.875, speaker: 'SPEAKER_00', text: 'Comma fraction' }],
        });
    });

    it('accepts compact timestamp delimiters and preserves segment source order', async () => {
        const output = [
            '[00:00:10.000-->00:00:12.000]Jane Doe: First',
            '[00:00:13.000 --> 00:00:14.000]Second',
        ].join('\n');

        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeTextRunner(output))).resolves.toEqual({
            kind:     'transcribed',
            segments: [
                { startTime: 10, endTime: 12, speaker: 'Jane Doe', text: 'First' },
                { startTime: 13, endTime: 14, text: 'Second' },
            ],
        });
    });

    it('trims trailing text whitespace without accepting invalid speaker prefixes', async () => {
        const output = '[00:00:10.000 --> 00:00:12.000]  UPPER!: body   \n';

        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeTextRunner(output))).resolves.toEqual({
            kind:     'transcribed',
            segments: [{ startTime: 10, endTime: 12, text: 'UPPER!: body' }],
        });
    });

    it('does not infer a speaker when a valid-looking label follows punctuation', async () => {
        const output = '[00:00:10.000 --> 00:00:12.000]Dr. Who: hello\n';

        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeTextRunner(output))).resolves.toEqual({
            kind:     'transcribed',
            segments: [{ startTime: 10, endTime: 12, text: 'Dr. Who: hello' }],
        });
    });

    it('reports negative WhisperKit exit codes instead of attempting to parse output', async () => {
        await expect(transcribeWithWhisperKit('/test/video.mp4', '/tmp/out', makeFailRunner('', -1))).resolves.toEqual({
            kind: 'unavailable', reason: 'whisperkit-cli exited with code -1',
        });
    });
});
