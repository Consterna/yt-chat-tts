import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type {
  TtsProvider,
  TtsSynthesisOptions,
  TtsSynthesisRequest,
  TtsSynthesisResult,
} from './edge-tts-provider.js';

const execFileAsync = promisify(execFile);

export type SapiExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type SapiSpawnFn = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; stdio: ['pipe', 'pipe', 'pipe'] },
) => ChildProcess;

export interface SapiProviderOptions {
  timeoutMs?: number;
  tempDir?: string;
  platform?: NodeJS.Platform;
  execFn?: SapiExecFn;
  spawnFn?: SapiSpawnFn;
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

const POWERSHELL_WORKER_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$installed = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo })

function Resolve-Voice($voice) {
    if ([string]::IsNullOrWhiteSpace($voice)) { return $null }
    $v = $installed | Where-Object { $_.VoiceInfo.Name -eq $voice } | Select-Object -First 1
    if ($v) { return $v.VoiceInfo.Name }
    $v = $installed | Where-Object { $_.VoiceInfo.Culture.Name -eq $voice } | Select-Object -First 1
    if ($v) { return $v.VoiceInfo.Name }
    if ($voice -match '^([a-zA-Z]{2,3}[-_][a-zA-Z]{2,4})(?:[-_]|$)') {
        $loc = $matches[1].Replace('_', '-')
        $v = $installed | Where-Object { $_.VoiceInfo.Culture.Name -ieq $loc } | Select-Object -First 1
        if ($v) { return $v.VoiceInfo.Name }
    }
    $prefix = ($voice -split '[-_]')[0]
    if (-not [string]::IsNullOrWhiteSpace($prefix)) {
        $v = $installed | Where-Object {
            $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq $prefix -or
            $_.VoiceInfo.Culture.Name -like ($prefix + '-*')
        } | Select-Object -First 1
        if ($v) { return $v.VoiceInfo.Name }
    }
    return $null
}

$currentVoice = $null

