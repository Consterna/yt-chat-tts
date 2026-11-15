import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  GrpcOfficialSource,
  type GrpcChatClient,
  type GrpcReadableStream,
  type GrpcStreamListRequest,
} from '../src/sources/grpc-source.js';
import { HybridChatSource } from '../src/sources/hybrid-source.js';
import {
  extractYouTubeTarget,
  type ChatSource,
  type SourceCallbacks,
} from '../src/sources/types.js';
import type { ChatEvent } from '../src/shared/schemas.js';

describe('extractYouTubeTarget', () => {
  it('parses raw IDs, watch URLs, short youtu.be, /live/, and @handles', () => {
    expect(extractYouTubeTarget('dQw4w9WgXcQ')).toEqual({
      kind: 'videoId',
      videoId: 'dQw4w9WgXcQ',
      normalized: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    expect(extractYouTubeTarget('https://www.youtube.com/watch?v=abc123XYZ_-&t=10')).toMatchObject({
      kind: 'videoId',
      videoId: 'abc123XYZ_-',
    });
    expect(extractYouTubeTarget('https://youtu.be/abc123XYZ_-')).toMatchObject({
      kind: 'videoId',
      videoId: 'abc123XYZ_-',
    });
    expect(
      extractYouTubeTarget('https://www.youtube.com/live/abc123XYZ_-?feature=share'),
    ).toMatchObject({
      kind: 'videoId',
      videoId: 'abc123XYZ_-',
    });
    expect(extractYouTubeTarget('@MiCanal')).toEqual({
      kind: 'handle',
      handle: '@MiCanal',
      liveUrl: 'https://www.youtube.com/@MiCanal/live',
    });
    expect(extractYouTubeTarget('')).toBeNull();
  });
});

class FakeGrpcStream extends EventEmitter implements GrpcReadableStream {
  cancelled = false;
  cancel(): void {
    this.cancelled = true;
  }
}

describe('GrpcOfficialSource', () => {
  it('parses streamed proto messages, tracks quota, and resumes using next_page_token', async () => {
    const requests: GrpcStreamListRequest[] = [];
    const streams: FakeGrpcStream[] = [];

    const client: GrpcChatClient = {
      StreamList(req) {
        requests.push(req);
        const s = new FakeGrpcStream();
        streams.push(s);
        return s;
      },
      close() {},
    };

    const source = new GrpcOfficialSource({
      apiKey: 'fake-api-key',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              { liveStreamingDetails: { activeLiveChatId: 'Cg_LIVE_CHAT_ID_0000000000001' } },
            ],
          }),
          { status: 200 },
        ),
      clientFactory: async () => client,
    });

    const events: ChatEvent[] = [];
    await source.start('dQw4w9WgXcQ', {
      onEvent: (e) => events.push(e),
      onStatus: () => {},
    });

    streams[0]!.emit('data', {
      next_page_token: 'TOKEN_PAGE_2',
      items: [
        {
          id: 'yt-1',
          snippet: {
            type: 'SUPER_CHAT_EVENT',
            published_at: '2026-11-15T12:00:00Z',
            super_chat_details: {
              amount_display_string: '$10.00',
              amount_micros: '10000000',
              currency: 'USD',
              user_comment: 'Gran directo!',
            },
          },
          author_details: {
            channel_id: 'UC_supporter',
            display_name: 'Carlos',
            is_chat_sponsor: true,
          },
        },
      ],
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.priority).toBe('superchat');
    expect(events[0]?.amountDisplay).toBe('$10.00');
    expect(source.getNextPageToken()).toBe('TOKEN_PAGE_2');
    expect(source.getQuotaUnitsUsed()).toBe(6);

    await source.stop();
    await source.start('dQw4w9WgXcQ', {
      onEvent: () => {},
      onStatus: () => {},
    });

    expect(requests[1]?.page_token).toBe('TOKEN_PAGE_2');
    await source.stop();
  });
});

describe('HybridChatSource', () => {
  it('fails over from InnerTube to gRPC after consecutive errors without duplicate message IDs', async () => {
    let innertubeStarts = 0;

    const makeFakeInnertube = (): ChatSource => ({
      name: 'innertube',
      async start(_target, cb: SourceCallbacks) {
        innertubeStarts += 1;
        cb.onEvent({
          id: 'shared-msg-1',
          source: 'innertube',
          kind: 'text',
          priority: 'normal',
          authorId: 'UC1',
          authorName: 'User1',
          isOwner: false,
          isModerator: false,
          isMember: false,
          isVerified: false,
          text: 'Primero',
          publishedAt: new Date().toISOString(),
        });
        cb.onError?.(new Error('429 rate limit'));
      },
      async stop() {},
    });

    const makeFakeGrpc = (): ChatSource => ({
      name: 'grpc',
      async start(_target, cb: SourceCallbacks) {
        cb.onStatus({
          state: 'connected',
          activeProvider: 'grpc',
          target: 'dQw4w9WgXcQ',
          resolvedVideoId: 'dQw4w9WgXcQ',
          message: 'gRPC activo',
          reconnectAttempts: 0,
          quotaUnitsUsed: 5,
        });
        cb.onEvent({
          id: 'shared-msg-1',
          source: 'grpc',
          kind: 'text',
          priority: 'normal',
          authorId: 'UC1',
          authorName: 'User1',
          isOwner: false,
          isModerator: false,
          isMember: false,
          isVerified: false,
          text: 'Primero',
          publishedAt: new Date().toISOString(),
        });
        cb.onEvent({
          id: 'grpc-msg-2',
          source: 'grpc',
          kind: 'text',
          priority: 'normal',
          authorId: 'UC2',
          authorName: 'User2',
          isOwner: false,
          isModerator: false,
          isMember: false,
          isVerified: false,
          text: 'Segundo vía gRPC',
          publishedAt: new Date().toISOString(),
        });
      },
      async stop() {},
    });

    const hybrid = new HybridChatSource({
      apiKey: 'secret-key',
      baseBackoffMs: 10,
      maxBackoffMs: 20,
      maxInnertubeFailures: 2,
      innertubeFactory: makeFakeInnertube,
      grpcFactory: makeFakeGrpc,
    });

    const received: ChatEvent[] = [];
    const states: string[] = [];

    await hybrid.start('dQw4w9WgXcQ', 'auto', {
      onEvent: (ev) => received.push(ev),
      onStatus: (s) => states.push(`${s.activeProvider}:${s.state}`),
    });

    await new Promise((r) => setTimeout(r, 150));
    await hybrid.stop();

    expect(innertubeStarts).toBe(2);
    expect(received.map((m) => m.id)).toEqual(['shared-msg-1', 'grpc-msg-2']);
    expect(states).toContain('grpc:connected');
  });
});
