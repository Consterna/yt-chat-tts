import { describe, expect, it } from 'vitest';
import { formatSpokenText, MessageFilterPipeline } from '../src/pipeline/filters.js';
import { TtsPriorityQueue } from '../src/pipeline/tts-queue.js';
import {
  FilterSettingsSchema,
  TtsSettingsSchema,
  type ChatEvent,
  type QueuedSpeechItem,
} from '../src/shared/schemas.js';

function makeEvent(overrides: Partial<ChatEvent> = {}): ChatEvent {
  return {
    id: 'msg-1',
    source: 'mock',
    kind: 'text',
    priority: 'normal',
    authorId: 'UC_user',
    authorName: 'Viewer',
    isOwner: false,
    isModerator: false,
    isMember: false,
    isVerified: false,
    text: 'Hola chat',
    publishedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('MessageFilterPipeline', () => {
  const defaultFilters = FilterSettingsSchema.parse({});
  const defaultTts = TtsSettingsSchema.parse({});

  it('blocks blacklisted users and bad words', () => {
    const pipeline = new MessageFilterPipeline();
    expect(pipeline.evaluate(makeEvent({ authorName: 'Nightbot' }), defaultFilters)).toEqual({
      allowed: false,
      reason: 'blocked_user',
    });

    const withBadWord = FilterSettingsSchema.parse({ blockedWords: ['spamtoken'] });
    expect(
      pipeline.evaluate(makeEvent({ text: 'Mira este SpAmToKeN gratis' }), withBadWord),
    ).toEqual({
      allowed: false,
      reason: 'blocked_word',
    });
  });

  it('strips URLs, limits excess emojis, normalizes caps flood, and enforces max length', () => {
    const pipeline = new MessageFilterPipeline();
    const res = pipeline.evaluate(
      makeEvent({
        text: 'HOLA AMIGOS TODOS MIREN ESTO https://malicious.example/abc 😂😂😂😂🎉🎉🔥💯',
      }),
      FilterSettingsSchema.parse({ maxEmojiCount: 2, maxLength: 60 }),
      1_000,
    );

    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.sanitizedText).not.toContain('https://');
      expect(res.sanitizedText).toBe('hola amigos todos miren esto 😂😂');
    }
  });

  it('enforces per-user cooldown on normal messages while letting SuperChats bypass cooldown', () => {
    const pipeline = new MessageFilterPipeline();
    const first = pipeline.evaluate(makeEvent({ id: '1' }), defaultFilters, 10_000);
    const second = pipeline.evaluate(makeEvent({ id: '2' }), defaultFilters, 11_000);
    const superchat = pipeline.evaluate(
      makeEvent({ id: '3', kind: 'superchat', priority: 'superchat', amountDisplay: '$5' }),
      defaultFilters,
      11_500,
    );
    const afterCooldown = pipeline.evaluate(makeEvent({ id: '4' }), defaultFilters, 15_000);

    expect(first.allowed).toBe(true);
    expect(second).toEqual({ allowed: false, reason: 'cooldown' });
    expect(superchat.allowed).toBe(true);
    expect(afterCooldown.allowed).toBe(true);
  });

  it('formats spoken text according to message kind and templates', () => {
    const normal = formatSpokenText(makeEvent({ authorName: 'Ana' }), 'buenas tardes', defaultTts);
    const sc = formatSpokenText(
      makeEvent({ authorName: 'Luis', kind: 'superchat', amountDisplay: '$10 USD' }),
      'sigue así',
      defaultTts,
    );

    expect(normal).toBe('Ana dice: buenas tardes');
    expect(sc).toBe('Luis donó $10 USD: sigue así');
  });

  it('prevents $-pattern corruption and placeholder injection in templates', () => {
    const pipeline = new MessageFilterPipeline();
    expect(pipeline).toBeDefined();
    const out = formatSpokenText(
      makeEvent({
        authorName: '{text} $&',
        kind: 'superchat',
        amountDisplay: '$$10 $1',
      }),
      "$' hola",
      defaultTts,
    );
    expect(out).toBe("{text} $& donó $$10 $1: $' hola");
  });

  it('checks blockedWords before ignoreBotCommands and respects mutated filter arrays', () => {
    const pipeline = new MessageFilterPipeline();
    const filters = FilterSettingsSchema.parse({ blockedWords: ['prohibida'] });

    expect(
      pipeline.evaluate(makeEvent({ text: '!alerta palabra PROHIBIDA aquí' }), filters),
    ).toEqual({
      allowed: false,
      reason: 'blocked_word',
    });

    filters.blockedUsers.push('TrollUser');
    expect(
      pipeline.evaluate(makeEvent({ authorName: 'trolluser', text: 'hola' }), filters),
    ).toEqual({
      allowed: false,
      reason: 'blocked_user',
    });
  });

  it('uses Intl.Segmenter to count compound emojis accurately without stripping © ® ™ or digits', () => {
    const pipeline = new MessageFilterPipeline();
    const res = pipeline.evaluate(
      makeEvent({
        text: '© ® ™ 1 # * 👨‍👩‍👧‍👦 👍🏽 🇨🇴 ❤ ⚠ 1️⃣ extra',
      }),
      FilterSettingsSchema.parse({ maxEmojiCount: 3 }),
      1_000,
    );

    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.sanitizedText).toBe('© ® ™ 1 # * 👨‍👩‍👧‍👦 👍🏽 🇨🇴 extra');
    }
  });

  it('does not leave a dangling UTF-16 high surrogate when maxLength cuts across an emoji', () => {
    const pipeline = new MessageFilterPipeline();
    // 19 ASCII chars + 2-code-unit emoji '😀' => length 21; maxLength=20 would bisect surrogate pair
    const res = pipeline.evaluate(
      makeEvent({ text: '1234567890123456789😀' }),
      FilterSettingsSchema.parse({ maxLength: 20, maxEmojiCount: 5 }),
      1_000,
    );
    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.sanitizedText).toBe('1234567890123456789');
      const lastCode = res.sanitizedText.charCodeAt(res.sanitizedText.length - 1);
      expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
    }
  });

  it('normalizes leading @ in blockedUsers, supports ignoreOwner, and folds accents plus checks authorName in blockedWords', () => {
    const pipeline = new MessageFilterPipeline();

    // Default blockedUsers ('Nightbot', 'StreamElements', 'Streamlabs') must match @handles
    expect(pipeline.evaluate(makeEvent({ authorName: '@Nightbot' }), defaultFilters)).toEqual({
      allowed: false,
      reason: 'blocked_user',
    });
    expect(pipeline.evaluate(makeEvent({ authorName: '@StreamElements' }), defaultFilters)).toEqual(
      {
        allowed: false,
        reason: 'blocked_user',
      },
    );
    expect(
      pipeline.evaluate(
        makeEvent({ authorName: 'ManualTroll' }),
        FilterSettingsSchema.parse({ blockedUsers: ['@ManualTroll'] }),
      ),
    ).toEqual({
      allowed: false,
      reason: 'blocked_user',
    });

    // ignoreOwner filters channel owner text messages when enabled
    const ownerOnlyOff = FilterSettingsSchema.parse({ ignoreOwner: false });
    const ownerOnlyOn = FilterSettingsSchema.parse({ ignoreOwner: true });
    expect(
      pipeline.evaluate(makeEvent({ isOwner: true, text: 'Hola gente' }), ownerOnlyOff).allowed,
    ).toBe(true);
    expect(
      pipeline.evaluate(makeEvent({ isOwner: true, text: 'Hola gente' }), ownerOnlyOn),
    ).toEqual({
      allowed: false,
      reason: 'owner_ignored',
    });

    // Accent-insensitive blockedWords on both text and authorName
    const badWords = FilterSettingsSchema.parse({ blockedWords: ['grosería', 'malapalabra'] });
    expect(pipeline.evaluate(makeEvent({ text: 'QUE GROSERIA dijo' }), badWords)).toEqual({
      allowed: false,
      reason: 'blocked_word',
    });
    expect(
      pipeline.evaluate(makeEvent({ authorName: '@SrMalaPálabra99', text: 'hola' }), badWords),
    ).toEqual({
      allowed: false,
      reason: 'blocked_word',
    });
  });

  it('strips schemeless domains without false positives and rejects messages with no alphanumeric characters', () => {
    const pipeline = new MessageFilterPipeline();
    const noCooldown = FilterSettingsSchema.parse({ cooldownMs: 0 });

    const withDomains = pipeline.evaluate(
      makeEvent({
        text: 'Entren a discord.gg/abc123 y twitch.tv/user o bit.ly/free y t.me/grupo gracias',
      }),
      noCooldown,
    );
    expect(withDomains.allowed).toBe(true);
    if (withDomains.allowed) {
      expect(withDomains.sanitizedText).toBe('Entren a y o y gracias');
    }

    // Decimals and normal dot typos must NOT be stripped
    const keepSafe = pipeline.evaluate(
      makeEvent({ text: 'Vale 3.14 y $10.00 hola.como bien.gracias @canal.tv' }),
      noCooldown,
    );
    expect(keepSafe.allowed).toBe(true);
    if (keepSafe.allowed) {
      expect(keepSafe.sanitizedText).toBe('Vale 3.14 y $10.00 hola.como bien.gracias @canal.tv');
    }

    // Punctuation-only, emoji-only, and URL-only messages must be rejected (avoiding 0.00s WAVs)
    expect(pipeline.evaluate(makeEvent({ text: ',' }), noCooldown)).toEqual({
      allowed: false,
      reason: 'empty_after_sanitize',
    });
    expect(pipeline.evaluate(makeEvent({ text: '... !!! ???' }), noCooldown)).toEqual({
      allowed: false,
      reason: 'empty_after_sanitize',
    });
    expect(pipeline.evaluate(makeEvent({ text: '😂😂🔥💯' }), noCooldown)).toEqual({
      allowed: false,
      reason: 'empty_after_sanitize',
    });
    expect(pipeline.evaluate(makeEvent({ text: 'discord.gg/spam !!!' }), noCooldown)).toEqual({
      allowed: false,
      reason: 'empty_after_sanitize',
    });
  });

  it('exempts memberships and gift_memberships from cooldownMs while enforcing cooldown on member text', () => {
    const pipeline = new MessageFilterPipeline();
    const first = pipeline.evaluate(
      makeEvent({ id: 't1', isMember: true, priority: 'member' }),
      defaultFilters,
      10_000,
    );
    const secondText = pipeline.evaluate(
      makeEvent({ id: 't2', isMember: true, priority: 'member' }),
      defaultFilters,
      10_500,
    );
    const membership = pipeline.evaluate(
      makeEvent({ id: 'm1', kind: 'membership', priority: 'member', isMember: true }),
      defaultFilters,
      10_800,
    );
    const gift = pipeline.evaluate(
      makeEvent({
        id: 'g1',
        kind: 'gift_membership',
        priority: 'member',
        isMember: true,
        text: 'Regaló 5 membresías',
      }),
      defaultFilters,
      11_000,
    );

    expect(first.allowed).toBe(true);
    expect(secondText).toEqual({ allowed: false, reason: 'cooldown' });
    expect(membership.allowed).toBe(true);
    expect(gift.allowed).toBe(true);
  });

  it('strips @ and emojis from spoken TTS text and formats comment-less SuperChats, gift memberships, and milestones cleanly', () => {
    // Strip leading @ and emojis from spoken TTS text (visual event keeps originals)
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@CarlosGamer', text: 'Hola cracks 🔥😂' }),
        'Hola cracks 🔥😂',
        defaultTts,
      ),
    ).toBe('CarlosGamer dice: Hola cracks');

    // Comment-less SuperChats and SuperStickers omit dangling ": Super Chat" / ": "
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Ana', kind: 'superchat', amountDisplay: '$5.00' }),
        'Super Chat',
        defaultTts,
      ),
    ).toBe('Ana donó $5.00');
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Ana', kind: 'superchat', amountDisplay: '$5.00' }),
        '🔥🔥🔥',
        defaultTts,
      ),
    ).toBe('Ana donó $5.00');
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Luis', kind: 'supersticker', amountDisplay: '$2.00' }),
        'Super Sticker',
        defaultTts,
      ),
    ).toBe('Luis donó $2.00');

    // gift_membership uses gift template without "Nuevo miembro" and avoids duplicate author prefix
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Pedro', kind: 'gift_membership' }),
        'Regaló 5 membresías',
        defaultTts,
      ),
    ).toBe('Pedro: Regaló 5 membresías');
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Pedro', kind: 'gift_membership' }),
        'Pedro regaló 5 membresías',
        defaultTts,
      ),
    ).toBe('Pedro regaló 5 membresías');

    // Membership milestones (gRPC with memberMonths and InnerTube without memberMonths)
    expect(
      formatSpokenText(
        makeEvent({
          authorName: '@Juan',
          kind: 'membership',
          isMilestone: true,
          memberMonths: 12,
        }),
        'Un año aquí!',
        defaultTts,
      ),
    ).toBe('Juan lleva 12 meses como miembro: Un año aquí!');
    expect(
      formatSpokenText(
        makeEvent({
          authorName: '@Juan',
          kind: 'membership',
          isMilestone: true,
          memberMonths: 1,
        }),
        '1 mes como miembro',
        defaultTts,
      ),
    ).toBe('Juan lleva 1 mes como miembro');
    expect(
      formatSpokenText(
        makeEvent({
          authorName: '@Maria',
          kind: 'membership',
          isMilestone: true,
        }),
        'Miembro desde hace 6 meses: Gracias',
        defaultTts,
      ),
    ).toBe('Maria, Miembro desde hace 6 meses: Gracias');

    // New membership without extra comment avoids "Nuevo miembro Sofia: Nuevo miembro"
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Sofia', kind: 'membership' }),
        'Nuevo miembro',
        defaultTts,
      ),
    ).toBe('Nuevo miembro Sofia');
  });

  it('avoids Spanish/English dot-typo false positives in URL_REGEX and cleans punctuation-only/prefixed spoken templates', () => {
    const pipeline = new MessageFilterPipeline();
    const noCooldown = FilterSettingsSchema.parse({ cooldownMs: 0 });

    // Spanish/English sentences missing a space after '.' must NOT be stripped as URLs
    const spanishTypos = pipeline.evaluate(
      makeEvent({
        text: 'hola.es cierto buenas.me saludas hola.de donde mira.ve alla jaja.chat no.co will.be go.to',
      }),
      noCooldown,
    );
    expect(spanishTypos).toEqual({
      allowed: true,
      sanitizedText:
        'hola.es cierto buenas.me saludas hola.de donde mira.ve alla jaja.chat no.co will.be go.to',
    });

    const singleTypo = pipeline.evaluate(makeEvent({ text: 'hola.es' }), noCooldown);
    expect(singleTypo).toEqual({ allowed: true, sanitizedText: 'hola.es' });

    // Real compound ccTLDs and path-bearing shorteners/ccTLDs MUST still be stripped
    const realUrls = pipeline.evaluate(
      makeEvent({
        text: 'mira mercadolibre.com.co bbc.co.uk/news youtu.be/dQw4w9WgXcQ elpais.es/nota ejemplo.com listo',
      }),
      noCooldown,
    );
    expect(realUrls).toEqual({ allowed: true, sanitizedText: 'mira listo' });

    // Punctuation/emoji-only SuperChat, Milestone, and trailing colon on InnerTube milestone
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Ana', kind: 'superchat', amountDisplay: '$5.00' }),
        '🔥!!!',
        defaultTts,
      ),
    ).toBe('Ana donó $5.00');
    expect(
      formatSpokenText(
        makeEvent({
          authorName: '@Juan',
          kind: 'membership',
          isMilestone: true,
          memberMonths: 12,
        }),
        '🔥!!!',
        defaultTts,
      ),
    ).toBe('Juan lleva 12 meses como miembro');
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Maria', kind: 'membership', isMilestone: true }),
        'Miembro desde hace 6 meses: 🎉🔥',
        defaultTts,
      ),
    ).toBe('Maria, Miembro desde hace 6 meses');

    // gift_membership starting with @authorName avoids duplicate author and spoken @,
    // while short handles that only partially prefix a verb ("@Reg" vs "Regaló") preserve author
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Pedro', kind: 'gift_membership' }),
        '@Pedro regaló 5 membresías',
        defaultTts,
      ),
    ).toBe('Pedro regaló 5 membresías');
    expect(
      formatSpokenText(
        makeEvent({ authorName: '@Reg', kind: 'gift_membership' }),
        'Regaló 5 membresías',
        defaultTts,
      ),
    ).toBe('Reg: Regaló 5 membresías');

    // Punctuation-only text returns empty string (protects speakTestMessage from 0.00s WAVs)
    expect(formatSpokenText(makeEvent({ authorName: 'Prueba' }), '!!!', defaultTts)).toBe('');
  });
});

