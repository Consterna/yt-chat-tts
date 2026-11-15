import { describe, expect, it } from 'vitest';
import { ActionBus, parseChatCommand } from '../src/shared/action-bus.js';
import { BoundedIdSet, RingBuffer } from '../src/shared/ring-buffer.js';
import type { ChatEvent } from '../src/shared/schemas.js';

describe('RingBuffer', () => {
  it('bounds memory under 10,000 message bursts and keeps newest FIFO entries', () => {
    const ring = new RingBuffer<number>(200);
    for (let i = 1; i <= 10_000; i += 1) {
      ring.push(i);
    }

    const items = ring.toArray();
    expect(ring.length).toBe(200);
    expect(items).toHaveLength(200);
    expect(items[0]).toBe(9_801);
    expect(items[199]).toBe(10_000);

    ring.clear();
    expect(ring.length).toBe(0);
    expect(ring.toArray()).toEqual([]);
  });

  it('rejects non-positive capacities', () => {
    expect(() => new RingBuffer(0)).toThrow(RangeError);
    expect(() => new RingBuffer(-5)).toThrow(RangeError);
  });
});

describe('BoundedIdSet', () => {
  it('suppresses duplicates while strictly capping capacity over 10,000 IDs', () => {
    const seen = new BoundedIdSet(2_000);
    expect(seen.add('id-1')).toBe(true);
    expect(seen.add('id-1')).toBe(false);

    for (let i = 2; i <= 10_000; i += 1) {
      expect(seen.add(`id-${i}`)).toBe(true);
    }

    expect(seen.size).toBe(2_000);
    expect(seen.has('id-1')).toBe(false);
    expect(seen.has('id-8001')).toBe(true);
    expect(seen.has('id-10000')).toBe(true);
    expect(seen.add('id-10000')).toBe(false);
  });
});

describe('ActionBus', () => {
  const sampleEvent: ChatEvent = {
    id: 'evt-1',
    source: 'mock',
    kind: 'text',
    priority: 'normal',
    authorId: 'UC_1',
    authorName: 'Camila',
    isOwner: false,
    isModerator: false,
    isMember: false,
    isVerified: false,
    text: '!alerta gol',
    publishedAt: new Date().toISOString(),
  };

  it('parses leading chat commands safely', () => {
    expect(parseChatCommand('!alerta gol')).toEqual({
      command: 'alerta',
      args: 'gol',
      raw: '!alerta gol',
    });
    expect(parseChatCommand('hola mundo')).toBeNull();
    expect(parseChatCommand('!')).toBeNull();
  });

  it('dispatches targeted command handlers and isolates handler failures', async () => {
    const errors: string[] = [];
    const seenByAlert: string[] = [];
    const seenByAll: string[] = [];

    const bus = new ActionBus((name) => errors.push(name));
    bus.register({
      name: 'failing-handler',
      handle() {
        throw new Error('boom');
      },
    });
    bus.register({
      name: 'alert-plugin',
      commands: ['alerta'],
      handle(_event, ctx) {
        seenByAlert.push(ctx.command?.args ?? '');
      },
    });
    bus.register({
      name: 'score-plugin',
      commands: ['marcador'],
      handle() {
        seenByAll.push('should-not-run');
      },
    });

    await bus.dispatch(sampleEvent);

    expect(errors).toEqual(['failing-handler']);
    expect(seenByAlert).toEqual(['gol']);
    expect(seenByAll).toEqual([]);
  });
});
