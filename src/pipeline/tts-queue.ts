import type { QueuedSpeechItem } from '../shared/schemas.js';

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

  setMaxSize(maxSize: number): void {
    if (Number.isInteger(maxSize) && maxSize >= 1) {
      this.maxSize = maxSize;
    }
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
