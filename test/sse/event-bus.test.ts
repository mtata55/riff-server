import { describe, it, expect, vi, afterEach } from 'vitest';
import { eventBus } from '../../src/sse/event-bus.js';

describe('eventBus', () => {
  afterEach(() => {
    eventBus.removeAllListeners('*');
    eventBus.removeAllListeners('test-spec');
  });

  it('fires specific listener on emit', async () => {
    const handler = vi.fn();
    eventBus.on('test-spec', handler);

    eventBus.emit('test-spec', { type: 'spec_updated', data: { version: 1 } });

    expect(handler).toHaveBeenCalledOnce();
    const event = handler.mock.calls[0][0];
    expect(event.type).toBe('spec_updated');
  });

  it('fires wildcard listener with specId and event', async () => {
    const handler = vi.fn();
    eventBus.on('*', handler);

    eventBus.emit('my-spec', { type: 'spec_created', data: { specId: 'my-spec' } });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith('my-spec', { type: 'spec_created', data: { specId: 'my-spec' } });
  });
});
