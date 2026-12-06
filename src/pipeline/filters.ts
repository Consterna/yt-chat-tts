import type { ChatEvent, FilterSettings, TtsSettings } from '../shared/schemas.js';

export type FilterDecision =
  { allowed: true; sanitizedText: string } | { allowed: false; reason: string };

const URL_REGEX =
  /(?:https?:\/\/|www\.)\S+|(?<![@\w/.])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:(?:(?:com|net|org|edu|gov|co)\.[a-z]{2}|com|net|org|edu|gov|io|gg|tv|xyz|info|biz|site|online|store|shop|dev|link|click|cc|fm)(?:[/?#][^\s]*)?|(?:me|co|es|mx|ar|cl|pe|uy|ec|ve|bo|py|br|us|uk|de|fr|it|pt|ca|jp|ru|ai|app|ly|be|ee|to|vc|sh|gl|gd|page|club|pro|top|vip|fun|win|stream|watch|video|news|blog|tech|cloud|chat|social|games|gaming)\/[^\s]+)(?=$|[\s,.;:!?)"'\]>])/gi;

const SEGMENTER = new Intl.Segmenter('es', { granularity: 'grapheme' });
const EMOJI_REGEX =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\u{FE0F}?\u{20E3}|(?![©®™]$)[\p{Emoji_Presentation}\p{Extended_Pictographic}])/u;
const LETTER_REGEX = /\p{L}/gu;
const UPPER_REGEX = /\p{Lu}/gu;
const ALNUM_REGEX = /[\p{L}\p{N}]/u;
const MAX_COOLDOWN_ENTRIES = 1_000;

export function normalizeUserHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

export function normalizeForWordMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function stripEmojisForSpeech(text: string): string {
  let result = '';
  for (const segment of SEGMENTER.segment(text)) {
    const cluster = segment.segment;
    if (!EMOJI_REGEX.test(cluster)) {
      result += cluster;
    }
  }
  return result.replace(/\s+/g, ' ').trim();
}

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
        this.rawBlockedUsers.map((u) => normalizeUserHandle(u)).filter(Boolean),
      );
    }

    const normAuthor = normalizeUserHandle(event.authorName);
    const normId = event.authorId ? event.authorId.trim().toLowerCase() : '';
    if (
      (normAuthor && this.cachedBlockedUsers.has(normAuthor)) ||
      (normId && this.cachedBlockedUsers.has(normId))
    ) {
      return { allowed: false, reason: 'blocked_user' };
    }

    if (filters.ignoreOwner && event.isOwner && event.kind === 'text') {
      return { allowed: false, reason: 'owner_ignored' };
    }

    const isPrivileged =
      event.priority === 'superchat' ||
      event.kind === 'superchat' ||
      event.kind === 'supersticker' ||
      event.kind === 'membership' ||
      event.kind === 'gift_membership';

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
        .map((w) => normalizeForWordMatch(w.trim()))
        .filter(Boolean);
    }

    if (this.cachedBlockedWords.length > 0) {
      const normalizedRaw = normalizeForWordMatch(rawTrimmed);
      const normalizedAuthor = normalizeForWordMatch(event.authorName);
      for (const normalizedWord of this.cachedBlockedWords) {
        if (
          normalizedWord &&
          (normalizedRaw.includes(normalizedWord) || normalizedAuthor.includes(normalizedWord))
        ) {
          return { allowed: false, reason: 'blocked_word' };
        }
      }
    }

    if (filters.ignoreBotCommands && event.kind === 'text' && rawTrimmed.startsWith('!')) {
      return { allowed: false, reason: 'bot_command' };
    }

    const userKey = event.authorId || normAuthor;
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

    if (event.kind === 'text') {
      const speakable = stripEmojisForSpeech(sanitized);
      if (!sanitized || !ALNUM_REGEX.test(speakable)) {
        return { allowed: false, reason: 'empty_after_sanitize' };
      }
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

function formatSpokenAuthor(authorName: string): string {
  const withoutAt = authorName.trim().replace(/^@+/, '').trim();
  const withoutEmojis = stripEmojisForSpeech(withoutAt);
  return withoutEmojis || 'Usuario';
}

function renderTemplate(
  template: string,
  replacements: Record<string, string>,
  omitTextPlaceholder: boolean,
): string {
  let effectiveTemplate = template;
  if (omitTextPlaceholder) {
    effectiveTemplate = effectiveTemplate
      .replace(/\s*[:\-–—,]\s*\{text\}/g, '')
      .replace(/\s*\{text\}/g, '');
  }
  return effectiveTemplate
    .replace(/\{(?:author|amount|text)\}/g, (tok) => replacements[tok] ?? tok)
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatSpokenText(
  event: ChatEvent,
  sanitizedText: string,
  tts: TtsSettings,
): string {
  const spokenAuthor = formatSpokenAuthor(event.authorName);
  const spokenBody = stripEmojisForSpeech(sanitizedText);

  if (event.kind === 'superchat' || event.kind === 'supersticker') {
    const normalizedAmount = event.amountDisplay?.trim() ?? '';
    const lowerBody = spokenBody.toLowerCase();
    const isCommentless =
      !spokenBody ||
      !ALNUM_REGEX.test(spokenBody) ||
      lowerBody === 'super chat' ||
      lowerBody === 'super sticker' ||
      (Boolean(normalizedAmount) && spokenBody === normalizedAmount);
    const amountFallback = event.kind === 'supersticker' ? 'un Super Sticker' : 'un Super Chat';

    return renderTemplate(
      tts.superchatTemplate,
      {
        '{author}': spokenAuthor,
        '{amount}': normalizedAmount || amountFallback,
        '{text}': spokenBody,
      },
      isCommentless,
    );
  }

  if (event.kind === 'gift_membership') {
    if (!spokenBody || !ALNUM_REGEX.test(spokenBody)) {
      return `${spokenAuthor} regaló membresías`;
    }
    const template = tts.giftMembershipTemplate || '{author}: {text}';
    const cleanedBody = spokenBody.replace(/^@+/, '').trim();
    const normBody = normalizeForWordMatch(cleanedBody);
    const normAuthor = normalizeForWordMatch(spokenAuthor);
    const charAfterAuthor = normBody.slice(normAuthor.length, normAuthor.length + 1);
    const authorPrefixMatches =
      Boolean(normAuthor) &&
      normBody.startsWith(normAuthor) &&
      (charAfterAuthor === '' || /[\s,:;!?-]/.test(charAfterAuthor));
    if (template === '{author}: {text}' && authorPrefixMatches) {
      return cleanedBody;
    }
    return renderTemplate(
      template,
      {
        '{author}': spokenAuthor,
        '{text}': spokenBody,
      },
      false,
    );
  }

  if (event.kind === 'membership') {
    if (event.isMilestone) {
      if (event.memberMonths) {
        const monthPhrase = `${event.memberMonths} ${event.memberMonths === 1 ? 'mes' : 'meses'} como miembro`;
        const lowerBody = spokenBody.toLowerCase();
        const isGeneric =
          !spokenBody ||
          !ALNUM_REGEX.test(spokenBody) ||
          lowerBody === monthPhrase.toLowerCase() ||
          lowerBody === 'aniversario de miembro';
        return isGeneric
          ? `${spokenAuthor} lleva ${monthPhrase}`
          : `${spokenAuthor} lleva ${monthPhrase}: ${spokenBody}`;
      }
      const cleanedMilestoneBody = spokenBody.replace(/[\s:,\-–—]+$/u, '').trim();
      const lowerBody = cleanedMilestoneBody.toLowerCase();
      const isGeneric =
        !cleanedMilestoneBody ||
        !ALNUM_REGEX.test(cleanedMilestoneBody) ||
        lowerBody === 'aniversario de miembro';
      return isGeneric
        ? `Aniversario de miembro ${spokenAuthor}`
        : `${spokenAuthor}, ${cleanedMilestoneBody}`;
    }

    const isGenericNewMember =
      !spokenBody || !ALNUM_REGEX.test(spokenBody) || spokenBody.toLowerCase() === 'nuevo miembro';
    return renderTemplate(
      tts.memberTemplate,
      {
        '{author}': spokenAuthor,
        '{text}': spokenBody,
      },
      isGenericNewMember,
    );
  }

  if (!spokenBody || !ALNUM_REGEX.test(spokenBody)) {
    return '';
  }

  return tts.speakAuthor ? `${spokenAuthor} dice: ${spokenBody}` : spokenBody;
}
