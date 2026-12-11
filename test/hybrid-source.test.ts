import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  getProtoServiceCtor,
  GrpcOfficialSource,
  resetProtoServiceCache,
  type GrpcChatClient,
  type GrpcReadableStream,
  type GrpcStreamListRequest,
} from '../src/sources/grpc-source.js';
import { HybridChatSource } from '../src/sources/hybrid-source.js';
import {
  extractSafeText,
  InnerTubeSource,
  installSafeSmoothedQueue,
  resetYoutubeiCache,
  SafeSmoothedQueue,
} from '../src/sources/innertube-source.js';
import {
  extractYouTubeTarget,
  FatalSourceError,
  isFatalSourceError,
  type ChatModerationEvent,
  type ChatSource,
  type SourceCallbacks,
} from '../src/sources/types.js';
import type { ChatEvent, SourceStatus } from '../src/shared/schemas.js';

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

  it('supports studio.youtube.com video and channel URLs', () => {
    expect(extractYouTubeTarget('https://studio.youtube.com/video/abc123XYZ_-')).toEqual({
      kind: 'videoId',
      videoId: 'abc123XYZ_-',
      normalized: 'https://www.youtube.com/watch?v=abc123XYZ_-',
    });
    expect(
      extractYouTubeTarget('https://studio.youtube.com/video/abc123XYZ_-/livestreaming'),
    ).toEqual({
      kind: 'videoId',
      videoId: 'abc123XYZ_-',
      normalized: 'https://www.youtube.com/watch?v=abc123XYZ_-',
    });
    expect(
      extractYouTubeTarget('https://studio.youtube.com/channel/UC12345678901234567890/editing'),
    ).toEqual({
      kind: 'channel',
      channelId: 'UC12345678901234567890',
      liveUrl: 'https://www.youtube.com/channel/UC12345678901234567890/live',
    });
  });

  it('supports youtube.com/channel URLs and raw UC IDs', () => {
    expect(
      extractYouTubeTarget('https://www.youtube.com/channel/UC12345678901234567890/live'),
    ).toEqual({
      kind: 'channel',
      channelId: 'UC12345678901234567890',
      liveUrl: 'https://www.youtube.com/channel/UC12345678901234567890/live',
    });
    expect(extractYouTubeTarget('https://youtube.com/channel/UC12345678901234567890')).toEqual({
      kind: 'channel',
      channelId: 'UC12345678901234567890',
      liveUrl: 'https://www.youtube.com/channel/UC12345678901234567890/live',
    });
    expect(extractYouTubeTarget('UC12345678901234567890')).toEqual({
      kind: 'channel',
      channelId: 'UC12345678901234567890',
      liveUrl: 'https://www.youtube.com/channel/UC12345678901234567890/live',
    });
  });

  it('supports raw liveChatId and rejects invalid inputs', () => {
    expect(extractYouTubeTarget('Cg0KC01PVkSUVklERU8x')).toBeNull(); // < 25 chars
    const validChatId = 'Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw';
    expect(extractYouTubeTarget(validChatId)).toEqual({
      kind: 'liveChatId',
      liveChatId: validChatId,
    });
    expect(extractYouTubeTarget('https://example.com/video/123')).toBeNull();
    expect(extractYouTubeTarget('HTTP://www.youtube.com/watch?v=abc123XYZ_-')).toMatchObject({
      kind: 'videoId',
      videoId: 'abc123XYZ_-',
    });
    expect(
      extractYouTubeTarget('https://www.youtube-nocookie.com/embed/abc123XYZ_-'),
    ).toMatchObject({
      kind: 'videoId',
      videoId: 'abc123XYZ_-',
    });
  });
});

describe('FatalSourceError helper', () => {
  it('identifies FatalSourceError instances and custom fatal error objects', () => {
    const fatal = new FatalSourceError('Fatal failure');
    expect(isFatalSourceError(fatal)).toBe(true);
    expect(isFatalSourceError(new Error('Regular error'))).toBe(false);
    expect(isFatalSourceError({ isFatal: true })).toBe(true);
    expect(isFatalSourceError(null)).toBe(false);
  });
});

