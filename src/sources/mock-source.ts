import type { ChatEvent } from '../shared/schemas.js';
import type { ChatSource, SourceCallbacks } from './types.js';

export interface MockSourceOptions {
  intervalMs?: number;
  emitImmediately?: boolean;
}

const MOCK_FIXTURES: Array<Omit<ChatEvent, 'id' | 'publishedAt'>> = [
  {
    source: 'mock',
    kind: 'text',
    priority: 'normal',
    authorId: 'UC_viewer_1',
    authorName: 'CamilaGamer',
    isOwner: false,
    isModerator: false,
    isMember: false,
    isVerified: false,
    text: 'Hola streamer, saludos desde Colombia!',
  },
  {
    source: 'mock',
    kind: 'text',
    priority: 'normal',
    authorId: 'UC_spam_bot',
    authorName: 'Nightbot',
    isOwner: false,
    isModerator: true,
    isMember: false,
    isVerified: false,
    text: 'Recuerda seguir las reglas en https://example.com/rules',
  },
  {
    source: 'mock',
    kind: 'membership',
    priority: 'member',
    authorId: 'UC_member_1',
    authorName: 'MateoDev',
    isOwner: false,
    isModerator: false,
    isMember: true,
    isVerified: false,
    text: 'Ya llevo seis meses apoyando el directo',
  },
  {
    source: 'mock',
    kind: 'superchat',
    priority: 'superchat',
    authorId: 'UC_vip_1',
    authorName: 'ValeriaPro',
    isOwner: false,
    isModerator: false,
    isMember: true,
    isVerified: true,
    text: 'Excelente partida, sigue así con el torneo!',
    amountDisplay: '$5.00 USD',
    amountMicros: 5_000_000,
    currency: 'USD',
  },
  {
    source: 'mock',
    kind: 'text',
    priority: 'normal',
    authorId: 'UC_viewer_2',
    authorName: 'LucasFPS',
    isOwner: false,
    isModerator: false,
    isMember: false,
    isVerified: false,
    text: '!alerta sube el volumen del juego por favor',
  },
];

export class MockChatSource implements ChatSource {
  readonly name = 'mock' as const;
  private readonly intervalMs: number;
  private readonly emitImmediately: boolean;
  private timer: ReturnType<typeof setInterval> | null = null;
  private counter = 0;
  private stopped = true;

  constructor(options: MockSourceOptions = {}) {
    this.intervalMs = options.intervalMs ?? 3_500;
    this.emitImmediately = options.emitImmediately ?? true;
  }

  async start(target: string, callbacks: SourceCallbacks): Promise<void> {
    await this.stop();
    this.stopped = false;

    callbacks.onStatus({
      state: 'connected',
      activeProvider: 'mock',
      target: target || 'mock-stream',
      resolvedVideoId: 'MOCK_LIVE_01',
      message: 'Modo simulación (--mock-chat) activo',
      reconnectAttempts: 0,
      quotaUnitsUsed: 0,
    });

    const emitNext = () => {
      if (this.stopped) {
        return;
      }
      const fixture = MOCK_FIXTURES[this.counter % MOCK_FIXTURES.length]!;
      this.counter += 1;
      callbacks.onEvent({
        ...fixture,
        id: `mock-msg-${this.counter}`,
        publishedAt: new Date().toISOString(),
      });
    };

    if (this.emitImmediately) {
      emitNext();
    }

    this.timer = setInterval(emitNext, this.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
