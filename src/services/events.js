import { EventEmitter } from 'node:events';
import { getCurrentUserId } from '../config/userContext.js';

const bus = new EventEmitter();
bus.setMaxListeners(100);

/**
 * Broadcast real-time data changes to connected Web Dashboard clients (SSE), scoped per userId.
 */
export function emitDataChange(module, source = 'api', meta = {}) {
  bus.emit('change', {
    module,
    source,
    meta,
    userId: Number(meta?.userId) || getCurrentUserId(),
    timestamp: Date.now(),
  });
}

export function onDataChange(listener) {
  bus.on('change', listener);
  return () => bus.off('change', listener);
}
