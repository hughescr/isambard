import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { mcpErrorResult, withToolErrorHandling } from './mcp-helpers';
import { buildChildEnvironment, type EnvSource } from '@/config';
import { createBinarySpawnRunner, createSpawnRunner, extractFramesInRange, generateSpectrogram, processLocalVideo, processVideo, validateFilePath } from '@/utils';

/**
 * Whether `relative` (a `path.relative(cwd, target)` result) names the working directory itself
 * or somewhere outside it. A child whose name merely begins with two dots (`..archive`) is inside.
 */
function isOutsideWorkingDirectory(relative: string): boolean {
    return !relative || relative === '..' || relative.startsWith(`..${path.sep}`);
}

/**
 * The media tools run ffmpeg, ffprobe, yt-dlp and WhisperKit as child processes. They get the
 * environment of `envSource` (the process environment by default) without the secrets.
 */
export function createMediaMCPServer(envSource?: EnvSource) {
    return createSdkMcpServer({
        name:    'media',
        version: '1.0.0',
        tools:   [
            tool(
                'analyzeVideoFromUrl',
                'Download and analyze a video from a URL. Returns scene-based frames as images, with metadata and subtitles/transcription. The frames are not saved.',
                {
                    url:       z.string().describe('Video URL or HLS playlist URL'),
                    outputDir: z.string().describe('Directory to save the video and its metadata file (created if missing)'),
                    alt:       z.string().optional().describe('Alt text for the video'),
                },
                withToolErrorHandling('analyzeVideoFromUrl', async (args): Promise<CallToolResult> => {
                    const resolved = path.resolve(process.cwd(), args.outputDir);
                    const relative = path.relative(process.cwd(), resolved);
                    if(isOutsideWorkingDirectory(relative)) {
                        return mcpErrorResult('Output directory must be within the working directory');
                    }
                    const result = await processVideo(args.url, args.outputDir, {
                        run:       createSpawnRunner(buildChildEnvironment(envSource)),
                        binaryRun: createBinarySpawnRunner(buildChildEnvironment(envSource)),
                        alt:       args.alt,
                    });
                    return {
                        content: [
                            { type: 'text', text: result.metadataMarkdown },
                            ...result.frames.map(f => ({
                                type:     'image' as const,
                                data:     f.base64Data,
                                mimeType: f.mediaType,
                            })),
                        ],
                    };
                }),
                { annotations: { title: 'Analyze Video From URL', readOnlyHint: false, idempotentHint: false } }
            ),

            tool(
                'analyzeLocalVideo',
                'Analyze a video file already saved to disk. Returns scene-based frames as images, with metadata and subtitles/transcription. The frames are not saved.',
                {
                    videoPath: z.string().describe('Path to the local video file'),
                    outputDir: z.string().describe('Directory to save the metadata file (created if missing)'),
                    alt:       z.string().optional().describe('Alt text description of the video'),
                },
                withToolErrorHandling('analyzeLocalVideo', async (args): Promise<CallToolResult> => {
                    const resolved = path.resolve(process.cwd(), args.outputDir);
                    const relative = path.relative(process.cwd(), resolved);
                    if(isOutsideWorkingDirectory(relative)) {
                        return mcpErrorResult('Output directory must be within the working directory');
                    }
                    let safeVideoPath: string;
                    try {
                        safeVideoPath = await validateFilePath(args.videoPath);
                    } catch (error) {
                        return mcpErrorResult(error);
                    }
                    const result = await processLocalVideo(safeVideoPath, args.outputDir, {
                        run:       createSpawnRunner(buildChildEnvironment(envSource)),
                        binaryRun: createBinarySpawnRunner(buildChildEnvironment(envSource)),
                        alt:       args.alt,
                    });
                    return {
                        content: [
                            { type: 'text', text: result.metadataMarkdown },
                            ...result.frames.map(f => ({
                                type:     'image' as const,
                                data:     f.base64Data,
                                mimeType: f.mediaType,
                            })),
                        ],
                    };
                }),
                { annotations: { title: 'Analyze Local Video', readOnlyHint: false, idempotentHint: false } }
            ),

            tool(
                'getVideoFrames',
                'Extract additional frames from a previously downloaded video. Use to focus on specific time ranges.',
                {
                    videoPath: z.string().describe('Path to the local video file'),
                    startTime: z.number().describe('Start time in seconds'),
                    endTime:   z.number().describe('End time in seconds'),
                    count:     z.number().int().positive().max(20).describe('Number of frames to extract (max 20)'),
                },
                withToolErrorHandling('getVideoFrames', async (args): Promise<CallToolResult> => {
                    let safeVideoPath: string;
                    try {
                        safeVideoPath = await validateFilePath(args.videoPath);
                    } catch (error) {
                        return mcpErrorResult(error);
                    }
                    if(args.endTime <= args.startTime) {
                        return mcpErrorResult('endTime must be greater than startTime');
                    }
                    const frames = await extractFramesInRange(
                        safeVideoPath,
                        args.startTime,
                        args.endTime,
                        args.count,
                        createBinarySpawnRunner(buildChildEnvironment(envSource))
                    );
                    if(frames.length === 0) {
                        return mcpErrorResult('No frames could be extracted in the specified range');
                    }
                    return {
                        content: frames.map(f => ({
                            type:     'image' as const,
                            data:     f.base64Data,
                            mimeType: f.mediaType,
                        })),
                    };
                }),
                { annotations: { title: 'Get Video Frames', readOnlyHint: true, idempotentHint: true } }
            ),

            tool(
                'generateSpectrogramFromAudio',
                'Generate an audio spectrogram image from a video or audio file. Useful for identifying speech patterns and audio content.',
                {
                    filePath: z.string().describe('Path to the local video or audio file'),
                },
                withToolErrorHandling('generateSpectrogramFromAudio', async (args): Promise<CallToolResult> => {
                    let safeFilePath: string;
                    try {
                        safeFilePath = await validateFilePath(args.filePath);
                    } catch (error) {
                        return mcpErrorResult(error);
                    }
                    const image = await generateSpectrogram(safeFilePath, createBinarySpawnRunner(buildChildEnvironment(envSource)));
                    return {
                        content: [{
                            type:     'image' as const,
                            data:     image.base64Data,
                            mimeType: image.mediaType,
                        }],
                    };
                }),
                { annotations: { title: 'Generate Spectrogram From Audio', readOnlyHint: true, idempotentHint: true } }
            ),
        ],
    });
}
