/** Resend's domain API: the DNS records to add and whether they are verified. */
export type DnsRecord = { type: string; name: string; value: string; priority?: number };
export type DomainInfo = { id: string; verified: boolean; records: DnsRecord[] };
export type DomainProvider = {
  create: (name: string) => Promise<DomainInfo>;
  check: (id: string) => Promise<DomainInfo>;
};

type ResendDomain = {
  id: string;
  status?: string;
  records?: { record?: string; type: string; name: string; value: string; priority?: number }[];
};
const info = (d: ResendDomain): DomainInfo => ({
  id: d.id,
  verified: d.status === "verified",
  records: (d.records ?? []).map((r) => ({
    type: r.type,
    name: r.name,
    value: r.value,
    ...(r.priority !== undefined && { priority: r.priority }),
  })),
});

export function resendDomains(apiKey: string): DomainProvider {
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`https://api.resend.com${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend returned ${res.status}`);
    return (await res.json()) as ResendDomain;
  };
  return {
    create: async (name) =>
      info(await call("/domains", { method: "POST", body: JSON.stringify({ name }) })),
    check: async (id) => {
      // Asking Resend to look again, then reading the result.
      await call(`/domains/${id}/verify`, { method: "POST" }).catch(() => undefined);
      return info(await call(`/domains/${id}`));
    },
  };
}