describe('extractSafeText helper', () => {
  it('strips custom emojis and cleans N/A', () => {
    expect(extractSafeText('N/A')).toBe('');
    expect(extractSafeText('Texto normal')).toBe('Texto normal');
    expect(
      extractSafeText({
        runs: [
          { text: 'Hola ' },
          { text: ':custom_id:', emoji: { is_custom: true } },
          { text: 'mundo' },
        ],
      }),
    ).toBe('Hola mundo');
    expect(
      extractSafeText({
        runs: [{ text: ':custom_id:', emoji: { isCustomEmoji: true } }],
      }),
    ).toBe('');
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
            published_at: new Date().toISOString(),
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

  it('caches ServiceCtor from .proto across calls', async () => {
    resetProtoServiceCache();
    const fakeProtoPath = 'proto/stream_list.proto';
    const ctorPromise1 = getProtoServiceCtor(fakeProtoPath);
    const ctorPromise2 = getProtoServiceCtor(fakeProtoPath);
    expect(ctorPromise1).toBe(ctorPromise2);
    const ctor = await ctorPromise1;
    expect(typeof ctor).toBe('function');
  });

  it('emits connecting on stream open and connected only after metadata or data', async () => {
    const statuses: SourceStatus[] = [];
    const streamHolder = { current: null as FakeGrpcStream | null };

    const source = new GrpcOfficialSource({
      apiKey: 'test-key',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [{ liveStreamingDetails: { activeLiveChatId: 'Cg_LIVE_CHAT_ID_TEST' } }],
          }),
          { status: 200 },
        ),
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          streamHolder.current = s;
          return s;
        },
        close() {},
      }),
    });

    await source.start('dQw4w9WgXcQ', {
      onEvent: () => {},
      onStatus: (s) => statuses.push(s),
    });

    expect(statuses.some((s) => s.state === 'connecting')).toBe(true);
    expect(statuses.some((s) => s.state === 'connected')).toBe(false);

    streamHolder.current?.emit('metadata', {});
    expect(statuses.some((s) => s.state === 'connected')).toBe(true);
    await source.stop();
  });

  it('filters historical backlog on initial connection', async () => {
    const streamHolder = { current: null as FakeGrpcStream | null };
    const events: ChatEvent[] = [];

    const source = new GrpcOfficialSource({
      apiKey: 'test-key',
      backlogGraceMs: 5_000,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [{ liveStreamingDetails: { activeLiveChatId: 'Cg_LIVE_CHAT_ID_TEST' } }],
          }),
          { status: 200 },
        ),
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          streamHolder.current = s;
          return s;
        },
        close() {},
      }),
    });

    await source.start('dQw4w9WgXcQ', {
      onEvent: (e) => events.push(e),
      onStatus: () => {},
    });

    const oldDate = new Date(Date.now() - 60_000).toISOString();
    const freshDate = new Date().toISOString();

    streamHolder.current?.emit('data', {
      items: [
        {
          id: 'old-1',
          snippet: {
            type: 'TEXT_MESSAGE_EVENT',
            published_at: oldDate,
            display_message: 'Mensaje viejo',
          },
        },
        {
          id: 'fresh-1',
          snippet: {
            type: 'TEXT_MESSAGE_EVENT',
            published_at: freshDate,
            display_message: 'Mensaje fresco',
          },
        },
      ],
    });

    expect(events.map((e) => e.id)).toEqual(['fresh-1']);
    await source.stop();
  });

  it('aborts in-flight videos.list fetch on stop() and ignores empty TEXT_MESSAGE_EVENT', async () => {
    let observedSignal: AbortSignal | undefined;
    const streamHolder = { current: null as FakeGrpcStream | null };

    const hangingFetchSource = new GrpcOfficialSource({
      apiKey: 'key',
      fetchFn: (_url, init) => {
        observedSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
    });

    const startPromise = hangingFetchSource.start('dQw4w9WgXcQ', {
      onEvent: () => {},
      onStatus: () => {},
    });
    await expect.poll(() => observedSignal !== undefined).toBe(true);
    await hangingFetchSource.stop();
    expect(observedSignal?.aborted).toBe(true);
    await expect(startPromise).resolves.toBeUndefined();

    const events: ChatEvent[] = [];
    const emptyMsgSource = new GrpcOfficialSource({
      apiKey: 'key',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [{ liveStreamingDetails: { activeLiveChatId: 'Cg_LIVE_CHAT_ID_TEST' } }],
          }),
          { status: 200 },
        ),
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          streamHolder.current = s;
          return s;
        },
        close() {},
      }),
    });

    await emptyMsgSource.start('dQw4w9WgXcQ', {
      onEvent: (e) => events.push(e),
      onStatus: () => {},
    });
    streamHolder.current?.emit('data', {
      items: [
        {
          id: 'empty-text-1',
          snippet: {
            type: 'TEXT_MESSAGE_EVENT',
            published_at: new Date().toISOString(),
            text_message_details: { message_text: '   ' },
          },
        },
      ],
    });
    expect(events).toHaveLength(0);
    await emptyMsgSource.stop();
  });

  it('throws FatalSourceError on missing apiKey, invalid targets, HTTP 403, and fatal gRPC codes', async () => {
    const noKeySource = new GrpcOfficialSource({ apiKey: '' });
    await expect(
      noKeySource.start('dQw4w9WgXcQ', { onEvent: () => {}, onStatus: () => {} }),
    ).rejects.toThrow(FatalSourceError);

    const badTargetSource = new GrpcOfficialSource({ apiKey: 'key' });
    await expect(
      badTargetSource.start('@channelWithoutResolvedVideo', {
        onEvent: () => {},
        onStatus: () => {},
      }),
    ).rejects.toThrow(FatalSourceError);

    const http403Source = new GrpcOfficialSource({
      apiKey: 'key',
      fetchFn: async () => new Response('Quota exceeded', { status: 403 }),
    });
    await expect(
      http403Source.start('dQw4w9WgXcQ', { onEvent: () => {}, onStatus: () => {} }),
    ).rejects.toThrow(FatalSourceError);

    const streamHolder = { current: null as FakeGrpcStream | null };
    const errors: Error[] = [];

    const streamErrorSource = new GrpcOfficialSource({
      apiKey: 'key',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [{ liveStreamingDetails: { activeLiveChatId: 'Cg_LIVE_CHAT_ID_TEST' } }],
          }),
          { status: 200 },
        ),
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          streamHolder.current = s;
          return s;
        },
        close() {},
      }),
    });

    await streamErrorSource.start('dQw4w9WgXcQ', {
      onEvent: () => {},
      onStatus: () => {},
      onError: (err) => errors.push(err),
    });

    const grpcError = Object.assign(new Error('Permission denied'), { code: 7 });
    streamHolder.current?.emit('error', grpcError);
    expect(errors).toHaveLength(1);
    expect(isFatalSourceError(errors[0])).toBe(true);
    await streamErrorSource.stop();
  });

  it('survives async CANCELLED error on cancel(), stops cleanly on offline_at, resets stale page_token on target switch, and enforces timeout on res.json()', async () => {
    class CancellingErrorGrpcStream extends EventEmitter implements GrpcReadableStream {
      cancel(): void {
        queueMicrotask(() => {
          this.emit(
            'error',
            Object.assign(new Error('1 CANCELLED: Cancelled on client'), { code: 1 }),
          );
        });
      }
    }

    const requests: GrpcStreamListRequest[] = [];
    const streams: CancellingErrorGrpcStream[] = [];
    const source = new GrpcOfficialSource({
      apiKey: 'key',
      clientFactory: async () => ({
        StreamList(req) {
          requests.push(req);
          const s = new CancellingErrorGrpcStream();
          streams.push(s);
          return s;
        },
        close() {},
      }),
    });

    const statuses: SourceStatus[] = [];
    const errors: Error[] = [];
    const chatIdA = 'Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw';
    const chatIdB = 'Cg0KC01PVkSUVklERU85ODc2NTQzMjEw';

    await source.start(chatIdA, {
      onEvent: () => {},
      onStatus: (s) => statuses.push(s),
      onError: (e) => errors.push(e),
    });

    streams[0]!.emit('data', { next_page_token: 'TOKEN_STREAM_A', items: [] });
    // Stopping must not throw uncaught 'error' even when cancel() emits CANCELLED asynchronously
    await source.stop();
    await new Promise((r) => setTimeout(r, 10));
    expect(errors).toHaveLength(0);

    // Switching to a different liveChatId must NOT reuse TOKEN_STREAM_A
    await source.start(chatIdB, {
      onEvent: () => {},
      onStatus: (s) => statuses.push(s),
      onError: (e) => errors.push(e),
    });
    expect(requests[1]?.page_token).toBeUndefined();

    // Receiving offline_at followed by stream 'end' must mark disconnected and NOT emit onError
    streams[1]!.emit('data', { offline_at: '2026-12-05T03:00:00Z', items: [] });
    streams[1]!.emit('end');
    await new Promise((r) => setTimeout(r, 10));
    expect(
      statuses.some((s) => s.state === 'disconnected' && s.message.includes('finalizada')),
    ).toBe(true);
    expect(errors).toHaveLength(0);

    // Stalled res.json() body must respect fetchTimeoutMs
    const stalledJsonSource = new GrpcOfficialSource({
      apiKey: 'key',
      fetchTimeoutMs: 40,
      fetchFn: async () =>
        ({
          ok: true,
          status: 200,
          json: () => new Promise(() => {}),
        }) as unknown as Response,
    });
    await expect(
      stalledJsonSource.start('dQw4w9WgXcQ', { onEvent: () => {}, onStatus: () => {} }),
    ).rejects.toThrow(/abortada o fuera de tiempo/i);
  });

  it('handles protoLoader defaults:true empty strings and zero defaults in mapProtoMessage', async () => {
    const streamHolder = { current: null as FakeGrpcStream | null };
    const events: ChatEvent[] = [];

    const source = new GrpcOfficialSource({
      apiKey: 'key',
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          streamHolder.current = s;
          return s;
        },
        close() {},
      }),
    });

    await source.start('Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw', {
      onEvent: (e) => events.push(e),
      onStatus: () => {},
    });

    const now = new Date().toISOString();
    streamHolder.current!.emit('data', {
      items: [
        {
          id: 'sc-empty-comment',
          snippet: {
            type: 'SUPER_CHAT_EVENT',
            published_at: now,
            display_message: '',
            super_chat_details: {
              user_comment: '',
              amount_display_string: '',
              amount_micros: '0',
              currency: '',
            },
          },
          author_details: { display_name: 'Ana' },
        },
        {
          id: 'ss-empty-alt',
          snippet: {
            type: 'SUPER_STICKER_EVENT',
            published_at: now,
            display_message: '',
            super_sticker_details: {
              amount_display_string: '$2.00',
              amount_micros: '2000000',
              currency: 'USD',
              super_sticker_metadata: { alt_text: '' },
            },
          },
          author_details: { display_name: 'Luis' },
        },
        {
          id: 'txt-display-fallback',
          snippet: {
            type: 'TEXT_MESSAGE_EVENT',
            published_at: now,
            display_message: 'Hola desde display_message',
            text_message_details: { message_text: '' },
          },
          author_details: { display_name: 'Pepe' },
        },
        {
          id: 'sponsor-empty-level',
          snippet: {
            type: 'NEW_SPONSOR_EVENT',
            published_at: now,
            display_message: '',
            new_sponsor_details: { member_level_name: '' },
          },
          author_details: { display_name: 'Marta' },
        },
        {
          id: 'gift-zero-count',
          snippet: {
            type: 'MEMBERSHIP_GIFTING_EVENT',
            published_at: now,
            display_message: '',
            membership_gifting_details: { gift_memberships_count: 0 },
          },
          author_details: { display_name: 'Sofia' },
        },
      ],
    });

    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({
      id: 'sc-empty-comment',
      text: 'Super Chat',
      amountDisplay: undefined,
      amountMicros: undefined,
      currency: undefined,
    });
    expect(events[1]).toMatchObject({
      id: 'ss-empty-alt',
      text: 'Super Sticker',
      amountDisplay: '$2.00',
      amountMicros: 2_000_000,
    });
    expect(events[2]).toMatchObject({
      id: 'txt-display-fallback',
      text: 'Hola desde display_message',
    });
    expect(events[3]).toMatchObject({
      id: 'sponsor-empty-level',
      text: 'Nuevo miembro (Canal)',
    });
    expect(events[4]).toMatchObject({
      id: 'gift-zero-count',
      text: 'Regaló 1 membresías',
    });

    await source.stop();
  });

  it('reopens StreamList internally on normal EOF with same client, liveChatId, and nextPageToken without triggering onError', async () => {
    const requests: GrpcStreamListRequest[] = [];
    const streams: FakeGrpcStream[] = [];
    let fetchCalls = 0;
    let clientCreates = 0;
    let clientCloses = 0;

    const source = new GrpcOfficialSource({
      apiKey: 'key',
      eofContinueDelayMs: 5,
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            items: [{ liveStreamingDetails: { activeLiveChatId: 'Cg_LIVE_CHAT_EOF_TEST_00001' } }],
          }),
          { status: 200 },
        );
      },
      clientFactory: async () => {
        clientCreates += 1;
        return {
          StreamList(req) {
            requests.push(req);
            const s = new FakeGrpcStream();
            streams.push(s);
            return s;
          },
          close() {
            clientCloses += 1;
          },
        };
      },
    });

    const events: ChatEvent[] = [];
    const errors: Error[] = [];
    const statuses: SourceStatus[] = [];

    await source.start('dQw4w9WgXcQ', {
      onEvent: (e) => events.push(e),
      onStatus: (s) => statuses.push(s),
      onError: (e) => errors.push(e),
    });

    const now = new Date().toISOString();
    streams[0]!.emit('data', {
      next_page_token: 'TOKEN_AFTER_EOF_1',
      items: [
        {
          id: 'eof-msg-1',
          snippet: { type: 'TEXT_MESSAGE_EVENT', published_at: now, display_message: 'Primero' },
        },
      ],
    });
    // Normal server EOF
    streams[0]!.emit('end');

    await expect.poll(() => streams.length).toBe(2);
    expect(requests[1]?.live_chat_id).toBe('Cg_LIVE_CHAT_EOF_TEST_00001');
    expect(requests[1]?.page_token).toBe('TOKEN_AFTER_EOF_1');
    expect(fetchCalls).toBe(1);
    expect(clientCreates).toBe(1);
    expect(clientCloses).toBe(0);
    expect(errors).toHaveLength(0);
    expect(source.getQuotaUnitsUsed()).toBe(11);

    streams[1]!.emit('data', {
      next_page_token: 'TOKEN_AFTER_EOF_2',
      items: [
        {
          id: 'eof-msg-2',
          snippet: { type: 'TEXT_MESSAGE_EVENT', published_at: now, display_message: 'Segundo' },
        },
      ],
    });
    expect(events.map((e) => e.id)).toEqual(['eof-msg-1', 'eof-msg-2']);
    expect(statuses.at(-1)?.quotaUnitsUsed).toBe(11);

    await source.stop();
  });

  it('handles CHAT_ENDED_EVENT, TOMBSTONE, USER_BANNED_EVENT, MEMBER_MILESTONE_CHAT_EVENT, and guards empty-EOF spin loops', async () => {
    const streams: FakeGrpcStream[] = [];
    const source = new GrpcOfficialSource({
      apiKey: 'key',
      eofContinueDelayMs: 5,
      maxConsecutiveEmptyEofs: 2,
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          streams.push(s);
          return s;
        },
        close() {},
      }),
    });

    const events: ChatEvent[] = [];
    const moderations: ChatModerationEvent[] = [];
    const statuses: SourceStatus[] = [];
    const errors: Error[] = [];

    await source.start('Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw', {
      onEvent: (e) => events.push(e),
      onModeration: (m) => moderations.push(m),
      onStatus: (s) => statuses.push(s),
      onError: (e) => errors.push(e),
    });

    const now = new Date().toISOString();
    streams[0]!.emit('data', {
      items: [
        {
          id: 'ms-1',
          snippet: {
            type: 'MEMBER_MILESTONE_CHAT_EVENT',
            published_at: now,
            member_milestone_chat_details: { member_month: 12, user_comment: 'Un año!' },
          },
          author_details: { channel_id: 'UC_m1', display_name: '@LoyalFan' },
        },
        {
          id: 'deleted-msg-1',
          snippet: { type: 'TOMBSTONE', published_at: now },
        },
        {
          id: 'ban-ev-1',
          snippet: {
            type: 'USER_BANNED_EVENT',
            published_at: now,
            user_banned_details: {
              banned_user_details: { channel_id: 'UC_banned', display_name: '@BadTroll' },
            },
          },
        },
      ],
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: 'ms-1',
      kind: 'membership',
      isMilestone: true,
      memberMonths: 12,
      text: 'Un año!',
    });
    expect(moderations).toEqual([
      { kind: 'delete_message', messageId: 'deleted-msg-1' },
      { kind: 'delete_author', authorId: 'UC_banned', authorName: '@BadTroll' },
    ]);

    // CHAT_ENDED_EVENT disconnects cleanly and ignores trailing stream end without error or reopen
    streams[0]!.emit('data', {
      items: [{ id: 'end-1', snippet: { type: 'CHAT_ENDED_EVENT', published_at: now } }],
    });
    streams[0]!.emit('end');
    await new Promise((r) => setTimeout(r, 25));
    expect(statuses.at(-1)?.state).toBe('disconnected');
    expect(errors).toHaveLength(0);
    expect(streams).toHaveLength(1);

    // Guard against tight spin loop on consecutive empty EOFs
    const emptyStreams: FakeGrpcStream[] = [];
    const spinErrors: Error[] = [];
    const spinSource = new GrpcOfficialSource({
      apiKey: 'key',
      eofContinueDelayMs: 5,
      maxConsecutiveEmptyEofs: 2,
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          emptyStreams.push(s);
          return s;
        },
        close() {},
      }),
    });
    await spinSource.start('Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw', {
      onEvent: () => {},
      onStatus: () => {},
      onError: (e) => spinErrors.push(e),
    });
    // First empty EOF retries after backoff; wait for 2nd stream and close it empty too -> triggers error
    emptyStreams[0]!.emit('end');
    await expect.poll(() => emptyStreams.length, { timeout: 1_500 }).toBe(2);
    emptyStreams[1]!.emit('end');
    expect(spinErrors).toHaveLength(1);
    expect(spinErrors[0]!.message).toMatch(/sin datos/i);
    await spinSource.stop();
  });

  it('ignores auto-generated display_message on comment-less SuperChat/SuperSticker/Milestone, filters backlog after initial empty EOF, and reports continuation quota immediately', async () => {
    const streams: FakeGrpcStream[] = [];
    const statuses: SourceStatus[] = [];
    const events: ChatEvent[] = [];

    const source = new GrpcOfficialSource({
      apiKey: 'key',
      backlogGraceMs: 5_000,
      eofContinueDelayMs: 5,
      clientFactory: async () => ({
        StreamList() {
          const s = new FakeGrpcStream();
          streams.push(s);
          return s;
        },
        close() {},
      }),
    });

    await source.start('Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw', {
      onEvent: (e) => events.push(e),
      onStatus: (s) => statuses.push(s),
    });

    // Empty EOF on first stream before any data -> continuation must report +5 quota immediately AND still filter backlog
    streams[0]!.emit('end');
    await expect.poll(() => streams.length, { timeout: 1_500 }).toBe(2);
    expect(statuses.at(-1)).toMatchObject({ state: 'connected', quotaUnitsUsed: 10 });

    const oldDate = new Date(Date.now() - 60_000).toISOString();
    const freshDate = new Date().toISOString();
    streams[1]!.emit('data', {
      items: [
        {
          id: 'stale-after-empty-eof',
          snippet: {
            type: 'TEXT_MESSAGE_EVENT',
            published_at: oldDate,
            display_message: 'Viejo que debe filtrarse',
          },
        },
        {
          id: 'sc-no-comment-display',
          snippet: {
            type: 'SUPER_CHAT_EVENT',
            published_at: freshDate,
            display_message: '$5.00 from @Ana',
            super_chat_details: {
              amount_display_string: '$5.00',
              amount_micros: '5000000',
              currency: 'USD',
              user_comment: '',
            },
          },
          author_details: { display_name: '@Ana' },
        },
        {
          id: 'ss-no-alt-display',
          snippet: {
            type: 'SUPER_STICKER_EVENT',
            published_at: freshDate,
            display_message: '$2.00 from @Luis',
            super_sticker_details: {
              amount_display_string: '$2.00',
              amount_micros: '2000000',
              currency: 'USD',
              super_sticker_metadata: { alt_text: '' },
            },
          },
          author_details: { display_name: '@Luis' },
        },
        {
          id: 'ms-no-comment-display',
          snippet: {
            type: 'MEMBER_MILESTONE_CHAT_EVENT',
            published_at: freshDate,
            display_message: 'Member for 12 months',
            member_milestone_chat_details: { member_month: 12, user_comment: '' },
          },
          author_details: { display_name: '@Loyal' },
        },
      ],
    });

    expect(events.map((e) => [e.id, e.text])).toEqual([
      ['sc-no-comment-display', 'Super Chat'],
      ['ss-no-alt-display', 'Super Sticker'],
      ['ms-no-comment-display', '12 meses como miembro'],
    ]);
    await source.stop();
  });
});

