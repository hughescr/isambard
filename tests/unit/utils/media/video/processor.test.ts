/* eslint-disable n/no-sync -- real filesystem fixtures: node:fs/promises is globally mocked in tests/setup.ts (see makeRealTempDir) */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mockFsPromises, resetMockFs } from '../../../../setup';
import { processVideo, processLocalVideo } from '@/utils/media/video/processor';
import type { SpawnRunner, BinarySpawnRunner } from '@/utils/media/video/types';

/**
 * Creates a real, process-unique temp dir. Not `mkdtemp`/`rm` from node:fs/promises: tests/setup.ts mocks
 * that module with an in-memory fake (deterministic `mock<N>` paths, no-op `rm`), so a Date.now() dir
 * was shared by concurrent processes and never really removed (#184).
 * @param prefix - Directory name prefix
 * @returns The absolute path of the new directory
 */
function makeRealTempDir(prefix: string): string {
    return mkdtempSync(path.join(tmpdir(), prefix));
}

const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47]);

const FFPROBE_OUTPUT = JSON.stringify({
    streams: [
        {
            codec_type:     'video',
            codec_name:     'h264',
            width:          1920,
            height:         1080,
            avg_frame_rate: '30/1',
            bit_rate:       '4000000',
            index:          0,
        },
        {
            codec_type:  'audio',
            codec_name:  'aac',
            channels:    2,
            sample_rate: '44100',
            index:       1,
        },
    ],
    format: { duration: '20.0', bit_rate: '4500000' },
});

const FFPROBE_WITH_SUBTITLES = JSON.stringify({
    streams: [
        {
            codec_type:     'video',
            codec_name:     'h264',
            width:          1280,
            height:         720,
            avg_frame_rate: '25/1',
            index:          0,
        },
        {
            codec_type: 'subtitle',
            codec_name: 'subrip',
            index:      1,
            tags:       { language: 'eng' },
        },
    ],
    format: { duration: '30.0' },
});

const SCDET_STDERR = `
[scdet @ 0x7f] lavfi.scd.score=45.0 lavfi.scd.time=5.000
[scdet @ 0x7f] lavfi.scd.score=50.0 lavfi.scd.time=12.000
[scdet @ 0x7f] lavfi.scd.score=38.0 lavfi.scd.time=17.000
`;

const WHISPERKIT_OUTPUT = '[00:00:01.000 --> 00:00:03.000]  SPEAKER_00: Hello world\n';

const SRT_OUTPUT = `1
00:00:01,000 --> 00:00:03,000
Test subtitle
`;

