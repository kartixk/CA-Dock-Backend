export type Ping = () => Promise<void>;

export async function checkHealth(ping: Ping, timeoutMs = 3000) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("database ping timed out")), timeoutMs);
  });
  try {
    await Promise.race([ping(), timeout]);
    return { ok: true as const };
  } catch (error) {
    return { ok: false as const, error };
  } finally {
    clearTimeout(timer);
  }
}
