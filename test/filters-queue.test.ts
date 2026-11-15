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
});

describe('TtsPriorityQueue', () => {
  function item(id: string, priority: QueuedSpeechItem['priority']): QueuedSpeechItem {
    return {
      id,
      priority,
      spokenText: id,
      enqueuedAt: Date.now(),
      event: makeEvent({ id, priority }),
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
});
