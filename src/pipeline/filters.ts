import type { ChatEvent, FilterSettings, TtsSettings } from '../shared/schemas.js';

export type FilterDecision =
  { allowed: true; sanitizedText: string } | { allowed: false; reason: string };

const URL_REGEX = /(?:https?:\/\/|www\.)\S+/gi;
const EMOJI_REGEX = /\p{Extended_Pictographic}/gu;
const LETTER_REGEX = /\p{L}/gu;
const UPPER_REGEX = /\p{Lu}/gu;
const MAX_COOLDOWN_ENTRIES = 1_000;

export class MessageFilterPipeline {
  private readonly lastSpokenAt = new Map<string, number>();

  evaluate(event: ChatEvent, filters: FilterSettings, nowMs = Date.now()): FilterDecision {
    const blockedUsers = new Set(
      filters.blockedUsers.map((u) => u.trim().toLowerCase()).filter(Boolean),
    );
    if (
      blockedUsers.has(event.authorName.trim().toLowerCase()) ||
      (event.authorId && blockedUsers.has(event.authorId.trim().toLowerCase()))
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
    if (filters.ignoreBotCommands && event.kind === 'text' && rawTrimmed.startsWith('!')) {
      return { allowed: false, reason: 'bot_command' };
    }

    const lowerRaw = rawTrimmed.toLowerCase();
    for (const word of filters.blockedWords) {
      const normalizedWord = word.trim().toLowerCase();
      if (normalizedWord && lowerRaw.includes(normalizedWord)) {
        return { allowed: false, reason: 'blocked_word' };
      }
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
    return text.replace(EMOJI_REGEX, (emoji) => {
      seen += 1;
      return seen <= maxEmojiCount ? emoji : '';
    });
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
    return tts.superchatTemplate
      .replace(/\{author\}/g, event.authorName)
      .replace(/\{amount\}/g, event.amountDisplay ?? 'Super Chat')
      .replace(/\{text\}/g, sanitizedText)
      .trim();
  }

  if (event.kind === 'membership' || event.kind === 'gift_membership') {
    return tts.memberTemplate
      .replace(/\{author\}/g, event.authorName)
      .replace(/\{text\}/g, sanitizedText)
      .trim();
  }

  return tts.speakAuthor ? `${event.authorName} dice: ${sanitizedText}` : sanitizedText;
}