try {
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if ($trimmed.Length -eq 0) { continue }

    try {
        $id = $null
        $req = $trimmed | ConvertFrom-Json
        $id = $req.id
        $text = $req.text
        $outPath = $req.outPath
        $rate = $req.rate
        $reqVoice = $req.voice

        if ($reqVoice -and ($reqVoice -ne $currentVoice)) {
            $resolved = Resolve-Voice $reqVoice
            if ($resolved) {
                $synth.SelectVoice($resolved)
                $currentVoice = $reqVoice
            }
        }

        if ($null -ne $rate) {
            $synth.Rate = [int]$rate
        }

        try {
            $synth.SetOutputToWaveFile($outPath)
            $synth.Speak($text)
        } finally {
            $synth.SetOutputToNull()
        }
        $resp = @{ id = $id; ok = $true }
        [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))
    } catch {
        $err = $_.Exception.Message
        $resp = @{ id = $id; ok = $false; error = $err }
        [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))
    }
}
} finally {
    $synth.Dispose()
}
`;

const POWERSHELL_WORKER_SCRIPT_B64 = Buffer.from(POWERSHELL_WORKER_SCRIPT, 'utf16le').toString(
  'base64',
);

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

interface SapiWorkerState {
  child: ChildProcess;
  rl: readline.Interface;
  dead: boolean;
}

export class SapiFallbackProvider implements TtsProvider {
  readonly name = 'sapi' as const;
  private readonly timeoutMs: number;
  private readonly tempDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly execFnProvided: boolean;
  private readonly execFn: SapiExecFn;
  private readonly spawnFn?: SapiSpawnFn;

  private worker: SapiWorkerState | null = null;
  private readonly pendingRequests = new Map<
    string,
    {
      resolve: (value: { id: string; ok: boolean; error?: string }) => void;
      reject: (err: Error) => void;
    }
  >();
  private mutexChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: SapiProviderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.tempDir = options.tempDir ?? os.tmpdir();
    this.platform = options.platform ?? process.platform;
    this.execFnProvided = Boolean(options.execFn);
    this.execFn =
      options.execFn ??
      ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: 'utf8' }));
    this.spawnFn = options.spawnFn;
  }

  private async runWithMutex<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.mutexChain;
    let release: () => void = () => {};
    this.mutexChain = new Promise<void>((resolve) => {
      release = resolve;
    });

    if (signal) {
      if (signal.aborted) {
        previous.then(release, release);
        const abortErr = new Error('Operación de síntesis TTS abortada');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          previous.then(release, release);
          const abortErr = new Error('Operación de síntesis TTS abortada');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        previous.then(
          () => {
            if (settled) {
              return;
            }
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          () => {
            if (settled) {
              return;
            }
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
        );
      });
    } else {
      await previous.catch(() => undefined);
    }

    try {
      return await action();
    } finally {
      release();
    }
  }

  async synthesize(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult> {
    if (this.platform !== 'win32') {
      throw new Error(`Windows SAPI5 fallback no disponible en plataforma "${this.platform}"`);
    }

    if (this.disposed) {
      throw new Error('SapiFallbackProvider desechado');
    }

    if (options?.signal?.aborted) {
      const abortErr = new Error('Operación de síntesis TTS abortada');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (this.execFnProvided) {
      return this.synthesizeWithExecFn(request, options);
    }

    return this.runWithMutex(async () => {
      if (this.disposed) {
        throw new Error('SapiFallbackProvider desechado');
      }
      if (options?.signal?.aborted) {
        const abortErr = new Error('Operación de síntesis TTS abortada');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      return this.synthesizeWithWorker(request, options);
    }, options?.signal);
  }

  private async synthesizeWithExecFn(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult> {
    const tempFile = path.join(
      this.tempDir,
      `yt-tts-sapi-${crypto.randomBytes(6).toString('hex')}.wav`,
    );

    try {
      if (options?.signal?.aborted) {
        const abortErr = new Error('Operación de síntesis TTS abortada');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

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
      await fs.rm(tempFile, { force: true, maxRetries: 10, retryDelay: 40 }).catch(() => undefined);
    }
  }

  private async synthesizeWithWorker(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult> {
    const tempFile = path.join(
      this.tempDir,
      `yt-tts-sapi-${crypto.randomBytes(6).toString('hex')}.wav`,
    );

    const worker = this.getOrCreateWorker();
    const reqId = crypto.randomUUID();

    let timeoutTimer: NodeJS.Timeout | undefined;
    let removeAbortListener: (() => void) | undefined;

    try {
      const response = await new Promise<{ id: string; ok: boolean; error?: string }>(
        (resolve, reject) => {
          const cleanup = () => {
            if (timeoutTimer) {
              clearTimeout(timeoutTimer);
            }
            removeAbortListener?.();
            this.pendingRequests.delete(reqId);
          };

          if (options?.signal?.aborted) {
            cleanup();
            const abortErr = new Error('Operación de síntesis TTS abortada');
            abortErr.name = 'AbortError';
            return reject(abortErr);
          }

          if (options?.signal) {
            const onAbort = () => {
              cleanup();
              this.discardWorker();
              const abortErr = new Error('Operación de síntesis TTS abortada');
              abortErr.name = 'AbortError';
              reject(abortErr);
            };
            options.signal.addEventListener('abort', onAbort, { once: true });
            removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort);
          }

          if (this.timeoutMs > 0 && Number.isFinite(this.timeoutMs)) {
            timeoutTimer = setTimeout(() => {
              cleanup();
              this.discardWorker();
              const timeoutErr = new Error(`Windows SAPI5 timeout tras ${this.timeoutMs}ms`);
              timeoutErr.name = 'TimeoutError';
              reject(timeoutErr);
            }, this.timeoutMs);
            timeoutTimer.unref?.();
          }

          this.pendingRequests.set(reqId, {
            resolve: (val) => {
              cleanup();
              resolve(val);
            },
            reject: (err) => {
              cleanup();
              reject(err);
            },
          });

          const jsonl =
            JSON.stringify({
              id: reqId,
              text: request.text,
              outPath: tempFile,
              rate: ratePercentToSapiScale(request.rate),
              voice: request.voice,
            }) + '\n';

          try {
            const stdin = worker.child.stdin;
            if (!stdin || stdin.destroyed || !stdin.writable) {
              throw new Error('Worker PowerShell stdin no disponible');
            }
            stdin.write(jsonl, 'utf8', (err) => {
              if (err) {
                cleanup();
                if (this.worker === worker) {
                  this.discardWorker();
                }
                reject(err);
              }
            });
          } catch (err) {
            cleanup();
            this.discardWorker();
            reject(err as Error);
          }
        },
      );

      if (!response.ok) {
        throw new Error(response.error ?? 'Windows SAPI5 falló al sintetizar');
      }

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
      await fs.rm(tempFile, { force: true, maxRetries: 10, retryDelay: 40 }).catch(() => undefined);
    }
  }

  private getOrCreateWorker(): SapiWorkerState {
    if (this.disposed) {
      throw new Error('SapiFallbackProvider desechado');
    }
    if (this.worker && !this.worker.dead && this.worker.child.exitCode === null) {
      return this.worker;
    }

    this.discardWorker();

    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-InputFormat',
      'Text',
      '-OutputFormat',
      'Text',
      '-EncodedCommand',
      POWERSHELL_WORKER_SCRIPT_B64,
    ];

    const child = this.spawnFn
      ? this.spawnFn('powershell.exe', args, {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      : spawn('powershell.exe', args, {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

    const rl = readline.createInterface({
      input: child.stdout!,
      terminal: false,
    });

    const state: SapiWorkerState = {
      child,
      rl,
      dead: false,
    };

    child.stderr?.resume();
    child.stdin?.on('error', (err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code === 'EPIPE') {
        return;
      }
    });

    child.on('error', (err) => {
      state.dead = true;
      if (this.worker === state) {
        this.worker = null;
        this.handleWorkerFailure(err);
      }
    });

    child.on('exit', (code, signal) => {
      state.dead = true;
      if (this.worker === state) {
        this.worker = null;
        this.handleWorkerFailure(
          new Error(`Worker PowerShell finalizó (código: ${code}, señal: ${signal})`),
        );
      }
    });

    rl.on('line', (line) => {
      if (state.dead || this.worker !== state) {
        return;
      }
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) {
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as { id: string; ok: boolean; error?: string };
        if (parsed.id && this.pendingRequests.has(parsed.id)) {
          const handler = this.pendingRequests.get(parsed.id)!;
          this.pendingRequests.delete(parsed.id);
          handler.resolve(parsed);
        }
      } catch {
        // Ignore non-json or unparseable lines
      }
    });

    this.worker = state;
    return state;
  }

  private handleWorkerFailure(err: Error): void {
    for (const [id, req] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(id);
      req.reject(err);
    }
  }

  private discardWorker(): void {
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      w.dead = true;
      try {
        w.rl.close();
      } catch {
        // ignore
      }
      try {
        w.child.kill();
      } catch {
        // ignore
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.handleWorkerFailure(new Error('SapiFallbackProvider desechado'));
    this.discardWorker();
    await this.mutexChain.catch(() => undefined);
  }
}
