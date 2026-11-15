import { Communicate } from 'edge-tts-universal';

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

export interface TtsProvider {
  readonly name: 'edge' | 'sapi';
  synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult>;
}

export class EdgeTtsProvider implements TtsProvider {
  readonly name = 'edge' as const;
  private readonly timeoutMs: number;

  constructor(timeoutMs = 8_000) {
    this.timeoutMs = timeoutMs;
  }

  async synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult> {
    const communicate = new Communicate(request.text, {
      voice: request.voice,
      rate: request.rate,
      pitch: request.pitch,
      volume: '+0%',
      connectionTimeout: this.timeoutMs,
    });

    const chunks: Buffer[] = [];
    for await (const chunk of communicate.stream()) {
      if (chunk.type === 'audio' && chunk.data) {
        chunks.push(Buffer.from(chunk.data));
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
}
