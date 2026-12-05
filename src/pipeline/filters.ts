import type { ChatEvent, FilterSettings, TtsSettings } from '../shared/schemas.js';

export type FilterDecision =
  { allowed: true; sanitizedText: string } | { allowed: false; reason: string };

const URL_REGEX = /(?:https?:\/\/|www\.)\S+/gi;
const SEGMENTER = new Intl.Segmenter('es', { granularity: 'grapheme' });
const EMOJI_REGEX =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\u{FE0F}?\u{20E3}|(?![©®™]$)[\p{Emoji_Presentation}\p{Extended_Pictographic}])/u;
const LETTER_REGEX = /\p{L}/gu;
const UPPER_REGEX = /\p{Lu}/gu;
const MAX_COOLDOWN_ENTRIES = 1_000;

export class MessageFilterPipeline {
  private readonly lastSpokenAt = new Map<string, number>();
  private rawBlockedUsers: readonly string[] = [];
  private cachedBlockedUsers = new Set<string>();
  private rawBlockedWords: readonly string[] = [];
  private cachedBlockedWords: string[] = [];

  evaluate(event: ChatEvent, filters: FilterSettings, nowMs = Date.now()): FilterDecision {
    if (this.hasArrayChanged(this.rawBlockedUsers, filters.blockedUsers)) {
      this.rawBlockedUsers = [...filters.blockedUsers];
      this.cachedBlockedUsers = new Set(
        this.rawBlockedUsers.map((u) => u.trim().toLowerCase()).filter(Boolean),
      );
    }

    const normAuthor = event.authorName.trim().toLowerCase();
    const normId = event.authorId ? event.authorId.trim().toLowerCase() : '';
    if (
      this.cachedBlockedUsers.has(normAuthor) ||
      (normId && this.cachedBlockedUsers.has(normId))
    ) {
      return { allowed: false, reason: 'blocked_user' };
    }

    const isPrivileged = event.priority === 'superchat';

    if (
      filters.readMembersOnly &&
      event.kind === 'text' &&
      !event.isMember &&
      !event.isModerator &&
      !event.isOwner
    ) {
      return { allowed: false, reason: 'members_only' };
    }

    const rawTrimmed = event.text.trim();

    if (this.hasArrayChanged(this.rawBlockedWords, filters.blockedWords)) {
      this.rawBlockedWords = [...filters.blockedWords];
      this.cachedBlockedWords = this.rawBlockedWords
        .map((w) => w.trim().toLowerCase())
        .filter(Boolean);
    }

    const lowerRaw = rawTrimmed.toLowerCase();
    for (const normalizedWord of this.cachedBlockedWords) {
      if (normalizedWord && lowerRaw.includes(normalizedWord)) {
        return { allowed: false, reason: 'blocked_word' };
      }
    }

    if (filters.ignoreBotCommands && event.kind === 'text' && rawTrimmed.startsWith('!')) {
      return { allowed: false, reason: 'bot_command' };
    }

    const userKey = event.authorId || event.authorName.toLowerCase();
    if (!isPrivileged && filters.cooldownMs > 0) {
      const last = this.lastSpokenAt.get(userKey);
      if (last !== undefined && nowMs - last < filters.cooldownMs) {
        return { allowed: false, reason: 'cooldown' };
      }
    }

    let sanitized = rawTrimmed;
    if (filters.stripUrls) {
      sanitized = sanitized.replace(URL_REGEX, ' ');
    }

    sanitized = this.limitEmojis(sanitized, filters.maxEmojiCount);
    sanitized = this.normalizeCaps(sanitized, filters.minCapsLength, filters.maxCapsRatio);
    sanitized = sanitized.replace(/\s+/g, ' ').trim();

    if (sanitized.length > filters.maxLength) {
      sanitized = sanitized.slice(0, filters.maxLength).trimEnd();
      if (sanitized.length > 0) {
        const lastCode = sanitized.charCodeAt(sanitized.length - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
          sanitized = sanitized.slice(0, -1).trimEnd();
        }
      }
    }

    if (!sanitized && event.kind === 'text') {
      return { allowed: false, reason: 'empty_after_sanitize' };
    }

    if (!isPrivileged && filters.cooldownMs > 0) {
      this.recordCooldown(userKey, nowMs, filters.cooldownMs);
    }

    return { allowed: true, sanitizedText: sanitized };
  }

  clearCooldowns(): void {
    this.lastSpokenAt.clear();
  }

  getCooldownCount(): number {
    return this.lastSpokenAt.size;
  }

  private hasArrayChanged(prev: readonly string[], next: readonly string[]): boolean {
    if (prev === next) {
      return false;
    }
    if (prev.length !== next.length) {
      return true;
    }
    for (let i = 0; i < prev.length; i += 1) {
      if (prev[i] !== next[i]) {
        return true;
      }
    }
    return false;
  }

  private recordCooldown(userKey: string, nowMs: number, cooldownMs: number): void {
    this.lastSpokenAt.delete(userKey);
    if (this.lastSpokenAt.size >= MAX_COOLDOWN_ENTRIES) {
      for (const [k, ts] of this.lastSpokenAt.entries()) {
        if (nowMs - ts >= cooldownMs) {
          this.lastSpokenAt.delete(k);
        }
      }
      if (this.lastSpokenAt.size >= MAX_COOLDOWN_ENTRIES) {
        const oldest = this.lastSpokenAt.keys().next();
        if (!oldest.done) {
          this.lastSpokenAt.delete(oldest.value);
        }
      }
    }
    this.lastSpokenAt.set(userKey, nowMs);
  }

  private limitEmojis(text: string, maxEmojiCount: number): string {
    let seen = 0;
    let result = '';
    for (const segment of SEGMENTER.segment(text)) {
      const cluster = segment.segment;
      if (EMOJI_REGEX.test(cluster)) {
        seen += 1;
        if (seen <= maxEmojiCount) {
          result += cluster;
        }
      } else {
        result += cluster;
      }
    }
    return result;
  }

  private normalizeCaps(text: string, minLength: number, maxRatio: number): string {
    const letters = text.match(LETTER_REGEX);
    if (!letters || letters.length < minLength) {
      return text;
    }
    const upper = text.match(UPPER_REGEX)?.length ?? 0;
    if (upper / letters.length > maxRatio) {
      return text.toLocaleLowerCase('es');
    }
    return text;
  }
}

export function formatSpokenText(
  event: ChatEvent,
  sanitizedText: string,
  tts: TtsSettings,
): string {
  if (event.kind === 'superchat' || event.kind === 'supersticker') {
    const replacements: Record<string, string> = {
      '{author}': event.authorName,
      '{amount}': event.amountDisplay ?? 'Super Chat',
      '{text}': sanitizedText,
    };
    return tts.superchatTemplate
      .replace(/\{(?:author|amount|text)\}/g, (tok) => replacements[tok] ?? tok)
      .trim();
  }

  if (event.kind === 'membership' || event.kind === 'gift_membership') {
    const replacements: Record<string, string> = {
      '{author}': event.authorName,
      '{text}': sanitizedText,
    };
    return tts.memberTemplate
      .replace(/\{(?:author|text)\}/g, (tok) => replacements[tok] ?? tok)
      .trim();
  }

  return tts.speakAuthor ? `${event.authorName} dice: ${sanitizedText}` : sanitizedText;
}
