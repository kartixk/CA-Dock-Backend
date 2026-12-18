import { PrismaClient } from "@prisma/client";
import { scopeArgs } from "./tenant.js";

export function createDb(url: string) {
  const system = new PrismaClient({ datasourceUrl: url });

  return {
    /**
     * The only database access for tenant data: firm_id is added to every query.
     * Raw SQL is not exposed because it would skip that filter.
     */
    forFirm(ctx: { firmId: string }) {
      const { firmId } = ctx;
      if (!firmId) throw new Error("forFirm needs a firmId");
      const scoped = system.$extends({
        query: {
          $allModels: {
            $allOperations({ model, operation, args, query }) {
              return query(
                scopeArgs(model, operation, args as Record<string, unknown>, firmId) as typeof args,
              );
            },
          },
        },
      });
      return scoped as unknown as Omit<
        typeof scoped,
        "$queryRaw" | "$queryRawUnsafe" | "$executeRaw" | "$executeRawUnsafe"
      >;
    },
    /**
     * Unscoped. Only for code that runs before a firm is known (login, invite, upload link),
     * the platform console, jobs and seed. Restricted by lint.
     */
    system,
    ping: async () => {
      await system.$queryRaw`SELECT 1`;
    },
    /**
     * Runs `work` only if no other copy of the backend holds this lock. The lock is tied to a
     * transaction, so it also works through a connection pooler and is dropped if we crash.
     */
    withAdvisoryLock: async (lockId: number, work: () => Promise<void>) => {
      await system.$transaction(
        async (tx) => {
          const [row] = await tx.$queryRaw<
            { ok: boolean }[]
          >`SELECT pg_try_advisory_xact_lock(${lockId}) AS ok`;
          if (row?.ok) await work();
        },
        { timeout: 120_000, maxWait: 10_000 },
      );
    },
    close: () => system.$disconnect(),
  };
}

export type Db = ReturnType<typeof createDb>;
export type FirmDb = ReturnType<Db["forFirm"]>;