describe('InnerTubeSource', () => {
  it('throws FatalSourceError for invalid target or liveChatId', async () => {
    const source = new InnerTubeSource();
    await expect(
      source.start('invalid!target', { onEvent: () => {}, onStatus: () => {} }),
    ).rejects.toThrow(FatalSourceError);

    await expect(
      source.start('Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw', { onEvent: () => {}, onStatus: () => {} }),
    ).rejects.toThrow(FatalSourceError);
  });

  it('uses getInfo, resolves @handle and /channel/, and sanitizes text/runs', async () => {
    resetYoutubeiCache();
    const fakeChatEmitter = new EventEmitter();
    let getInfoCalledWith: string | null = null;

    class FakeLiveChatTextMessage {
      id = 'msg-1';
      message: unknown;
      author: { id?: string; name?: string; is_creator?: boolean };
      timestamp = Date.now();
      constructor(text: string | Record<string, unknown>, authorName = 'Ana', authorId?: string) {
        this.message = text;
        this.author = { id: authorId, name: authorName };
      }
    }

    class FakeAddChatItemAction {
      item: unknown;
      constructor(item: unknown) {
        this.item = item;
      }
      is(type: unknown): boolean {
        return type === FakeAddChatItemAction;
      }
    }

    (FakeLiveChatTextMessage.prototype as any).is = function (type: unknown) {
      return type === FakeLiveChatTextMessage;
    };

    const fakeYTNodes = {
      AddChatItemAction: FakeAddChatItemAction,
      LiveChatTextMessage: FakeLiveChatTextMessage,
      LiveChatPaidMessage: class {},
      LiveChatPaidSticker: class {},
      LiveChatMembershipItem: class {},
      LiveChatSponsorshipsGiftPurchaseAnnouncement: class {},
    };

    const mockInnertube = {
      async resolveURL(url: string) {
        if (url.includes('@Streamer') || url.includes('UC12345678901234567890')) {
          return { payload: { videoId: 'RESOLVED_VID_99' } };
        }
        return { payload: {} };
      },
      async getInfo(videoId: string) {
        getInfoCalledWith = videoId;
        return {
          getLiveChat() {
            return Object.assign(fakeChatEmitter, {
              start: () => fakeChatEmitter.emit('start'),
              stop: () => {},
            });
          },
        };
      },
    };

    const mockLoader = async () =>
      ({
        Innertube: {
          create: async () => mockInnertube,
        },
        YTNodes: fakeYTNodes,
      }) as any;

    const source = new InnerTubeSource({
      youtubeiLoader: mockLoader,
      backlogGraceMs: 10_000,
    });

    const events: ChatEvent[] = [];
    const statuses: SourceStatus[] = [];

    await source.start('@Streamer', {
      onEvent: (e) => events.push(e),
      onStatus: (s) => statuses.push(s),
    });

    expect(getInfoCalledWith).toBe('RESOLVED_VID_99');
    expect(statuses.some((s) => s.resolvedVideoId === 'RESOLVED_VID_99')).toBe(true);

    // 1) Normal text with custom emoji stripped
    fakeChatEmitter.emit(
      'chat-update',
      new FakeAddChatItemAction(
        new FakeLiveChatTextMessage(
          {
            runs: [
              { text: 'Hola ' },
              { text: ':custom_id:', emoji: { is_custom: true } },
              { text: 'amigos' },
            ],
          },
          'N/A', // author name N/A
        ),
      ),
    );

    // 2) Text with only custom emojis: should be dropped
    fakeChatEmitter.emit(
      'chat-update',
      new FakeAddChatItemAction(
        new FakeLiveChatTextMessage({
          runs: [{ text: ':only_custom:', emoji: { isCustomEmoji: true } }],
        }),
      ),
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.text).toBe('Hola amigos');
    expect(events[0]?.authorName).toBe('Usuario'); // N/A replaced
    expect(events[0]?.authorId).toBe(''); // undefined authorId protected

    // 3) Malformed node without id should be ignored
    const noIdMsg = new FakeLiveChatTextMessage('sin id');
    (noIdMsg as { id?: string }).id = undefined;
    fakeChatEmitter.emit('chat-update', new FakeAddChatItemAction(noIdMsg));
    expect(events).toHaveLength(1);

    // 4) Author badge icon_type OWNER and VERIFIED must set isOwner/isVerified even if Author.is_creator is undefined
    const ownerMsg = new FakeLiveChatTextMessage('Mensaje del dueño', 'StreamerOwner', 'UC_owner');
    ownerMsg.id = 'msg-owner-1';
    (ownerMsg.author as any).badges = [
      { type: 'LiveChatAuthorBadge', icon_type: 'OWNER' },
      { type: 'LiveChatAuthorBadge', icon_type: 'VERIFIED' },
    ];
    fakeChatEmitter.emit('chat-update', new FakeAddChatItemAction(ownerMsg));
    expect(events).toHaveLength(2);
    expect(events[1]?.isOwner).toBe(true);
    expect(events[1]?.isVerified).toBe(true);

    await source.stop();
  });

  it('aborts hanging InnerTube connection immediately on stop()', async () => {
    const source = new InnerTubeSource({
      youtubeiLoader: () => new Promise(() => {}),
      connectTimeoutMs: 10_000,
    });

    const startPromise = source.start('dQw4w9WgXcQ', {
      onEvent: () => {},
      onStatus: () => {},
    });

    await source.stop();
    await expect(startPromise).resolves.toBeUndefined();
  });

  it('switches Top chat to LIVE_CHAT guarding duplicate start events, rejects VOD replays, enforces first-poll timeout, and emits moderation actions', async () => {
    // 1) Reject VOD replay (chat.is_replay === true) and non-live video (basic_info.is_live === false)
    const makeReplaySource = (infoObj: Record<string, unknown>) =>
      new InnerTubeSource({
        youtubeiLoader: async () =>
          ({
            Innertube: {
              create: async () => ({
                getInfo: async () => infoObj,
              }),
            },
            YTNodes: {},
          }) as any,
      });

    await expect(
      makeReplaySource({
        basic_info: { is_live: false, is_upcoming: false },
        getLiveChat: () => new EventEmitter(),
      }).start('dQw4w9WgXcQ', { onEvent: () => {}, onStatus: () => {} }),
    ).rejects.toThrow(FatalSourceError);

    await expect(
      makeReplaySource({
        basic_info: { is_live: true },
        livechat: { is_replay: true },
        getLiveChat: () =>
          Object.assign(new EventEmitter(), { is_replay: true, start() {}, stop() {} }),
      }).start('dQw4w9WgXcQ', { onEvent: () => {}, onStatus: () => {} }),
    ).rejects.toThrow(FatalSourceError);

    // 2) Apply LIVE_CHAT filter once, guard duplicate 'start', and map all 4 moderation actions + milestone
    const chatEmitter = new EventEmitter();
    const appliedFilters: string[] = [];

    class FakeMarkDeleted {
      target_item_id: string;
      constructor(id: string) {
        this.target_item_id = id;
      }
      is(t: unknown) {
        return t === FakeMarkDeleted;
      }
    }
    class FakeRemoveItem {
      target_item_id: string;
      constructor(id: string) {
        this.target_item_id = id;
      }
      is(t: unknown) {
        return t === FakeRemoveItem;
      }
    }
    class FakeMarkAuthorDeleted {
      external_channel_id: string;
      constructor(id: string) {
        this.external_channel_id = id;
      }
      is(t: unknown) {
        return t === FakeMarkAuthorDeleted;
      }
    }
    class FakeRemoveAuthor {
      external_channel_id: string;
      constructor(id: string) {
        this.external_channel_id = id;
      }
      is(t: unknown) {
        return t === FakeRemoveAuthor;
      }
    }
    class FakeMembershipItem {
      id = 'mem-ms-1';
      header_primary_text = { text: 'Miembro desde hace 6 meses' };
      header_subtext = { text: 'Nivel Oro' };
      message = { text: 'Gracias por los directos' };
      author = { id: 'UC_mem', name: '@Veterano' };
      timestamp = Date.now();
      is(t: unknown) {
        return t === FakeMembershipItem;
      }
    }
    class FakeAddAction {
      item: unknown;
      constructor(item: unknown) {
        this.item = item;
      }
      is(t: unknown) {
        return t === FakeAddAction;
      }
    }

    const fakeChat = Object.assign(chatEmitter, {
      is_replay: false,
      initial_info: {
        header: {
          view_selector: {
            sub_menu_items: [
              { selected: true, continuation: 'TOP_CONT' },
              { selected: false, continuation: 'LIVE_CONT' },
            ],
          },
        },
      },
      applyFilter(filter: string) {
        appliedFilters.push(filter);
      },
      start() {
        // Simulate initial Top Chat start + second start after LIVE_CHAT filter switch
        chatEmitter.emit('start', fakeChat.initial_info);
        chatEmitter.emit('start', fakeChat.initial_info);
      },
      stop() {},
    });

    const appliedLogLevels: number[] = [];
    const liveSource = new InnerTubeSource({
      youtubeiLoader: async () =>
        ({
          Log: {
            Level: { NONE: 0, ERROR: 1, WARNING: 2 },
            setLevel: (lvl: number) => {
              appliedLogLevels.push(lvl);
            },
          },
          Innertube: {
            create: async () => ({
              getInfo: async () => ({
                basic_info: { is_live: true },
                getLiveChat: () => fakeChat,
              }),
            }),
          },
          YTNodes: {
            AddChatItemAction: FakeAddAction,
            LiveChatTextMessage: class {},
            LiveChatPaidMessage: class {},
            LiveChatPaidSticker: class {},
            LiveChatMembershipItem: FakeMembershipItem,
            LiveChatSponsorshipsGiftPurchaseAnnouncement: class {},
            MarkChatItemAsDeletedAction: FakeMarkDeleted,
            RemoveChatItemAction: FakeRemoveItem,
            MarkChatItemsByAuthorAsDeletedAction: FakeMarkAuthorDeleted,
            RemoveChatItemByAuthorAction: FakeRemoveAuthor,
          },
        }) as any,
    });

    const statuses: SourceStatus[] = [];
    const events: ChatEvent[] = [];
    const moderations: ChatModerationEvent[] = [];

    await liveSource.start('dQw4w9WgXcQ', {
      onEvent: (e) => events.push(e),
      onStatus: (s) => statuses.push(s),
      onModeration: (m) => moderations.push(m),
    });

    expect(appliedLogLevels).toEqual([1]);
    expect(appliedFilters).toEqual(['LIVE_CHAT']);
    expect(statuses.filter((s) => s.state === 'connected')).toHaveLength(1);

    chatEmitter.emit('chat-update', new FakeMarkDeleted('msg-del-1'));
    chatEmitter.emit('chat-update', new FakeRemoveItem('msg-del-2'));
    chatEmitter.emit('chat-update', new FakeMarkAuthorDeleted('UC_bad_1'));
    chatEmitter.emit('chat-update', new FakeRemoveAuthor('UC_bad_2'));
    chatEmitter.emit('chat-update', new FakeAddAction(new FakeMembershipItem()));

    expect(moderations).toEqual([
      { kind: 'delete_message', messageId: 'msg-del-1' },
      { kind: 'delete_message', messageId: 'msg-del-2' },
      { kind: 'delete_author', authorId: 'UC_bad_1' },
      { kind: 'delete_author', authorId: 'UC_bad_2' },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: 'mem-ms-1',
      kind: 'membership',
      isMilestone: true,
      text: 'Miembro desde hace 6 meses: Gracias por los directos',
    });
    await liveSource.stop();

    // 3) First-poll timeout fires onError and stops hung chat if 'start' never arrives
    let hungStopped = false;
    const hungEmitter = new EventEmitter();
    const hungSource = new InnerTubeSource({
      firstPollTimeoutMs: 35,
      youtubeiLoader: async () =>
        ({
          Innertube: {
            create: async () => ({
              getInfo: async () => ({
                basic_info: { is_live: true },
                getLiveChat: () =>
                  Object.assign(hungEmitter, {
                    is_replay: false,
                    start() {},
                    stop() {
                      hungStopped = true;
                    },
                  }),
              }),
            }),
          },
          YTNodes: {},
        }) as any,
    });

    const timeoutErrors: Error[] = [];
    await hungSource.start('dQw4w9WgXcQ', {
      onEvent: () => {},
      onStatus: () => {},
      onError: (e) => timeoutErrors.push(e),
    });
    await expect.poll(() => timeoutErrors.length, { timeout: 500 }).toBe(1);
    expect(timeoutErrors[0]!.message).toMatch(/respuesta inicial/i);
    expect(hungStopped).toBe(true);
    await hungSource.stop();
  });

  it('replaces LiveChat smoothed_queue with SafeSmoothedQueue to eliminate TimeoutNaNWarning and suppress post-stop enqueues', async () => {
    const warnings: Error[] = [];
    const onWarning = (w: Error) => {
      warnings.push(w);
    };
    process.on('warning', onWarning);

    try {
      // 1) Direct SafeSmoothedQueue edge cases: empty group, 0ms delta bursts, multi-group batching, and running=false guard
      let running = true;
      let fixedNow = 1_700_000_000_000;
      const batches: unknown[][] = [];
      const queue = new SafeSmoothedQueue({
        isRunning: () => running,
        nowFn: () => fixedNow,
      });
      queue.callback = (actions) => {
        batches.push(actions);
      };

      // First batch (estimatedUpdateInterval is null) with empty array -> must still invoke callback([]) without NaN timer
      queue.enqueueActionGroup([]);
      await expect.poll(() => batches.length).toBe(1);
      expect(batches[0]).toEqual([]);
      expect(queue.next_update_id).toBeNull();

      // Same-millisecond burst (0ms delta -> estimated interval clamped >= 80ms) with multiple queued groups
      queue.enqueueActionGroup(['a1']);
      queue.enqueueActionGroup(['a2', 'a3']);
      await expect.poll(() => batches.flat().length, { timeout: 2_000 }).toBe(3);
      expect(batches.flat()).toEqual(['a1', 'a2', 'a3']);
      expect(queue.next_update_id).toBeNull();

      // Post-stop suppression: when running becomes false, late enqueues are ignored cleanly
      running = false;
      fixedNow += 100;
      queue.enqueueActionGroup(['late-zombie']);
      await new Promise((r) => setTimeout(r, 30));
      expect(batches.flat()).not.toContain('late-zombie');
      queue.clear();

      // 2) InnerTubeSource installs SafeSmoothedQueue onto chat before chat.start() and guards post-stop Node EventEmitter errors
      let originalCleared = false;
      const deliveredViaQueue: unknown[][] = [];
      const chatEmitter = new EventEmitter();
      const fakeChat: any = Object.assign(chatEmitter, {
        is_replay: false,
        running: false,
        smoothed_queue: {
          callback: (actions: unknown[]) => {
            deliveredViaQueue.push(actions);
          },
          clear: () => {
            originalCleared = true;
          },
          enqueueActionGroup: () => {
            throw new Error('Original buggy SmoothedQueue should have been replaced');
          },
        },
        start() {
          fakeChat.running = true;
          chatEmitter.emit('start', { header: { view_selector: { sub_menu_items: [] } } });
          // Poll 1: empty actions (triggers callback([]) which schedules next poll in real LiveChat)
          fakeChat.smoothed_queue.enqueueActionGroup([]);
        },
        stop() {
          fakeChat.running = false;
          fakeChat.smoothed_queue.clear();
        },
      });

      const source = new InnerTubeSource({
        youtubeiLoader: async () =>
          ({
            Innertube: {
              create: async () => ({
                getInfo: async () => ({
                  basic_info: { is_live: true },
                  getLiveChat: () => fakeChat,
                }),
              }),
            },
            YTNodes: {},
          }) as any,
      });

      await source.start('dQw4w9WgXcQ', {
        onEvent: () => {},
        onStatus: () => {},
      });

      expect(originalCleared).toBe(true);
      expect(fakeChat.smoothed_queue).toBeInstanceOf(SafeSmoothedQueue);
      await expect.poll(() => deliveredViaQueue.length, { timeout: 2_000 }).toBe(1);
      expect(deliveredViaQueue[0]).toEqual([]);

      // Poll 2: live action arrives after initial empty poll -> delivered cleanly without NaN timer
      fakeChat.smoothed_queue.enqueueActionGroup(['live-action-1']);
      await expect.poll(() => deliveredViaQueue.length, { timeout: 2_000 }).toBe(2);
      expect(deliveredViaQueue[1]).toEqual(['live-action-1']);

      await source.stop();
      // Late 'error' emitted on a Node EventEmitter liveChat after stop() must NOT throw unhandled error
      expect(() => chatEmitter.emit('error', new Error('late network error'))).not.toThrow();

      // Verify installSafeSmoothedQueue is idempotent and ignores chats without smoothed_queue
      expect(installSafeSmoothedQueue(fakeChat)).toBe(fakeChat.smoothed_queue);
      expect(installSafeSmoothedQueue(null)).toBeNull();
      expect(installSafeSmoothedQueue({})).toBeNull();

      // Re-entrant enqueue inside callback must not overwrite or leak timers
      let reentrantSeen = 0;
      const reentrantQueue = new SafeSmoothedQueue();
      reentrantQueue.callback = (actions) => {
        reentrantSeen += actions.length;
        if (reentrantSeen === 1) {
          reentrantQueue.enqueueActionGroup(['r2']);
        }
      };
      reentrantQueue.enqueueActionGroup(['r1']);
      await expect.poll(() => reentrantSeen, { timeout: 1_000 }).toBe(2);
      expect(reentrantQueue.next_update_id).toBeNull();
      reentrantQueue.clear();

      // Give Node warning delivery a tick to flush
      await new Promise((r) => setTimeout(r, 20));
      const nanWarnings = warnings.filter(
        (w) => w.name === 'TimeoutNaNWarning' || /NaN/i.test(w.message),
      );
      expect(nanWarnings).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('cancels an armed SafeSmoothedQueue timer when emitSmoothedActions() is invoked directly', async () => {
    let now = 1_000;
    const emitted: unknown[][] = [];
    const queue = new SafeSmoothedQueue({ nowFn: () => now });
    queue.callback = (actions) => {
      emitted.push(actions);
    };

    queue.enqueueActionGroup(['g1']);
    now += 60_000;
    queue.enqueueActionGroup(['g2']);
    queue.enqueueActionGroup(['g3']);
    // Direct call while the 0ms initial timer is still armed must cancel it so g2 is not drained prematurely
    queue.emitSmoothedActions();

    await new Promise((r) => setTimeout(r, 30));
    expect(emitted).toEqual([['g1']]);
    expect(queue.next_update_id).not.toBeNull();
    queue.clear();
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

    const duplicates: ChatEvent[] = [];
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
      onDuplicate: (ev) => duplicates.push(ev),
    });

    await new Promise((r) => setTimeout(r, 150));
    await hybrid.stop();

    expect(innertubeStarts).toBe(2);
    expect(received.map((m) => m.id)).toEqual(['shared-msg-1', 'grpc-msg-2']);
    expect(duplicates.map((m) => m.id)).toEqual(['shared-msg-1', 'shared-msg-1']);
    expect(states).toContain('grpc:connected');
  });

  it('starts directly in grpc mode when target is liveChatId in auto mode', async () => {
    let launchedProvider = '';
    const fakeGrpc: ChatSource = {
      name: 'grpc',
      async start(_t, cb) {
        launchedProvider = 'grpc';
        cb.onStatus({
          state: 'connected',
          activeProvider: 'grpc',
          target: _t,
          resolvedVideoId: null,
          message: 'connected',
          reconnectAttempts: 0,
          quotaUnitsUsed: 5,
        });
      },
      async stop() {},
    };

    const hybrid = new HybridChatSource({
      apiKey: 'test-key',
      grpcFactory: () => fakeGrpc,
    });

    const liveChatId = 'Cg0KC01PVkSUVklERU8xMjM0NTY3ODkw';
    await hybrid.start(liveChatId, 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });

    expect(launchedProvider).toBe('grpc');
    await hybrid.stop();
  });

  it('preserves resolvedVideoId when failing over to gRPC', async () => {
    let grpcTargetPassed = '';
    const fakeInnertube: ChatSource = {
      name: 'innertube',
      async start(target, cb) {
        cb.onStatus({
          state: 'connected',
          activeProvider: 'innertube',
          target,
          resolvedVideoId: 'RESOLVED_XYZ_11',
          message: 'Connected',
          reconnectAttempts: 0,
          quotaUnitsUsed: 0,
        });
        cb.onError?.(new Error('InnerTube dropped'));
      },
      async stop() {},
    };

    const fakeGrpc: ChatSource = {
      name: 'grpc',
      async start(target, cb) {
        grpcTargetPassed = target;
        cb.onStatus({
          state: 'connected',
          activeProvider: 'grpc',
          target,
          resolvedVideoId: target,
          message: 'Connected gRPC',
          reconnectAttempts: 0,
          quotaUnitsUsed: 5,
        });
      },
      async stop() {},
    };

    const hybrid = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 5,
      maxInnertubeFailures: 1,
      innertubeFactory: () => fakeInnertube,
      grpcFactory: () => fakeGrpc,
    });

    await hybrid.start('@SomeCreator', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });

    await new Promise((r) => setTimeout(r, 100));
    expect(grpcTargetPassed).toBe('RESOLVED_XYZ_11');
    await hybrid.stop();
  });

  it('halts retries immediately on FatalSourceError and sets state to error', async () => {
    let attempts = 0;
    const fakeInnertube: ChatSource = {
      name: 'innertube',
      async start(_t, cb) {
        attempts += 1;
        cb.onError?.(new FatalSourceError('Fatal stream error'));
      },
      async stop() {},
    };

    const hybrid = new HybridChatSource({
      apiKey: 'key',
      baseBackoffMs: 5,
      innertubeFactory: () => fakeInnertube,
    });

    const statuses: SourceStatus[] = [];
    await hybrid.start('dQw4w9WgXcQ', 'innertube', {
      onEvent: () => {},
      onStatus: (s) => statuses.push(s),
    });

    await new Promise((r) => setTimeout(r, 50));
    expect(attempts).toBe(1);
    expect(statuses.some((s) => s.state === 'error')).toBe(true);
    await hybrid.stop();
  });

  it('resets consecutiveFailures only after healthy duration or valid event', async () => {
    vi.useFakeTimers();
    let failureCount = 0;
    const cbHolder = { current: null as SourceCallbacks | null };

    const fakeInnertube: ChatSource = {
      name: 'innertube',
      async start(_t, cb) {
        cbHolder.current = cb;
        cb.onStatus({
          state: 'connected',
          activeProvider: 'innertube',
          target: _t,
          resolvedVideoId: _t,
          message: 'Connected',
          reconnectAttempts: failureCount,
          quotaUnitsUsed: 0,
        });
      },
      async stop() {},
    };

    const hybrid = new HybridChatSource({
      apiKey: 'key',
      healthyResetMs: 15_000,
      innertubeFactory: () => fakeInnertube,
    });

    await hybrid.start('dQw4w9WgXcQ', 'innertube', {
      onEvent: () => {},
      onStatus: (s) => {
        failureCount = s.reconnectAttempts;
      },
    });

    // Simulate an error
    cbHolder.current?.onError?.(new Error('transient error'));
    expect(hybrid.getStatus().reconnectAttempts).toBe(1);

    // Reconnected, but under 15s: failures still 1
    cbHolder.current?.onStatus({
      state: 'connected',
      activeProvider: 'innertube',
      target: 'dQw4w9WgXcQ',
      resolvedVideoId: 'dQw4w9WgXcQ',
      message: 'Reconnected',
      reconnectAttempts: 1,
      quotaUnitsUsed: 0,
    });
    expect(hybrid.getStatus().reconnectAttempts).toBe(1);

    // Fast-forward 16 seconds of healthy state
    vi.advanceTimersByTime(16_000);
    expect(hybrid.getStatus().reconnectAttempts).toBe(0);

    vi.useRealTimers();
    await hybrid.stop();
  });

  it('recovers to innertube after innertubeCooldownMs when in auto mode', async () => {
    vi.useFakeTimers();
    let innertubeStarts = 0;
    let grpcStarts = 0;

    const fakeInnertube: ChatSource = {
      name: 'innertube',
      async start(_t, cb) {
        innertubeStarts += 1;
        cb.onError?.(new Error('fail'));
      },
      async stop() {},
    };

    const fakeGrpc: ChatSource = {
      name: 'grpc',
      async start(_t, cb) {
        grpcStarts += 1;
        cb.onStatus({
          state: 'connected',
          activeProvider: 'grpc',
          target: _t,
          resolvedVideoId: _t,
          message: 'connected',
          reconnectAttempts: 0,
          quotaUnitsUsed: 5,
        });
      },
      async stop() {},
    };

    const hybrid = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 1,
      maxInnertubeFailures: 1,
      innertubeCooldownMs: 5_000,
      innertubeFactory: () => fakeInnertube,
      grpcFactory: () => fakeGrpc,
    });

    await hybrid.start('dQw4w9WgXcQ', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });

    // First innertube attempt fails -> switches to grpc
    expect(innertubeStarts).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(grpcStarts).toBe(1);

    // Advance past cooldown
    await vi.advanceTimersByTimeAsync(6_000);
    expect(innertubeStarts).toBe(2);

    vi.useRealTimers();
    await hybrid.stop();
  });

  it('counts synchronous error+end callbacks once and resets stale resolvedVideoId on target switch', async () => {
    const errors: Error[] = [];
    const cbHolder = { current: null as SourceCallbacks | null };
    let firstStopDelayMs = 0;

    const fakeInnertube: ChatSource = {
      name: 'innertube',
      async start(target, cb) {
        cbHolder.current = cb;
        if (target === 'dQw4w9WgXcQ') {
          cb.onStatus({
            state: 'connected',
            activeProvider: 'innertube',
            target,
            resolvedVideoId: target,
            message: 'ok',
            reconnectAttempts: 0,
            quotaUnitsUsed: 0,
          });
        } else {
          cb.onStatus({
            state: 'connecting',
            activeProvider: 'innertube',
            target,
            resolvedVideoId: null,
            message: 'resolving',
            reconnectAttempts: 0,
            quotaUnitsUsed: 0,
          });
        }
      },
      async stop() {
        if (firstStopDelayMs > 0) {
          await new Promise((r) => setTimeout(r, firstStopDelayMs));
        }
      },
    };

    const hybrid = new HybridChatSource({
      apiKey: 'key',
      maxInnertubeFailures: 2,
      baseBackoffMs: 500,
      innertubeFactory: () => fakeInnertube,
    });

    await hybrid.start('dQw4w9WgXcQ', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
      onError: (err) => errors.push(err),
    });
    expect(hybrid.getStatus().resolvedVideoId).toBe('dQw4w9WgXcQ');

    // Simulate LiveChat emitting error + end synchronously during stop()
    firstStopDelayMs = 20;
    cbHolder.current?.onError?.(new FatalSourceError('Chat deshabilitado'));
    cbHolder.current?.onError?.(new Error('Finalizó el directo'));
    await new Promise((r) => setTimeout(r, 40));

    expect(errors).toHaveLength(1);
    expect(hybrid.getStatus().reconnectAttempts).toBe(1);
    expect(hybrid.getStatus().state).toBe('error');

    // Switching to an unresolved handle clears stale resolvedVideoId
    firstStopDelayMs = 0;
    await hybrid.start('@NewHandle', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });
    expect(hybrid.getStatus().resolvedVideoId).toBeNull();
    await hybrid.stop();
  });

  it('does NOT fall back to gRPC on unresolved @handle errors and clears old reconnectTimer on recovery', async () => {
    vi.useFakeTimers();
    let innertubeStarts = 0;
    let grpcStarts = 0;

    const unresolvedHandleInnertube: ChatSource = {
      name: 'innertube',
      async start(_t, cb) {
        innertubeStarts += 1;
        cb.onError?.(new Error('Canal aún no inicia transmisión'));
      },
      async stop() {},
    };

    const hybridUnresolved = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 20,
      maxBackoffMs: 40,
      maxInnertubeFailures: 1,
      innertubeFactory: () => unresolvedHandleInnertube,
      grpcFactory: () => ({
        name: 'grpc',
        async start() {
          grpcStarts += 1;
        },
        async stop() {},
      }),
    });

    await hybridUnresolved.start('@UnresolvedLive', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(grpcStarts).toBe(0);
    expect(innertubeStarts).toBeGreaterThanOrEqual(2);
    expect(hybridUnresolved.getStatus().state).toBe('reconnecting');
    await hybridUnresolved.stop();

    // Verify recovery cancels a pending grpc reconnectTimer
    let recoverInnertubeStarts = 0;
    let recoverGrpcStarts = 0;
    let innertubeShouldFail = true;

    const hybridRecovery = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 5_000,
      maxBackoffMs: 10_000,
      maxInnertubeFailures: 1,
      innertubeCooldownMs: 2_000,
      innertubeFactory: () => ({
        name: 'innertube',
        async start(t, cb) {
          recoverInnertubeStarts += 1;
          if (innertubeShouldFail) {
            cb.onError?.(new Error('Temporary 429'));
          } else {
            cb.onStatus({
              state: 'connected',
              activeProvider: 'innertube',
              target: t,
              resolvedVideoId: t,
              message: 'Recovered',
              reconnectAttempts: 0,
              quotaUnitsUsed: 0,
            });
          }
        },
        async stop() {},
      }),
      grpcFactory: () => ({
        name: 'grpc',
        async start(_t, cb) {
          recoverGrpcStarts += 1;
          // gRPC fails and schedules a 5_000ms reconnectTimer
          cb.onError?.(new Error('Transient gRPC error'));
        },
        async stop() {},
      }),
    });

    await hybridRecovery.start('dQw4w9WgXcQ', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(recoverGrpcStarts).toBe(1);

    // At 2_000ms recovery fires and switches back to healthy innertube;
    // the 5_000ms grpc reconnectTimer must be cleared and never clobber innertube!
    innertubeShouldFail = false;
    await vi.advanceTimersByTimeAsync(7_000);
    expect(recoverInnertubeStarts).toBe(2);
    expect(recoverGrpcStarts).toBe(1);
    expect(hybridRecovery.getStatus().activeProvider).toBe('innertube');
    expect(hybridRecovery.getStatus().state).toBe('connected');

    vi.useRealTimers();
    await hybridRecovery.stop();
  });

  it('clears innertubeRecoveryTimer when gRPC fails with FatalSourceError in auto mode', async () => {
    vi.useFakeTimers();
    let innertubeStarts = 0;
    let grpcStarts = 0;

    const hybrid = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 10,
      maxInnertubeFailures: 1,
      innertubeCooldownMs: 2_000,
      innertubeFactory: () => ({
        name: 'innertube',
        async start(_t, cb) {
          innertubeStarts += 1;
          cb.onError?.(new Error('429'));
        },
        async stop() {},
      }),
      grpcFactory: () => ({
        name: 'grpc',
        async start(_t, cb) {
          grpcStarts += 1;
          cb.onError?.(new FatalSourceError('Quota exhausted'));
        },
        async stop() {},
      }),
    });

    await hybrid.start('dQw4w9WgXcQ', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(innertubeStarts).toBe(1);
    expect(grpcStarts).toBe(1);
    expect(hybrid.getStatus().state).toBe('error');

    // Advancing past innertubeCooldownMs must NOT re-trigger InnerTube after a fatal gRPC error
    await vi.advanceTimersByTimeAsync(5_000);
    expect(innertubeStarts).toBe(1);
    expect(hybrid.getStatus().state).toBe('error');

    vi.useRealTimers();
    await hybrid.stop();
  });

  it('clears innertubeRecoveryTimer on natural disconnected status (offline_at) and resets seenIds when switching targets or restarting mock', async () => {
    vi.useFakeTimers();
    let innertubeStarts = 0;
    let grpcStarts = 0;
    let grpcCb: SourceCallbacks | null = null;

    const hybrid = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 10,
      maxInnertubeFailures: 1,
      innertubeCooldownMs: 2_000,
      innertubeFactory: () => ({
        name: 'innertube',
        async start(_t, cb) {
          innertubeStarts += 1;
          cb.onError?.(new Error('429'));
        },
        async stop() {},
      }),
      grpcFactory: () => ({
        name: 'grpc',
        async start(t, cb) {
          grpcStarts += 1;
          grpcCb = cb;
          cb.onStatus({
            state: 'connected',
            activeProvider: 'grpc',
            target: t,
            resolvedVideoId: t,
            message: 'gRPC conectado',
            reconnectAttempts: 0,
            quotaUnitsUsed: 5,
          });
        },
        async stop() {},
      }),
    });

    await hybrid.start('dQw4w9WgXcQ', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(grpcStarts).toBe(1);

    // Broadcast ends naturally (offline_at -> disconnected)
    grpcCb!.onStatus({
      state: 'disconnected',
      activeProvider: 'grpc',
      target: 'dQw4w9WgXcQ',
      resolvedVideoId: 'dQw4w9WgXcQ',
      message: 'Transmisión finalizada',
      reconnectAttempts: 0,
      quotaUnitsUsed: 5,
    });

    // Advancing past innertubeCooldownMs must NOT resurrect InnerTube on an ended stream
    await vi.advanceTimersByTimeAsync(5_000);
    expect(innertubeStarts).toBe(1);
    expect(hybrid.getStatus().state).toBe('disconnected');

    vi.useRealTimers();

    // Restarting mock mode must clear seenIds so fresh mock-msg-1 is delivered instead of deduplicated
    const receivedMock: string[] = [];
    const mockHybrid = new HybridChatSource({
      mockFactory: () => ({
        name: 'mock',
        async start(_t, cb) {
          cb.onEvent({
            id: 'mock-msg-1',
            source: 'mock',
            kind: 'text',
            priority: 'normal',
            authorId: 'UC_1',
            authorName: 'Tester',
            isOwner: false,
            isModerator: false,
            isMember: false,
            isVerified: false,
            text: 'Hola mock',
            publishedAt: new Date().toISOString(),
          });
        },
        async stop() {},
      }),
    });
    await mockHybrid.start('mock', 'mock', {
      onEvent: (e) => receivedMock.push(e.id),
      onStatus: () => {},
    });
    await mockHybrid.start('mock', 'mock', {
      onEvent: (e) => receivedMock.push(e.id),
      onStatus: () => {},
    });
    expect(receivedMock).toEqual(['mock-msg-1', 'mock-msg-1']);
    await mockHybrid.stop();
    await hybrid.stop();
  });

  it('probes InnerTube in background without killing healthy gRPC when InnerTube stays down, backs off, preserves cumulative quota, and forwards moderation', async () => {
    vi.useFakeTimers();
    let innertubeStarts = 0;
    let innertubeShouldFail = true;
    let grpcStarts = 0;
    let grpcStops = 0;
    let grpcCb: SourceCallbacks | null = null;
    const moderations: ChatModerationEvent[] = [];

    const hybrid = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 10,
      maxInnertubeFailures: 1,
      innertubeCooldownMs: 2_000,
      maxInnertubeCooldownMs: 16_000,
      innertubeFactory: () => ({
        name: 'innertube',
        async start(t, cb) {
          innertubeStarts += 1;
          if (innertubeShouldFail) {
            cb.onError?.(new Error('InnerTube still 429'));
          } else {
            cb.onStatus({
              state: 'connected',
              activeProvider: 'innertube',
              target: t,
              resolvedVideoId: t,
              message: 'InnerTube back online',
              reconnectAttempts: 0,
              quotaUnitsUsed: 0,
            });
          }
        },
        async stop() {},
      }),
      grpcFactory: () => ({
        name: 'grpc',
        async start(t, cb) {
          grpcStarts += 1;
          grpcCb = cb;
          cb.onStatus({
            state: 'connected',
            activeProvider: 'grpc',
            target: t,
            resolvedVideoId: t,
            message: 'gRPC conectado',
            reconnectAttempts: 0,
            quotaUnitsUsed: 6,
          });
        },
        async stop() {
          grpcStops += 1;
        },
      }),
    });

    const received: ChatEvent[] = [];
    await hybrid.start('dQw4w9WgXcQ', 'auto', {
      onEvent: (e) => received.push(e),
      onStatus: () => {},
      onModeration: (m) => moderations.push(m),
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(grpcStarts).toBe(1);
    expect(hybrid.getStatus().quotaUnitsUsed).toBe(6);

    // Simulate gRPC EOF continuation adding +5 quota -> cumulative becomes 11
    grpcCb!.onStatus({
      state: 'connected',
      activeProvider: 'grpc',
      target: 'dQw4w9WgXcQ',
      resolvedVideoId: 'dQw4w9WgXcQ',
      message: 'gRPC EOF continued',
      reconnectAttempts: 0,
      quotaUnitsUsed: 11,
    });
    expect(hybrid.getStatus().quotaUnitsUsed).toBe(11);

    // Moderation forwarded & deleted message ID added to seenIds
    grpcCb!.onModeration?.({ kind: 'delete_message', messageId: 'deleted-before-failover' });
    expect(moderations).toEqual([{ kind: 'delete_message', messageId: 'deleted-before-failover' }]);

    // First cooldown (2_000ms): shadow probe runs, InnerTube fails -> gRPC MUST NOT be stopped or restarted!
    await vi.advanceTimersByTimeAsync(2_100);
    expect(innertubeStarts).toBe(2);
    expect(grpcStarts).toBe(1);
    expect(grpcStops).toBe(0);
    expect(hybrid.getStatus().activeProvider).toBe('grpc');
    expect(hybrid.getStatus().state).toBe('connected');
    expect(hybrid.getStatus().quotaUnitsUsed).toBe(11);

    // Backoff doubled to 4_000ms: advancing 2_500ms must NOT probe yet
    await vi.advanceTimersByTimeAsync(2_500);
    expect(innertubeStarts).toBe(2);

    // Now InnerTube recovers; advancing another 2_000ms triggers probe #2 which connects and swaps cleanly
    innertubeShouldFail = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(innertubeStarts).toBe(3);
    expect(grpcStops).toBe(1);
    expect(hybrid.getStatus().activeProvider).toBe('innertube');
    expect(hybrid.getStatus().state).toBe('connected');
    // Cumulative quota must NEVER be wiped back to 0 when returning to InnerTube!
    expect(hybrid.getStatus().quotaUnitsUsed).toBe(11);

    vi.useRealTimers();
    await hybrid.stop();
  });

  it('prevents an in-flight background InnerTube probe from promoting after gRPC ends naturally (disconnected)', async () => {
    vi.useFakeTimers();
    let grpcCb: SourceCallbacks | null = null;
    let probeCb: SourceCallbacks | null = null;
    let innertubeAttempt = 0;

    const hybrid = new HybridChatSource({
      apiKey: 'test-key',
      baseBackoffMs: 10,
      maxInnertubeFailures: 1,
      innertubeCooldownMs: 1_000,
      innertubeFactory: () => ({
        name: 'innertube',
        async start(_t, cb) {
          innertubeAttempt += 1;
          if (innertubeAttempt === 1) {
            cb.onError?.(new Error('Initial 429'));
          } else {
            probeCb = cb;
          }
        },
        async stop() {},
      }),
      grpcFactory: () => ({
        name: 'grpc',
        async start(t, cb) {
          grpcCb = cb;
          cb.onStatus({
            state: 'connected',
            activeProvider: 'grpc',
            target: t,
            resolvedVideoId: t,
            message: 'gRPC conectado',
            reconnectAttempts: 0,
            quotaUnitsUsed: 5,
          });
        },
        async stop() {},
      }),
    });

    await hybrid.start('dQw4w9WgXcQ', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(hybrid.getStatus().activeProvider).toBe('grpc');

    // Trigger shadow probe (leaves probeCb pending in flight)
    await vi.advanceTimersByTimeAsync(1_050);
    expect(probeCb).not.toBeNull();

    // Stream ends naturally on gRPC (CHAT_ENDED_EVENT / offline_at -> disconnected)
    grpcCb!.onStatus({
      state: 'disconnected',
      activeProvider: 'grpc',
      target: 'dQw4w9WgXcQ',
      resolvedVideoId: 'dQw4w9WgXcQ',
      message: 'Chat en vivo finalizado por la transmisión (CHAT_ENDED_EVENT)',
      reconnectAttempts: 0,
      quotaUnitsUsed: 5,
    });
    expect(hybrid.getStatus().state).toBe('disconnected');

    // Stale probe fires 'connected' late -> MUST be ignored and NEVER resurrect the ended stream
    probeCb!.onStatus({
      state: 'connected',
      activeProvider: 'innertube',
      target: 'dQw4w9WgXcQ',
      resolvedVideoId: 'dQw4w9WgXcQ',
      message: 'Stale probe connected',
      reconnectAttempts: 0,
      quotaUnitsUsed: 0,
    });
    expect(hybrid.getStatus().state).toBe('disconnected');
    expect(hybrid.getStatus().activeProvider).toBe('grpc');

    vi.useRealTimers();
    await hybrid.stop();
  });

  it('retries @handle and /channel/ targets when resolving to a replay or ended broadcast without gRPC fallback, while keeping FatalSourceError for fixed videoId targets', async () => {
    // 1) Direct InnerTubeSource checks: @handle and /channel/ throw retryable Error (not FatalSourceError), while fixed videoId keeps FatalSourceError
    const makeSourceForMeta = (infoObj: Record<string, unknown>) =>
      new InnerTubeSource({
        youtubeiLoader: async () =>
          ({
            Innertube: {
              create: async () => ({
                resolveURL: async () => ({ payload: { videoId: 'ENDED_VOD_11' } }),
                getInfo: async () => infoObj,
              }),
            },
            YTNodes: {},
          }) as any,
      });

    const cases: Array<{ label: string; infoObj: Record<string, unknown> }> = [
      {
        label: 'non-live ended broadcast',
        infoObj: {
          basic_info: { is_live: false, is_upcoming: false },
          getLiveChat: () => new EventEmitter(),
        },
      },
      {
        label: 'info.livechat.is_replay',
        infoObj: {
          basic_info: { is_live: true },
          livechat: { is_replay: true },
          getLiveChat: () =>
            Object.assign(new EventEmitter(), { is_replay: false, start() {}, stop() {} }),
        },
      },
      {
        label: 'chat.is_replay',
        infoObj: {
          basic_info: { is_live: true },
          livechat: { is_replay: false },
          getLiveChat: () =>
            Object.assign(new EventEmitter(), { is_replay: true, start() {}, stop() {} }),
        },
      },
    ];

    for (const testCase of cases) {
      for (const dynamicTarget of ['@TransientChannel', 'UC12345678901234567890']) {
        const statuses: SourceStatus[] = [];
        let caught: unknown = null;
        try {
          await makeSourceForMeta(testCase.infoObj).start(dynamicTarget, {
            onEvent: () => {},
            onStatus: (s) => statuses.push(s),
          });
        } catch (err) {
          caught = err;
        }
        expect(caught, `${dynamicTarget} / ${testCase.label}`).toBeInstanceOf(Error);
        expect(isFatalSourceError(caught), `${dynamicTarget} / ${testCase.label}`).toBe(false);
        expect(statuses.some((s) => s.resolvedVideoId === 'ENDED_VOD_11')).toBe(false);
      }

      let fixedCaught: unknown = null;
      try {
        await makeSourceForMeta(testCase.infoObj).start('dQw4w9WgXcQ', {
          onEvent: () => {},
          onStatus: () => {},
        });
      } catch (err) {
        fixedCaught = err;
      }
      expect(isFatalSourceError(fixedCaught), `fixed videoId / ${testCase.label}`).toBe(true);
    }

    // 2) Full HybridChatSource integration in auto mode WITH YOUTUBE_API_KEY:
    //    @handle transiently resolves to ended VOD (attempt 1) and replay (attempt 2), then goes live (attempt 3).
    //    HybridChatSource must retry InnerTube with backoff, never enter fatal 'error', and never fall back to gRPC with ended videoIds!
    vi.useFakeTimers();
    let attempt = 0;
    let grpcStarts = 0;
    const liveChatEmitter = new EventEmitter();

    const hybrid = new HybridChatSource({
      apiKey: 'configured-api-key',
      baseBackoffMs: 25,
      maxBackoffMs: 100,
      maxInnertubeFailures: 1,
      innertubeFactory: () =>
        new InnerTubeSource({
          youtubeiLoader: async () =>
            ({
              Innertube: {
                create: async () => ({
                  resolveURL: async () => {
                    attempt += 1;
                    if (attempt === 1) return { payload: { videoId: 'OLD_ENDED_1' } };
                    if (attempt === 2) return { payload: { videoId: 'OLD_REPLAY2' } };
                    return { payload: { videoId: 'FRESH_LIVE3' } };
                  },
                  getInfo: async (vid: string) => {
                    if (vid === 'OLD_ENDED_1') {
                      return {
                        basic_info: { is_live: false, is_upcoming: false },
                        getLiveChat: () => new EventEmitter(),
                      };
                    }
                    if (vid === 'OLD_REPLAY2') {
                      return {
                        basic_info: { is_live: true },
                        livechat: { is_replay: true },
                        getLiveChat: () => new EventEmitter(),
                      };
                    }
                    return {
                      basic_info: { is_live: true },
                      livechat: { is_replay: false },
                      getLiveChat: () =>
                        Object.assign(liveChatEmitter, {
                          is_replay: false,
                          start: () => liveChatEmitter.emit('start'),
                          stop: () => {},
                        }),
                    };
                  },
                }),
              },
              YTNodes: {},
            }) as any,
        }),
      grpcFactory: () => ({
        name: 'grpc',
        async start() {
          grpcStarts += 1;
        },
        async stop() {},
      }),
    });

    const observedStates: string[] = [];
    await hybrid.start('@SoonLiveChannel', 'auto', {
      onEvent: () => {},
      onStatus: (s) => observedStates.push(s.state),
    });

    expect(attempt).toBe(1);
    expect(hybrid.getStatus().state).toBe('reconnecting');
    expect(grpcStarts).toBe(0);

    await vi.advanceTimersByTimeAsync(200);

    expect(attempt).toBe(3);
    expect(grpcStarts).toBe(0);
    expect(observedStates).not.toContain('error');
    expect(hybrid.getStatus().state).toBe('connected');
    expect(hybrid.getStatus().resolvedVideoId).toBe('FRESH_LIVE3');

    vi.useRealTimers();
    await hybrid.stop();
  });

  it('recovers dynamic @handle targets after a previously live broadcast ends (clears stale resolvedVideoId and recovers from NoActiveLiveChatError), while keeping gRPC fallback for live outages and fatal error for fixed videoId', async () => {
    vi.useFakeTimers();

    // Case A: maxInnertubeFailures=2 — Broadcast #1 (OLD_LIVE_11) ends, reconnect hits ended/replay/offline,
    // stale lastResolvedVideoId is cleared, 0 gRPC fallback calls are made, and Broadcast #2 (NEW_LIVE_22) connects.
    let phaseA: 'live1' | 'ended1' | 'offline' | 'live2' = 'live1';
    const chat1A = new EventEmitter();
    const chat2A = new EventEmitter();
    let grpcStartsA = 0;

    const hybridA = new HybridChatSource({
      apiKey: 'configured-api-key',
      baseBackoffMs: 25,
      maxBackoffMs: 50,
      maxInnertubeFailures: 2,
      innertubeFactory: () =>
        new InnerTubeSource({
          youtubeiLoader: async () =>
            ({
              Innertube: {
                create: async () => ({
                  resolveURL: async () => {
                    if (phaseA === 'live1' || phaseA === 'ended1') {
                      return { payload: { videoId: 'OLD_LIVE_11' } };
                    }
                    if (phaseA === 'offline') {
                      return { payload: {} };
                    }
                    return { payload: { videoId: 'NEW_LIVE_22' } };
                  },
                  getInfo: async (vid: string) => {
                    if (vid === 'OLD_LIVE_11' && phaseA === 'live1') {
                      return {
                        basic_info: { is_live: true },
                        livechat: { is_replay: false },
                        getLiveChat: () =>
                          Object.assign(chat1A, {
                            is_replay: false,
                            start: () => chat1A.emit('start'),
                            stop: () => {},
                          }),
                      };
                    }
                    if (vid === 'OLD_LIVE_11' && phaseA === 'ended1') {
                      return {
                        basic_info: { is_live: false, is_upcoming: false },
                        getLiveChat: () => new EventEmitter(),
                      };
                    }
                    return {
                      basic_info: { is_live: true },
                      livechat: { is_replay: false },
                      getLiveChat: () =>
                        Object.assign(chat2A, {
                          is_replay: false,
                          start: () => chat2A.emit('start'),
                          stop: () => {},
                        }),
                    };
                  },
                }),
              },
              YTNodes: {},
            }) as any,
        }),
      grpcFactory: (key) =>
        new GrpcOfficialSource({
          apiKey: key,
          fetchFn: async () => {
            grpcStartsA += 1;
            return new Response(JSON.stringify({ items: [{ liveStreamingDetails: {} }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        }),
    });

    const statesA: string[] = [];
    await hybridA.start('@PartTwoChannel', 'auto', {
      onEvent: () => {},
      onStatus: (s) => statesA.push(s.state),
    });
    expect(hybridA.getStatus().state).toBe('connected');
    expect(hybridA.getStatus().resolvedVideoId).toBe('OLD_LIVE_11');

    // Broadcast #1 ends -> InnerTube reconnects while channel still resolves to ended OLD_LIVE_11
    phaseA = 'ended1';
    chat1A.emit('end');
    await vi.advanceTimersByTimeAsync(150);

    expect(grpcStartsA).toBe(0);
    expect(statesA).not.toContain('error');
    expect(hybridA.getStatus().state).toBe('reconnecting');
    expect(hybridA.getStatus().resolvedVideoId).toBeNull();

    // Channel goes completely offline briefly, then Broadcast #2 starts
    phaseA = 'offline';
    await vi.advanceTimersByTimeAsync(100);
    expect(grpcStartsA).toBe(0);
    expect(hybridA.getStatus().state).toBe('reconnecting');

    phaseA = 'live2';
    await vi.advanceTimersByTimeAsync(100);
    expect(grpcStartsA).toBe(0);
    expect(statesA).not.toContain('error');
    expect(hybridA.getStatus().state).toBe('connected');
    expect(hybridA.getStatus().resolvedVideoId).toBe('NEW_LIVE_22');
    await hybridA.stop();

    // Case B: maxInnertubeFailures=1 — Broadcast #1 ends -> immediate gRPC fallback hits NoActiveLiveChatError.
    // HybridChatSource must recover back to InnerTube retries instead of dying permanently in 'error'.
    let phaseB: 'live1' | 'live2' = 'live1';
    const chat1B = new EventEmitter();
    const chat2B = new EventEmitter();
    let grpcCallsB = 0;

    const hybridB = new HybridChatSource({
      apiKey: 'configured-api-key',
      baseBackoffMs: 25,
      maxBackoffMs: 50,
      maxInnertubeFailures: 1,
      innertubeFactory: () =>
        new InnerTubeSource({
          youtubeiLoader: async () =>
            ({
              Innertube: {
                create: async () => ({
                  resolveURL: async () => ({
                    payload: { videoId: phaseB === 'live1' ? 'OLD_LIVE_33' : 'NEW_LIVE_44' },
                  }),
                  getInfo: async (vid: string) => ({
                    basic_info: { is_live: true },
                    livechat: { is_replay: false },
                    getLiveChat: () =>
                      Object.assign(vid === 'OLD_LIVE_33' ? chat1B : chat2B, {
                        is_replay: false,
                        start: () => (vid === 'OLD_LIVE_33' ? chat1B : chat2B).emit('start'),
                        stop: () => {},
                      }),
                  }),
                }),
              },
              YTNodes: {},
            }) as any,
        }),
      grpcFactory: (key) =>
        new GrpcOfficialSource({
          apiKey: key,
          fetchFn: async () => {
            grpcCallsB += 1;
            return new Response(JSON.stringify({ items: [{ liveStreamingDetails: {} }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        }),
    });

    const statesB: string[] = [];
    await hybridB.start('UC12345678901234567890', 'auto', {
      onEvent: () => {},
      onStatus: (s) => statesB.push(s.state),
    });
    expect(hybridB.getStatus().resolvedVideoId).toBe('OLD_LIVE_33');

    phaseB = 'live2';
    chat1B.emit('end');
    await vi.advanceTimersByTimeAsync(250);

    expect(grpcCallsB).toBe(1);
    expect(statesB).not.toContain('error');
    expect(hybridB.getStatus().state).toBe('connected');
    expect(hybridB.getStatus().activeProvider).toBe('innertube');
    expect(hybridB.getStatus().resolvedVideoId).toBe('NEW_LIVE_44');
    await hybridB.stop();

    // Case C: @handle IS still live (LIVE_55), InnerTube hits generic HTTP 429 error -> gRPC fallback STILL runs on LIVE_55
    let grpcTargetC = '';
    const chatC = new EventEmitter();
    let innertubeAttemptC = 0;

    const hybridC = new HybridChatSource({
      apiKey: 'configured-api-key',
      baseBackoffMs: 20,
      maxInnertubeFailures: 2,
      innertubeFactory: () => ({
        name: 'innertube',
        async start(_t, cb) {
          innertubeAttemptC += 1;
          if (innertubeAttemptC === 1) {
            cb.onStatus({
              state: 'connected',
              activeProvider: 'innertube',
              target: '@LiveOutageChannel',
              resolvedVideoId: 'LIVE_OUT_55',
              message: 'Conectado',
              reconnectAttempts: 0,
              quotaUnitsUsed: 0,
            });
            chatC.once('fail', () => cb.onError?.(new Error('HTTP 429 rate limited')));
            return;
          }
          throw new Error('HTTP 429 rate limited');
        },
        async stop() {},
      }),
      grpcFactory: () => ({
        name: 'grpc',
        async start(t, cb) {
          grpcTargetC = t;
          cb.onStatus({
            state: 'connected',
            activeProvider: 'grpc',
            target: t,
            resolvedVideoId: t,
            message: 'Fallback activo',
            reconnectAttempts: 0,
            quotaUnitsUsed: 5,
          });
        },
        async stop() {},
      }),
    });

    await hybridC.start('@LiveOutageChannel', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });
    chatC.emit('fail');
    await vi.advanceTimersByTimeAsync(150);
    expect(grpcTargetC).toBe('LIVE_OUT_55');
    expect(hybridC.getStatus().activeProvider).toBe('grpc');
    expect(hybridC.getStatus().state).toBe('connected');
    await hybridC.stop();

    // Case D: fixed videoId hitting NoActiveLiveChatError in gRPC STILL enters permanent 'error'
    const hybridFixed = new HybridChatSource({
      apiKey: 'configured-api-key',
      baseBackoffMs: 20,
      maxInnertubeFailures: 1,
      innertubeCooldownMs: 100,
      innertubeFactory: () => ({
        name: 'innertube',
        async start() {
          throw new Error('Temporary 429');
        },
        async stop() {},
      }),
      grpcFactory: (key) =>
        new GrpcOfficialSource({
          apiKey: key,
          fetchFn: async () =>
            new Response(JSON.stringify({ items: [{ liveStreamingDetails: {} }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        }),
    });

    await hybridFixed.start('dQw4w9WgXcQ', 'auto', {
      onEvent: () => {},
      onStatus: () => {},
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(hybridFixed.getStatus().state).toBe('error');

    vi.useRealTimers();
    await hybridFixed.stop();
  });
});
