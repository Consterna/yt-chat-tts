import type { QueuedSpeechItem } from '../shared/schemas.js';
import { normalizeUserHandle } from './filters.js';

export interface EnqueueResult {
  accepted: boolean;
  droppedItem?: QueuedSpeechItem;
}

/**
 * Bounded priority queue ensuring SuperChats > Members > Normal viewers and
 * evicting the lowest-priority oldest entry first when full.
 */
export class TtsPriorityQueue {
  private maxSize: number;
  private readonly superchats: QueuedSpeechItem[] = [];
  private readonly members: QueuedSpeechItem[] = [];
  private readonly normals: QueuedSpeechItem[] = [];

  constructor(maxSize = 40) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError(`TtsPriorityQueue maxSize must be >= 1, got ${maxSize}`);
    }
    this.maxSize = maxSize;
  }

  setMaxSize(maxSize: number): QueuedSpeechItem[] {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      return [];
    }
    this.maxSize = maxSize;
    const dropped: QueuedSpeechItem[] = [];
    while (this.size > this.maxSize) {
      const victim = this.normals.shift() ?? this.members.shift() ?? this.superchats.shift();
      if (!victim) {
        break;
      }
      dropped.push(victim);
    }
    return dropped;
  }

  get size(): number {
    return this.superchats.length + this.members.length + this.normals.length;
  }

  enqueue(item: QueuedSpeechItem): EnqueueResult {
    let droppedItem: QueuedSpeechItem | undefined;

    if (this.size >= this.maxSize) {
      if (this.normals.length > 0) {
        droppedItem = this.normals.shift();
      } else if (this.members.length > 0 && item.priority === 'superchat') {
        droppedItem = this.members.shift();
      } else if (this.superchats.length > 0 && item.priority === 'superchat') {
        droppedItem = this.superchats.shift();
      } else {
        return { accepted: false };
      }
    }

    if (item.priority === 'superchat') {
      this.superchats.push(item);
    } else if (item.priority === 'member') {
      this.members.push(item);
    } else {
      this.normals.push(item);
    }

    return { accepted: true, droppedItem };
  }

  prepend(item: QueuedSpeechItem): EnqueueResult {
    let droppedItem: QueuedSpeechItem | undefined;

    if (this.size >= this.maxSize) {
      if (this.normals.length > 0) {
        droppedItem = this.normals.shift();
      } else if (this.members.length > 0 && item.priority === 'superchat') {
        droppedItem = this.members.shift();
      } else if (this.superchats.length > 0 && item.priority === 'superchat') {
        droppedItem = this.superchats.shift();
      } else {
        return { accepted: false };
      }
    }

    if (item.priority === 'superchat') {
      this.superchats.unshift(item);
    } else if (item.priority === 'member') {
      this.members.unshift(item);
    } else {
      this.normals.unshift(item);
    }

    return { accepted: true, droppedItem };
  }

  removeByMessageId(messageId: string): QueuedSpeechItem[] {
    const targetId = messageId.trim();
    if (!targetId) {
      return [];
    }

    const removed: QueuedSpeechItem[] = [];
    const filterTier = (tier: QueuedSpeechItem[]) => {
      let writeIdx = 0;
      for (let i = 0; i < tier.length; i += 1) {
        const item = tier[i];
        if (!item) {
          continue;
        }
        if (item.event.id === targetId) {
          removed.push(item);
        } else {
          tier[writeIdx] = item;
          writeIdx += 1;
        }
      }
      tier.length = writeIdx;
    };

    filterTier(this.superchats);
    filterTier(this.members);
    filterTier(this.normals);

    return removed;
  }

  removeByUser(authorName: string, authorId?: string): QueuedSpeechItem[] {
    const normName = normalizeUserHandle(authorName);
    const normId = authorId?.trim().toLowerCase();
    const matches = (item: QueuedSpeechItem): boolean => {
      if (normName && normalizeUserHandle(item.event.authorName) === normName) {
        return true;
      }
      if (normId && item.event.authorId && item.event.authorId.trim().toLowerCase() === normId) {
        return true;
      }
      return false;
    };

    const removed: QueuedSpeechItem[] = [];
    const filterTier = (tier: QueuedSpeechItem[]) => {
      let writeIdx = 0;
      for (let i = 0; i < tier.length; i += 1) {
        const item = tier[i];
        if (!item) {
          continue;
        }
        if (matches(item)) {
          removed.push(item);
        } else {
          tier[writeIdx] = item;
          writeIdx += 1;
        }
      }
      tier.length = writeIdx;
    };

    filterTier(this.superchats);
    filterTier(this.members);
    filterTier(this.normals);

    return removed;
  }

  dequeue(): QueuedSpeechItem | null {
    return this.superchats.shift() ?? this.members.shift() ?? this.normals.shift() ?? null;
  }

  toArray(): QueuedSpeechItem[] {
    return [...this.superchats, ...this.members, ...this.normals];
  }

  clear(): number {
    const removed = this.size;
    this.superchats.length = 0;
    this.members.length = 0;
    this.normals.length = 0;
    return removed;
  }
}
