import type { Writable } from 'node:stream';
import { createLogger } from '@/shared/logging/logger';
import { FfmpegProcess } from '@/engine/ffmpegProcess';

/** One running decoder: PCM comes out of `onData`, the encoded input goes into `stdin`. */
export type DecoderHandle = { stdin: Writable; terminate(): void };

export type DecoderHandlers = {
  onData(chunk: Buffer): void;
  onExit(code: number | null): void;
  onError(message: string): void;
};

/** Start an ffmpeg that decodes a line-in's encoded audio to PCM. */
export function spawnLineInDecoder(args: string[], handlers: DecoderHandlers, component: string): DecoderHandle {
  const log = createLogger('Input', component);
  const proc = new FfmpegProcess(
    args,
    {
      onStdout: handlers.onData,
      onStderr: (line) => log.debug('ffmpeg', { line }),
      onExit: (code) => handlers.onExit(code),
      onError: (error) => handlers.onError(error.message),
    },
    log,
  );
  return { stdin: proc.stdin, terminate: () => proc.terminate() };
}
