import type { ChatEvent } from './schemas.js';

export interface ParsedChatCommand {
  command: string;
  args: string;
  raw: string;
}

export interface ActionContext {
  command: ParsedChatCommand | null;
}

export interface ChatActionHandler {
  readonly name: string;
  /** Optional lowercase command triggers without leading prefix (e.g. ['alerta', 'marcador']). */
  readonly commands?: readonly string[];
  handle(event: ChatEvent, context: ActionContext): Promise<void> | void;
}

export type ActionBusErrorLogger = (handlerName: string, error: unknown, event: ChatEvent) => void;

/**
 * Parses leading `!command args` syntax so modular integrations can subscribe selectively.
 */
export function parseChatCommand(text: string): ParsedChatCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('!') || trimmed.length < 2) {
    return null;
  }
  const match = /^!([a-zA-Z0-9_-]{1,32})(?:\s+(.*))?$/s.exec(trimmed);
  if (!match || !match[1]) {
    return null;
  }
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
    raw: trimmed,
  };
}

/**
 * Decoupled event bus allowing future command/overlay handlers to subscribe to live chat events.
 */
export class ActionBus {
  private readonly handlers = new Map<string, ChatActionHandler>();
  private readonly onError?: ActionBusErrorLogger;

  constructor(onError?: ActionBusErrorLogger) {
    this.onError = onError;
  }

  register(handler: ChatActionHandler): void {
    this.handlers.set(handler.name, handler);
  }

  unregister(name: string): boolean {
    return this.handlers.delete(name);
  }

  listHandlers(): string[] {
    return Array.from(this.handlers.keys());
  }

  async dispatch(event: ChatEvent): Promise<void> {
    if (this.handlers.size === 0) {
      return;
    }

    const command = parseChatCommand(event.text);
    const context: ActionContext = { command };

    for (const handler of this.handlers.values()) {
      if (handler.commands && handler.commands.length > 0) {
        if (!command || !handler.commands.includes(command.command)) {
          continue;
        }
      }

      try {
        await handler.handle(event, context);
      } catch (err) {
        this.onError?.(handler.name, err, event);
      }
    }
  }
}