/** A runner that returns appropriate responses based on the command. */
function makeOrchestrationRunner(ffprobeOutput: string, transcription: string): SpawnRunner {
    return async (cmd: string[]): Promise<{ stdout: string, stderr: string, exitCode: number }> => {
        const exe = cmd[0] ?? '';
        if(exe.includes('ffprobe')) {
            return { stdout: ffprobeOutput, stderr: '', exitCode: 0 };
        }
        const cmdSet = new Set<string>(cmd);
        if(exe.includes('ffmpeg') && cmdSet.has('null')) {
            // scdet detection
            return { stdout: '', stderr: SCDET_STDERR, exitCode: 1 };
        }
        if(exe.includes('ffmpeg') && cmdSet.has('srt')) {
            // subtitle extraction
            return { stdout: SRT_OUTPUT, stderr: '', exitCode: 0 };
        }
        if(exe.includes('ffmpeg') && cmdSet.has('copy')) {
            // HLS download
            return { stdout: '', stderr: '', exitCode: 0 };
        }
        if(exe.includes('whisperkit-cli')) {
            return { stdout: transcription, stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
    };
}

function makeBinaryRunner(): BinarySpawnRunner {
    return async (): Promise<{ stdout: Buffer, stderr: string, exitCode: number }> => ({
        stdout:   FAKE_PNG,
        stderr:   '',
        exitCode: 0,
    });
}

describe('processLocalVideo', () => {
    let TEST_DIR = '';

    beforeEach(() => {
        TEST_DIR = makeRealTempDir('isambard-local-processor-test-');
    });

    afterEach(() => {
        resetMockFs();
        rmSync(TEST_DIR, { recursive: true, force: true });
    });

    it('rejects when the output directory cannot be created', async () => {
        const run = makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT);
        mockFsPromises.mkdir.mockImplementationOnce(async () => {
            throw new Error('EACCES: permission denied');
        });

        await expect(processLocalVideo(`${TEST_DIR}/input/video.mp4`, `${TEST_DIR}/mkdir-fail`, {
            run,
            binaryRun: makeBinaryRunner(),
        })).rejects.toThrow('EACCES: permission denied');
    });

    it('rejects when the metadata markdown cannot be written', async () => {
        const run = makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT);
        mockFsPromises.writeFile.mockImplementationOnce(async () => {
            throw new Error('ENOSPC: no space left on device');
        });

        await expect(processLocalVideo(`${TEST_DIR}/input/video.mp4`, `${TEST_DIR}/write-fail`, {
            run,
            binaryRun: makeBinaryRunner(),
        })).rejects.toThrow('ENOSPC: no space left on device');
    });

    it('creates the output directory before processing', async () => {
        const run = makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT);
        const outputDir = `${TEST_DIR}/mkdir-test-output`;
        await processLocalVideo(`${TEST_DIR}/input/video.mp4`, outputDir, {
            run,
            binaryRun: makeBinaryRunner(),
        });

        expect(mockFsPromises.mkdir).toHaveBeenCalledWith(outputDir, { recursive: true });
    });

    it('processes a video file that already exists locally (no download step)', async () => {
        // processLocalVideo takes a file path, not a URL — no fetch should be needed
        const run = makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT);
        const result = await processLocalVideo(`${TEST_DIR}/input/video.mp4`, `${TEST_DIR}/output`, {
            run,
            binaryRun: makeBinaryRunner(),
        });

        expect(result.metadata.videoCodec).toBe('h264');
        expect(result.metadata.width).toBe(1920);
        expect(result.frames.length).toBeGreaterThan(0);
        expect(result.metadataMarkdown).toContain('# Video Metadata');
        expect(result.outputDir).toBe(`${TEST_DIR}/output`);
        expect(mockFsPromises.writeFile).toHaveBeenCalledWith(`${TEST_DIR}/output/video-metadata.md`, result.metadataMarkdown, 'utf8');
        expect(result.text.kind).toBe('transcription');
        expect(result.text).toMatchObject({ kind: 'transcription', outcome: { kind: 'transcribed' } });
    });

    it('includes alt text in metadata markdown when provided', async () => {
        const run = makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT);
        const result = await processLocalVideo(`${TEST_DIR}/input/video.mp4`, `${TEST_DIR}/output-alt`, {
            run,
            binaryRun: makeBinaryRunner(),
            alt:       'A documentary about ocean life',
        });

        expect(result.metadataMarkdown).toContain('## Description');
        expect(result.metadataMarkdown).toContain('A documentary about ocean life');
    });

    it('uses metadata duration for the final scene frame timestamp', async () => {
        const frameCommands: string[][] = [];
        const binaryRun: BinarySpawnRunner = async (cmd) => {
            frameCommands.push(cmd);
            return { stdout: FAKE_PNG, stderr: '', exitCode: 0 };
        };
        await processLocalVideo('/test/video.mp4', `${TEST_DIR}/duration`, {
            run: makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT),
            binaryRun,
        });
        const timestamps = frameCommands.map(command => command[command.indexOf('-ss') + 1]);
        expect(timestamps).toContain(String(20 - (1 / 30)));
    });

    it('uses metadata frame rate for the opening scene frame offset', async () => {
        const frameCommands: string[][] = [];
        const binaryRun: BinarySpawnRunner = async (cmd) => {
            frameCommands.push(cmd);
            return { stdout: FAKE_PNG, stderr: '', exitCode: 0 };
        };
        await processLocalVideo('/test/video.mp4', `${TEST_DIR}/frame-rate`, {
            run: makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT),
            binaryRun,
        });
        const timestamps = frameCommands.map(command => command[command.indexOf('-ss') + 1]);
        expect(timestamps).toContain(String(1 / 30));
    });

    it('extracts subtitles from embedded subtitle tracks', async () => {
        const run = makeOrchestrationRunner(FFPROBE_WITH_SUBTITLES, WHISPERKIT_OUTPUT);
        const result = await processLocalVideo(`${TEST_DIR}/input/video.mp4`, `${TEST_DIR}/output-subs`, {
            run,
            binaryRun: makeBinaryRunner(),
        });

        expect(result.text.kind).toBe('subtitles');

        expect(result.metadataMarkdown).toContain('## Subtitles');
    });
});

