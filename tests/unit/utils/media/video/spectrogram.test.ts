import { describe, it, expect } from 'bun:test';
import { MediaProcessingError, readerText } from '@/errors';
import { generateSpectrogram } from '@/utils/media/video/spectrogram';
import type { BinarySpawnRunner } from '@/utils/media/video/types';

const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

function makeSuccessRunner(): BinarySpawnRunner {
    return async (): Promise<{ stdout: Buffer, stderr: string, exitCode: number }> => ({
        stdout:   FAKE_PNG,
        stderr:   '',
        exitCode: 0,
    });
}

function makeFailRunner(): BinarySpawnRunner {
    return async (): Promise<{ stdout: Buffer, stderr: string, exitCode: number }> => ({
        stdout:   Buffer.alloc(0),
        stderr:   'ffmpeg error: no audio stream',
        exitCode: 1,
    });
}

describe('generateSpectrogram', () => {
    it('passes the complete ffmpeg image-pipe command and rejects a failing process with output', async () => {
        const calls: string[][] = [];
        const runner: BinarySpawnRunner = async (cmd) => {
            calls.push(cmd);
            return { stdout: FAKE_PNG, stderr: 'decoder failed', exitCode: 2 };
        };
        await expect(generateSpectrogram('/tmp/input with spaces.mp4', runner)).rejects.toMatchObject({
            message: 'Spectrogram generation failed with exit code 2',
            detail:  'decoder failed',
        });
        expect(calls).toEqual([[
            'ffmpeg', '-i', '/tmp/input with spaces.mp4', '-lavfi', 'showspectrumpic=s=1024x512',
            '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
        ]]);
    });
    it('returns FetchedImage with png mediaType', async () => {
        const result = await generateSpectrogram('/test/video.mp4', makeSuccessRunner());
        expect(result.mediaType).toBe('image/png');
        expect(result.filename).toBe('spectrogram.png');
        expect(result.base64Data).toBe(FAKE_PNG.toString('base64'));
        expect(result.originalSize).toBe(FAKE_PNG.length);
    });

    it('throws MediaProcessingError when ffmpeg fails', async () => {
        let caught: unknown;
        try {
            await generateSpectrogram('/test/video.mp4', makeFailRunner());
        } catch (e) {
            caught = e;
        }
        expect(caught).toBeInstanceOf(MediaProcessingError);
        expect(readerText(caught)).toBe('Spectrogram generation failed with exit code 1: ffmpeg error: no audio stream');
        expect((caught as MediaProcessingError).context.operation).toBe('ffmpeg-spectrogram');
    });

    it('treats a negative exit code as a failure even with output', async () => {
        const killed: BinarySpawnRunner = async () => ({ stdout: FAKE_PNG, stderr: 'killed by signal', exitCode: -1 });

        await expect(generateSpectrogram('/test/video.mp4', killed))
            .rejects.toThrow('Spectrogram generation failed with exit code -1');
    });

    it('accepts a one-byte output: only an empty stdout is a failure', async () => {
        const oneByte: BinarySpawnRunner = async () => ({ stdout: Buffer.from([0x89]), stderr: '', exitCode: 0 });

        const result = await generateSpectrogram('/test/video.mp4', oneByte);

        expect(result.originalSize).toBe(1);
        expect(result.base64Data).toBe(Buffer.from([0x89]).toString('base64'));
    });

    it('throws when ffmpeg exits zero but stdout is empty', async () => {
        const emptyRunner: BinarySpawnRunner = async (): Promise<{ stdout: Buffer, stderr: string, exitCode: number }> => ({
            stdout:   Buffer.alloc(0),
            stderr:   '',
            exitCode: 0,
        });
        await expect(
            generateSpectrogram('/test/video.mp4', emptyRunner)
        ).rejects.toThrow('Spectrogram generation failed');
    });
});
