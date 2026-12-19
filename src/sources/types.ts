import type { ChatEvent, ChatPriority, ChatSourceName, SourceStatus } from '../shared/schemas.js';

export type ChatModerationEvent =
  | { kind: 'delete_message'; messageId: string }
  | { kind: 'delete_author'; authorId: string; authorName?: string };

export interface SourceCallbacks {
  onEvent: (event: ChatEvent) => void;
  onStatus: (status: SourceStatus) => void;
  onError?: (error: Error) => void;
  onDuplicate?: (event: ChatEvent) => void;
  onModeration?: (moderation: ChatModerationEvent) => void;
}

export interface ChatSource {
  readonly name: ChatSourceName;
  start(target: string, callbacks: SourceCallbacks): Promise<void>;
  stop(): Promise<void>;
}

export type ParsedYouTubeTarget =
  | { kind: 'videoId'; videoId: string; normalized: string }
  | { kind: 'handle'; handle: string; liveUrl: string }
  | { kind: 'channel'; channelId: string; liveUrl: string }
  | { kind: 'liveChatId'; liveChatId: string };

export class FatalSourceError extends Error {
  readonly isFatal = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FatalSourceError';
  }
}

export function isFatalSourceError(err: unknown): boolean {
  if (err instanceof FatalSourceError) {
    return true;
  }
  if (
    err &&
    typeof err === 'object' &&
    'isFatal' in err &&
    (err as { isFatal: unknown }).isFatal === true
  ) {
    return true;
  }
  return false;
}

export class ChannelOfflineError extends Error {
  readonly isChannelOffline = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ChannelOfflineError';
  }
}

export function isChannelOfflineError(err: unknown): boolean {
  if (err instanceof ChannelOfflineError) {
    return true;
  }
  return Boolean(
    err &&
    typeof err === 'object' &&
    'isChannelOffline' in err &&
    (err as { isChannelOffline: unknown }).isChannelOffline === true,
  );
}

export class NoActiveLiveChatError extends FatalSourceError {
  readonly isNoActiveLiveChat = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NoActiveLiveChatError';
  }
}

export function isNoActiveLiveChatError(err: unknown): boolean {
  if (err instanceof NoActiveLiveChatError) {
    return true;
  }
  return Boolean(
    err &&
    typeof err === 'object' &&
    'isNoActiveLiveChat' in err &&
    (err as { isNoActiveLiveChat: unknown }).isNoActiveLiveChat === true,
  );
}

const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const HANDLE_REGEX = /^@[a-zA-Z0-9._-]{3,50}$/;
const CHANNEL_ID_REGEX = /^UC[a-zA-Z0-9_-]{10,}$/;

/**
 * Normalizes a YouTube live stream input (11-char video ID, URL, channel ID, or `@handle`).
 */
export function extractYouTubeTarget(rawInput: string): ParsedYouTubeTarget | null {
  const input = rawInput.trim();
  if (!input) {
    return null;
  }

  if (VIDEO_ID_REGEX.test(input)) {
    return {
      kind: 'videoId',
      videoId: input,
      normalized: `https://www.youtube.com/watch?v=${input}`,
    };
  }

  if (HANDLE_REGEX.test(input)) {
    return {
      kind: 'handle',
      handle: input,
      liveUrl: `https://www.youtube.com/${input}/live`,
    };
  }

  if (CHANNEL_ID_REGEX.test(input)) {
    return {
      kind: 'channel',
      channelId: input,
      liveUrl: `https://www.youtube.com/channel/${input}/live`,
    };
  }

  if (input.startsWith('Cg') && input.length > 25 && !input.includes('/')) {
    return { kind: 'liveChatId', liveChatId: input };
  }

  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isYouTubeHost =
    host === 'youtu.be' ||
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube-nocookie.com');
  if (!isYouTubeHost) {
    return null;
  }

  if (host === 'youtu.be') {
    const id = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    if (VIDEO_ID_REGEX.test(id)) {
      return {
        kind: 'videoId',
        videoId: id,
        normalized: `https://www.youtube.com/watch?v=${id}`,
      };
    }
    return null;
  }

  const vParam = parsed.searchParams.get('v');
  if (vParam && VIDEO_ID_REGEX.test(vParam)) {
    return {
      kind: 'videoId',
      videoId: vParam,
      normalized: `https://www.youtube.com/watch?v=${vParam}`,
    };
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments[0] === 'video' && segments[1]) {
    if (VIDEO_ID_REGEX.test(segments[1])) {
      return {
        kind: 'videoId',
        videoId: segments[1],
        normalized: `https://www.youtube.com/watch?v=${segments[1]}`,
      };
    }
  }

  if (segments[0] === 'channel' && segments[1]) {
    if (CHANNEL_ID_REGEX.test(segments[1])) {
      return {
        kind: 'channel',
        channelId: segments[1],
        liveUrl: `https://www.youtube.com/channel/${segments[1]}/live`,
      };
    }
  }

  if (
    (segments[0] === 'live' || segments[0] === 'shorts' || segments[0] === 'embed') &&
    segments[1]
  ) {
    if (VIDEO_ID_REGEX.test(segments[1])) {
      return {
        kind: 'videoId',
        videoId: segments[1],
        normalized: `https://www.youtube.com/watch?v=${segments[1]}`,
      };
    }
  }

  const first = segments[0] ?? '';
  if (HANDLE_REGEX.test(first)) {
    return {
      kind: 'handle',
      handle: first,
      liveUrl: `https://www.youtube.com/${first}/live`,
    };
  }

  return null;
}

export function computePriority(flags: { isSuperChat: boolean; isMember: boolean }): ChatPriority {
  if (flags.isSuperChat) {
    return 'superchat';
  }
  if (flags.isMember) {
    return 'member';
  }
  return 'normal';
}
