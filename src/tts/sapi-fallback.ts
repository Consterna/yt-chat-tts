import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { TtsProvider, TtsSynthesisRequest, TtsSynthesisResult } from './edge-tts-provider.js';

const execFileAsync = promisify(execFile);

export type SapiExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface SapiProviderOptions {
  timeoutMs?: number;
  tempDir?: string;
  platform?: NodeJS.Platform;
  execFn?: SapiExecFn;
}

const POWERSHELL_SYNTH_SCRIPT = [
  'Add-Type -AssemblyName System.Speech',
  '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  'try {',
  '  if ($env:YT_TTS_RATE_INT) { $synth.Rate = [int]$env:YT_TTS_RATE_INT }',
  '  $synth.SetOutputToWaveFile($env:YT_TTS_OUT)',
  '  $synth.Speak($env:YT_TTS_TEXT)',
  '} finally {',
  '  $synth.Dispose()',
  '}',
].join('; ');

/**
 * Converts Edge-style rate strings (e.g. "+20%", "-10%") to Windows SAPI [-10..10] scale.
 */
export function ratePercentToSapiScale(rate: string): number {
  const match = /^([+-]?\d+)%$/.exec(rate.trim());
  if (!match || !match[1]) {
    return 0;
  }
  const pct = Number(match[1]);
  const scaled = Math.round(pct / 10);
  return Math.max(-10, Math.min(10, scaled));
}

export class SapiFallbackProvider implements TtsProvider {
  readonly name = 'sapi' as const;
  private readonly timeoutMs: number;
  private readonly tempDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly execFn: SapiExecFn;

  constructor(options: SapiProviderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.tempDir = options.tempDir ?? os.tmpdir();
    this.platform = options.platform ?? process.platform;
    this.execFn =
      options.execFn ??
      ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: 'utf8' }));
  }

  async synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult> {
    if (this.platform !== 'win32') {
      throw new Error(`Windows SAPI5 fallback no disponible en plataforma "${this.platform}"`);
    }

    const tempFile = path.join(
      this.tempDir,
      `yt-tts-sapi-${crypto.randomBytes(6).toString('hex')}.wav`,
    );

    try {
      await this.execFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SYNTH_SCRIPT],
        {
          timeout: this.timeoutMs,
          windowsHide: true,
          env: {
            ...process.env,
            YT_TTS_TEXT: request.text,
            YT_TTS_OUT: tempFile,
            YT_TTS_RATE_INT: String(ratePercentToSapiScale(request.rate)),
          },
        },
      );

      const buffer = await fs.readFile(tempFile);
      if (buffer.byteLength === 0) {
        throw new Error('Windows SAPI5 generó un archivo WAV vacío');
      }

      return {
        buffer,
        mimeType: 'audio/wav',
        provider: 'sapi',
      };
    } finally {
      await fs.rm(tempFile, { force: true }).catch(() => undefined);
    }
  }
}
