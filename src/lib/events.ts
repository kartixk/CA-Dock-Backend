/** Something a user did, published by one module and recorded by another. */
export type ActivityEvent = {
  action: string;
  clientId?: string;
  projectId?: string;
  meta?: Record<string, string | number>;
};

/** `userId` is absent when a client acts through an upload link. */
export type Actor = { firmId: string; userId?: string };

type Handler = (ctx: Actor, event: ActivityEvent) => Promise<void>;

/** One instance per app. Handlers are awaited so the record exists when the request answers. */
export function createEvents() {
  const handlers: Handler[] = [];
  return {
    on: (handler: Handler) => void handlers.push(handler),
    emit: async (ctx: Actor, event: ActivityEvent) => {
      for (const handler of handlers) await handler(ctx, event);
    },
  };
}

export type Events = ReturnType<typeof createEvents>;
