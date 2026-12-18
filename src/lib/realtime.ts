/**
 * How a module pushes something to connected browsers without knowing about Socket.IO.
 * Only rooms are used (never a list of sockets in memory), so a Redis adapter can be added
 * later and several backend copies will still reach every browser (ARCH section 25).
 */
export type Realtime = {
  /** Send an event to everyone in a room, e.g. `channel:<id>` or `user:<id>`. */
  publish: (room: string, event: string, payload: unknown) => void;
  /** Put every open connection of a user into a room. */
  join: (userId: string, room: string) => void;
};

export const noRealtime: Realtime = { publish: () => undefined, join: () => undefined };

/** The app is built before the socket server exists, so the connection is made afterwards. */
export function lateRealtime() {
  let target: Realtime = noRealtime;
  return {
    realtime: {
      publish: (room, event, payload) => target.publish(room, event, payload),
      join: (userId, room) => target.join(userId, room),
    } satisfies Realtime,
    bind: (real: Realtime) => void (target = real),
  };
}
