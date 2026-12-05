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
});
