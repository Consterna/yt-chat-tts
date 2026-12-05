import type { Communicate } from 'edge-tts-universal';

export interface TtsSynthesisRequest {
  text: string;
  voice: string;
  rate: string;
  pitch: string;
}

export interface TtsSynthesisResult {
  buffer: Buffer;
  mimeType: string;
  provider: 'edge' | 'sapi';
}

export interface TtsSynthesisOptions {
  signal?: AbortSignal;
}

export interface TtsProvider {
  readonly name: 'edge' | 'sapi';
  synthesize(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult>;
  dispose?(): Promise<void>;
}

export type CommunicateConstructor = typeof Communicate;

let cachedCommunicateModule: { Communicate: CommunicateConstructor } | null = null;

export async function getCommunicateClass(): Promise<CommunicateConstructor> {
  if (!cachedCommunicateModule) {
    try {
      const mod = await import('edge-tts-universal');
      cachedCommunicateModule = {
        Communicate: mod.Communicate as unknown as CommunicateConstructor,
      };
    } catch (err) {
      cachedCommunicateModule = null;
      throw err;
    }
  }
  return cachedCommunicateModule.Communicate;
}

export function setCommunicateModuleForTesting(
  mod: { Communicate: CommunicateConstructor } | null,
): void {
  cachedCommunicateModule = mod;
}

export interface EdgeTtsProviderOptions {
  timeoutMs?: number;
  communicateClass?: CommunicateConstructor;
}

export class EdgeTtsProvider implements TtsProvider {
  readonly name = 'edge' as const;
  private readonly timeoutMs: number;
  private readonly communicateClass?: CommunicateConstructor;

  constructor(options: number | EdgeTtsProviderOptions = 8_000) {
    if (typeof options === 'number') {
      this.timeoutMs = options;
    } else {
      this.timeoutMs = options.timeoutMs ?? 8_000;
      this.communicateClass = options.communicateClass;
    }
  }

  async synthesize(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult> {
    if (options?.signal?.aborted) {
      const abortErr = new Error('Operación de síntesis TTS abortada');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const CommunicateCtor = this.communicateClass ?? (await getCommunicateClass());
    if (options?.signal?.aborted) {
      const abortErr = new Error('Operación de síntesis TTS abortada');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const communicate = new CommunicateCtor(request.text, {
      voice: request.voice,
      rate: request.rate,
      pitch: request.pitch,
      volume: '+0%',
      connectionTimeout: this.timeoutMs,
    });

    const stream = communicate.stream();
    const iterator = stream[Symbol.asyncIterator]();

    let timeoutId: NodeJS.Timeout | undefined;
    let removeSignalListener: (() => void) | undefined;

    let rejectCancel: ((err: Error) => void) | undefined;
    const cancelPromise = new Promise<never>((_, reject) => {
      rejectCancel = reject;
    });
    // Attach catch handler to cancelPromise to prevent UnhandledPromiseRejection if not raced
    cancelPromise.catch(() => undefined);

    if (options?.signal) {
      const onAbort = () => {
        const err = new Error('Operación de síntesis TTS abortada');
        err.name = 'AbortError';
        rejectCancel?.(err);
      };
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
        removeSignalListener = () => options.signal?.removeEventListener('abort', onAbort);
      }
    }

    if (this.timeoutMs > 0 && Number.isFinite(this.timeoutMs)) {
      timeoutId = setTimeout(() => {
        const err = new Error(`Edge TTS timeout tras ${this.timeoutMs}ms`);
        err.name = 'TimeoutError';
        rejectCancel?.(err);
      }, this.timeoutMs);
    }

    const chunks: Buffer[] = [];

    try {
      while (true) {
        const nextPromise = iterator.next();
        nextPromise.catch(() => undefined);

        const step = await Promise.race([nextPromise, cancelPromise]);
        if (step.done) {
          break;
        }

        const chunk = step.value;
        if (chunk && chunk.type === 'audio' && chunk.data) {
          chunks.push(Buffer.from(chunk.data));
        }
      }
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      removeSignalListener?.();
      try {
        const returnPromise = iterator.return?.(undefined);
        if (returnPromise && typeof returnPromise.catch === 'function') {
          returnPromise.catch(() => undefined);
        }
      } catch {
        // Non-blocking cleanup
      }
    }

    const buffer = Buffer.concat(chunks);
    if (buffer.byteLength === 0) {
      throw new Error('Edge TTS no devolvió bytes de audio');
    }

    return {
      buffer,
      mimeType: 'audio/mpeg',
      provider: 'edge',
    };
  }

  async dispose(): Promise<void> {
    // EdgeTtsProvider holds no persistent process
  }
}