describe('processVideo', () => {
    let TEST_DIR = '';

    beforeEach(() => {
        TEST_DIR = makeRealTempDir('isambard-processor-test-');
    });

    afterEach(() => {
        resetMockFs();
        rmSync(TEST_DIR, { recursive: true, force: true });
    });

    it('runs the full pipeline for a direct URL', async () => {
        globalThis.fetch = mock(async (): Promise<Response> => new Response(Buffer.from('fake video'), { status: 200 })) as unknown as typeof fetch;

        const run = makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT);
        const result = await processVideo('https://example.com/video.mp4', `${TEST_DIR}/test1`, {
            run,
            binaryRun: makeBinaryRunner(),
        });

        expect(result.metadata.videoCodec).toBe('h264');
        expect(result.metadata.width).toBe(1920);
        expect(result.frames.length).toBeGreaterThan(0);
        expect(result.metadataMarkdown).toContain('# Video Metadata');
        expect(result.outputDir).toBe(`${TEST_DIR}/test1`);
    });

    it('includes alt text in metadata markdown when provided', async () => {
        globalThis.fetch = mock(async (): Promise<Response> => new Response(Buffer.from('fake video'), { status: 200 })) as unknown as typeof fetch;

        const run = makeOrchestrationRunner(FFPROBE_OUTPUT, WHISPERKIT_OUTPUT);
        const result = await processVideo('https://example.com/video.mp4', `${TEST_DIR}/test-alt`, {
            run,
            binaryRun: makeBinaryRunner(),
            alt:       'A beautiful sunset timelapse',
        });

        expect(result.metadataMarkdown).toContain('## Description');
        expect(result.metadataMarkdown).toContain('A beautiful sunset timelapse');
    });

    it('uses HLS download for .m3u8 URLs', async () => {
        const capturedCmds: string[][] = [];
        const trackingRun: SpawnRunner = async (cmd): Promise<{ stdout: string, stderr: string, exitCode: number }> => {
            capturedCmds.push(cmd);
            const exe = cmd[0] ?? '';
            if(exe.includes('ffprobe')) {
                return { stdout: FFPROBE_OUTPUT, stderr: '', exitCode: 0 };
            }
            const cmdSet2 = new Set<string>(cmd);
            if(exe.includes('ffmpeg') && cmdSet2.has('null')) {
                return { stdout: '', stderr: SCDET_STDERR, exitCode: 1 };
            }
            if(exe.includes('whisperkit-cli')) {
                return { stdout: WHISPERKIT_OUTPUT, stderr: '', exitCode: 0 };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        };

        await processVideo('https://example.com/stream.m3u8', `${TEST_DIR}/test2`, {
            run:       trackingRun,
            binaryRun: makeBinaryRunner(),
        });

        const ffmpegCopyCmd = capturedCmds.find(c => new Set<string>(c).has('copy'));
        expect(ffmpegCopyCmd).toBeDefined();
    });

    it('creates the folder before ffmpeg writes a playlist into it', async () => {
        const run: SpawnRunner = async (cmd) => {
            expect(cmd).toContain('copy');
            expect(mockFsPromises.mkdir.mock.calls).toEqual([['/videos/new', { recursive: true }]]);
            throw new Error('download reached');
        };
        mockFsPromises.mkdir.mockClear();

        await expect(processVideo('https://example.com/stream.m3u8', '/videos/new', { run, binaryRun: makeBinaryRunner() })).rejects.toThrow('download reached');
    });

    it('does not download when the folder cannot be created', async () => {
        const run = mock<SpawnRunner>(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
        mockFsPromises.mkdir.mockRejectedValueOnce(new Error('read-only file system'));

        await expect(processVideo('https://example.com/stream.m3u8', '/videos/new', { run, binaryRun: makeBinaryRunner() })).rejects.toThrow('read-only file system');
        expect(run).not.toHaveBeenCalled();
    });

    it('returns subtitles when video has embedded subtitle tracks', async () => {
        globalThis.fetch = mock(async (): Promise<Response> => new Response(Buffer.from('fake video'), { status: 200 })) as unknown as typeof fetch;

        const run = makeOrchestrationRunner(FFPROBE_WITH_SUBTITLES, WHISPERKIT_OUTPUT);
        const result = await processVideo('https://example.com/video.mp4', `${TEST_DIR}/test3`, {
            run,
            binaryRun: makeBinaryRunner(),
        });

        expect(result.text.kind).toBe('subtitles');

        expect(result.metadataMarkdown).toContain('## Subtitles');
    });
});