describe('TtsPriorityQueue', () => {
  function item(
    id: string,
    priority: QueuedSpeechItem['priority'],
    authorName = 'Viewer',
    authorId = 'UC_user',
  ): QueuedSpeechItem {
    return {
      id,
      priority,
      spokenText: id,
      enqueuedAt: Date.now(),
      event: makeEvent({ id, priority, authorName, authorId }),
    };
  }

  it('dequeues in SuperChat > Member > Normal order', () => {
    const q = new TtsPriorityQueue(10);
    q.enqueue(item('normal-1', 'normal'));
    q.enqueue(item('member-1', 'member'));
    q.enqueue(item('sc-1', 'superchat'));
    q.enqueue(item('normal-2', 'normal'));
    q.enqueue(item('member-2', 'member'));

    expect(q.dequeue()?.id).toBe('sc-1');
    expect(q.dequeue()?.id).toBe('member-1');
    expect(q.dequeue()?.id).toBe('member-2');
    expect(q.dequeue()?.id).toBe('normal-1');
    expect(q.dequeue()?.id).toBe('normal-2');
    expect(q.dequeue()).toBeNull();
  });

  it('evicts oldest normal entry on overflow before sacrificing member or superchat items', () => {
    const q = new TtsPriorityQueue(3);
    q.enqueue(item('normal-old', 'normal'));
    q.enqueue(item('normal-new', 'normal'));
    q.enqueue(item('member-1', 'member'));

    const res = q.enqueue(item('sc-urgent', 'superchat'));
    expect(res.accepted).toBe(true);
    expect(res.droppedItem?.id).toBe('normal-old');
    expect(q.toArray().map((x) => x.id)).toEqual(['sc-urgent', 'member-1', 'normal-new']);
  });

  it('prepends interrupted items to the front of their tier and removes muted users', () => {
    const q = new TtsPriorityQueue(4);
    q.enqueue(item('n1', 'normal', 'Alice', 'UC_a'));
    q.enqueue(item('n2', 'normal', 'Bob', 'UC_b'));
    q.enqueue(item('m1', 'member', 'Alice', 'UC_a'));

    const prep = q.prepend(item('n0', 'normal', 'Carol', 'UC_c'));
    expect(prep.accepted).toBe(true);
    expect(q.toArray().map((x) => x.id)).toEqual(['m1', 'n0', 'n1', 'n2']);

    const removed = q.removeByUser('alice');
    expect(removed.map((x) => x.id)).toEqual(['m1', 'n1']);
    expect(q.toArray().map((x) => x.id)).toEqual(['n0', 'n2']);

    const removedById = q.removeByUser('unknown', 'UC_b');
    expect(removedById.map((x) => x.id)).toEqual(['n2']);
    expect(q.toArray().map((x) => x.id)).toEqual(['n0']);
  });

  it('trims excess lowest-priority items immediately when setMaxSize shrinks the cap', () => {
    const q = new TtsPriorityQueue(10);
    q.enqueue(item('n1', 'normal'));
    q.enqueue(item('n2', 'normal'));
    q.enqueue(item('m1', 'member'));
    q.enqueue(item('sc1', 'superchat'));

    const dropped = q.setMaxSize(2);
    expect(dropped.map((x) => x.id)).toEqual(['n1', 'n2']);
    expect(q.size).toBe(2);
    expect(q.toArray().map((x) => x.id)).toEqual(['sc1', 'm1']);
  });

  it('removes exact message by ID via removeByMessageId and matches @handle variants in removeByUser', () => {
    const q = new TtsPriorityQueue(10);
    q.enqueue(item('n1', 'normal', '@Alice', 'UC_a'));
    q.enqueue(item('m1', 'member', 'Bob', 'UC_b'));
    q.enqueue(item('sc1', 'superchat', '@Carol', 'UC_c'));

    const removedById = q.removeByMessageId('m1');
    expect(removedById.map((x) => x.id)).toEqual(['m1']);
    expect(q.toArray().map((x) => x.id)).toEqual(['sc1', 'n1']);

    const removedHandle = q.removeByUser('Alice');
    expect(removedHandle.map((x) => x.id)).toEqual(['n1']);
    expect(q.toArray().map((x) => x.id)).toEqual(['sc1']);
  });
});
