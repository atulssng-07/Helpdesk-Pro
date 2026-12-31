/**
 * Live Map real-time updates: Server-Sent Events (plain HTTPS, no extra server).
 * A new valid GPS position (Traccar Client, phone page, Lystloc) or a trip change emits an event with the engineer id;
 * each open stream checks its own permission scope before sending, so a team-only manager never receives
 * another team's coordinates. One process = one bus (run one app instance, or add Redis pub/sub later).
 */
import { EventEmitter } from 'node:events';

export type LiveEvent = { engineerId: number; kind: 'position' | 'trip' };
const bus = new EventEmitter();
bus.setMaxListeners(500);
export const emitLive = (e: LiveEvent) => bus.emit('live', e);
export const onLive = (fn: (e: LiveEvent) => void) => {
  bus.on('live', fn);
  return () => void bus.off('live', fn);
};
export const liveListeners = () => bus.listenerCount('live');
