import { env } from "@millionsend/config";
import { normalizeHostname } from "@millionsend/core/org-domain";
import type { DnsRecord } from "@millionsend/ses";
import { z } from "zod";

// The manual DNS hint is deliberately loose. Automation requires unanimous
// authoritative nameservers and a credential for that specific provider.
export function configuredProvider(hosts: string[] | undefined) {
  if (env.IS_CLOUD || !hosts?.length) return null;
  if (env.DNS_CLOUDFLARE_API_TOKEN && hosts.every((host) => host.endsWith(".ns.cloudflare.com")))
    return "Cloudflare";
  if (env.DNS_VERCEL_TOKEN && hosts.every((host) => host.endsWith(".vercel-dns.com")))
    return "Vercel";
  return null;
}

const record = z.object({
  name: z.string(),
  type: z.string(),
  priority: z.number().nullish(),
});

export interface ExistingRecord {
  name: string;
  type: string;
  value: string;
  priority?: number | null | undefined;
}

interface Zone {
  records: ExistingRecord[];
  create(row: DnsRecord): Promise<void>;
}

// Only the fixed API origins below ever receive credentials. Never forward a
// provider's response body (which can include unrelated DNS records) to tRPC.
async function request(url: URL, token: string, body?: object): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error("DNS request failed");
  return response.json();
}

const cloudflareZones = z.object({
  success: z.literal(true),
  result: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9]+$/), name: z.string() })).length(1),
});
const cloudflareRecords = z.object({
  success: z.literal(true),
  result: z.array(record.extend({ content: z.string() })),
  result_info: z.object({ total_pages: z.number().max(1) }),
});

export async function cloudflareZone(zone: string, names: string[]): Promise<Zone> {
  const token = env.DNS_CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("Cloudflare unavailable");
  const url = new URL("https://api.cloudflare.com/client/v4/zones");
  url.searchParams.set("name", zone);
  url.searchParams.set("status", "active");
  const [match] = cloudflareZones.parse(await request(url, token)).result;
  if (!match || match.name !== zone) throw new Error("Zone not found");

  const endpoint = new URL(`${url.origin}${url.pathname}/${match.id}/dns_records`);
  // Query only the relevant hosts and fail closed on a truncated record set.
  const groups = await Promise.all(
    [...new Set(names)].map(async (name) => {
      const query = new URL(endpoint);
      query.searchParams.set("name", name);
      query.searchParams.set("per_page", "100");
      const page = cloudflareRecords.parse(await request(query, token));
      return page.result.map(({ name, type, priority, content }) => ({
        name: normalizeHostname(name),
        type,
        priority,
        value: content,
      }));
    }),
  );
  return {
    records: groups.flat(),
    async create({ name, type, value, priority }) {
      // The generated TXT values are ASCII. Cloudflare expects DNS presentation
      // format with each character-string at most 255 octets long.
      const content =
        type === "TXT"
          ? value
              .match(/.{1,255}/g)
              ?.map((part) => `"${part}"`)
              .join(" ")
          : value;
      const result = await request(endpoint, token, { name, type, content, priority, ttl: 300 });
      z.object({ success: z.literal(true) }).parse(result);
    },
  };
}

const vercelRecords = z.object({
  records: z.array(record.extend({ value: z.string(), mxPriority: z.number().nullish() })),
  pagination: z.object({ next: z.number().nullable() }).optional(),
});

export async function vercelZone(zone: string): Promise<Zone> {
  const token = env.DNS_VERCEL_TOKEN;
  if (!token) throw new Error("Vercel unavailable");
  const read = new URL(`https://api.vercel.com/v5/domains/${encodeURIComponent(zone)}/records`);
  const write = new URL(`https://api.vercel.com/v2/domains/${encodeURIComponent(zone)}/records`);
  if (env.DNS_VERCEL_TEAM_ID) {
    for (const url of [read, write]) url.searchParams.set("teamId", env.DNS_VERCEL_TEAM_ID);
  }
  read.searchParams.set("limit", "100");
  const records: ExistingRecord[] = [];
  for (let index = 0; ; index++) {
    if (index >= 20) throw new Error("Too many DNS pages");
    const page = vercelRecords.parse(await request(read, token));
    for (const { name, type, value, mxPriority, priority } of page.records) {
      // Vercel may also return the priority inline as "10 mx.example.com.".
      const inline = type === "MX" && /^(\d+)\s+(\S+)$/.exec(value);
      const explicit = mxPriority ?? priority;
      const encoded = inline ? Number(inline[1]) : null;
      records.push({
        name: name && name !== "@" ? `${normalizeHostname(name)}.${zone}` : zone,
        type,
        value: inline ? (inline[2] ?? value) : value,
        priority:
          encoded !== null && explicit != null && encoded !== explicit
            ? null
            : (explicit ?? encoded),
      });
    }
    const next = page.pagination?.next;
    if (!next) break;
    read.searchParams.set("until", String(next));
  }
  return {
    records,
    async create({ name, type, value, priority }) {
      const result = await request(write, token, {
        name: name.slice(0, -zone.length - 1),
        type,
        value,
        mxPriority: priority,
        ttl: 300,
      });
      z.object({ uid: z.string() }).parse(result);
    },
  };
}
