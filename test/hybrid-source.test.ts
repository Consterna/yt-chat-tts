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
  resetYoutubeiCache,
} from '../src/sources/innertube-source.js';
import {
  extractYouTubeTarget,
  FatalSourceError,
  isFatalSourceError,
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
});
