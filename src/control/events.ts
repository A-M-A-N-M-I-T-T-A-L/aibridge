/** In-process event bus with a replay buffer for late WebSocket subscribers (§14). */
import type { ControlEvent } from "../core/architecture-types.js";

export type EventListener = (event: ControlEvent) => void;

export class EventBus {
  private readonly listeners = new Set<EventListener>();
  private buffer: ControlEvent[] = [];
  private readonly capacity: number;

  constructor(capacity = 2000) {
    this.capacity = capacity;
  }

  publish(event: ControlEvent): void {
    this.buffer.push(event);
    if (this.buffer.length > this.capacity) this.buffer = this.buffer.slice(-this.capacity);
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* a broken client must not break the pipeline */ }
    }
  }

  subscribe(listener: EventListener, since?: number): () => void {
    if (since !== undefined) {
      for (const e of this.buffer) if (e.at >= since) listener(e);
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  recent(limit = 200, level?: string): ControlEvent[] {
    const events = level ? this.buffer.filter((e) => (e.data as { level?: string } | undefined)?.level === level) : this.buffer;
    return events.slice(-limit);
  }

  clear(): void { this.buffer = []; }
}
