import { EventEmitter } from 'node:events';
import type { Response } from 'express';

export interface SSEEvent {
  type: string;
  data: Record<string, unknown>;
}

class EventBus extends EventEmitter {
  private connections: Map<string, Set<Response>> = new Map();
  private keepAliveIntervals: Map<Response, NodeJS.Timeout> = new Map();

  emit(specId: string, event: SSEEvent): boolean {
    const connections = this.connections.get(specId);
    if (connections) {
      const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
      for (const res of connections) {
        res.write(payload);
      }
    }
    super.emit('*', specId, event); // Allows global listeners (e.g. notifications) via literal '*' event name
    return super.emit(specId, event);
  }

  subscribe(specId: string, res: Response): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('\n');

    if (!this.connections.has(specId)) {
      this.connections.set(specId, new Set());
    }
    this.connections.get(specId)!.add(res);

    // Keep-alive every 30 seconds
    const interval = setInterval(() => {
      res.write(':keep-alive\n\n');
    }, 30000);
    this.keepAliveIntervals.set(res, interval);

    res.on('close', () => {
      this.unsubscribe(specId, res);
    });
  }

  unsubscribe(specId: string, res: Response): void {
    const connections = this.connections.get(specId);
    if (connections) {
      connections.delete(res);
      if (connections.size === 0) {
        this.connections.delete(specId);
      }
    }
    const interval = this.keepAliveIntervals.get(res);
    if (interval) {
      clearInterval(interval);
      this.keepAliveIntervals.delete(res);
    }
  }
}

export const eventBus = new EventBus();
