import { createHash } from "node:crypto";
import { normalizeHostname, parentDomain, registrableDomain } from "@millionsend/core/org-domain";
import {
  checkDnsRecords,
  type DmarcLookup,
  type DnsRecord,
  dnsRecordsForDomain,
  lookupDmarc,
  nodeDnsResolver,
  parseDmarcRecord,
} from "@millionsend/ses";
import { TRPCError } from "@trpc/server";
import {
  cloudflareZone,
  configuredProvider,
  type ExistingRecord,
  vercelZone,
} from "./dns-providers";
import type { DomainsSesDeps } from "./routers/domains";

/** Walk up to the first zone cut, stopping at the registrable domain. */
export async function resolveZone(domain: string, resolve: DomainsSesDeps["resolveNs"]) {
  const root = registrableDomain(domain);
  for (let zone: string | null = domain; zone; zone = parentDomain(zone)) {
    try {
      const hosts = await resolve(zone);
      if (hosts.length) return { zone, hosts: hosts.map(normalizeHostname) };
    } catch (error) {
      // Only a definitive negative answer allows trying the parent zone.
      if (
        !(
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOTFOUND" || error.code === "ENODATA")
        )
      )
        throw error;
    }
    if (zone === root) break;
  }
  return null;
}

// A new p=none at a nested sender can shadow a stricter intermediate
// policy. Check every parent through the registrable domain before writing.
async function setupDmarc(domain: string, dns: DomainsSesDeps["dns"]): Promise<DmarcLookup> {
  const root = registrableDomain(domain);
  const names: string[] = [];
  for (let name: string | null = domain; name; name = parentDomain(name)) {
    if (names.length === 8) return { status: "unknown" };
    names.push(name);
    if (name === root) break;
  }
  const checks = await Promise.all(names.map((name) => lookupDmarc(name, name, dns)));
  return checks.find((check) => check.status !== "missing") ?? { status: "missing" };
}

function textValue(value: string) {
  return value
    .trim()
    .replace(/^"(.*)"$/s, "$1")
    .replace(/"\s*"/g, "")
    .trim();
}

function actionFor(
  row: DnsRecord,
  current: ExistingRecord[],
  dmarc: DmarcLookup,
): "keep" | "conflict" | "create" {
  if (row.group === "dmarc" && dmarc.status !== "missing") return "keep";
  // A delegation one label above the selector also moves DKIM out of this zone.
  if (
    row.group === "verification" &&
    current.some((r) => r.type === "NS" && r.name === parentDomain(row.name))
  )
    return "conflict";
  const host = current.filter((r) => r.name === row.name);
  if (host.some((r) => r.type === "CNAME" || r.type === "ALIAS" || r.type === "NS"))
    return "conflict";
  const same = host.filter((r) => r.type === row.type);
  // An address-only host can receive mail by implicit MX (RFC 5321).
  if (row.type === "MX" && !same.length && host.some((r) => r.type === "A" || r.type === "AAAA"))
    return "conflict";
  if (!same.length) return "create";
  const [existing] = same;
  if (!existing || same.length !== 1) return "conflict";
  if (row.type === "MX") {
    return normalizeHostname(existing.value) === row.value && existing.priority === row.priority
      ? "keep"
      : "conflict";
  }
  const value = textValue(existing.value);
  if (row.group === "dmarc" && parseDmarcRecord(value)) return "keep";
  return value === row.value ? "keep" : "conflict";
}

interface SendingDomain {
  name: string;
  region: string;
  dkimSelector: string | null;
  dkimPublicKey: string | null;
  mailFromSubdomain: string;
}

export async function prepareDns(domain: SendingDomain, deps: DomainsSesDeps) {
  try {
    const authority = await resolveZone(domain.name, deps.resolveNs);
    if (!authority || !domain.dkimSelector || !domain.dkimPublicKey) throw new Error();
    const { zone, hosts } = authority;
    const provider = configuredProvider(hosts);
    if (!provider) throw new Error();

    const expected = dnsRecordsForDomain({
      domain: domain.name,
      region: domain.region,
      dkimSelector: domain.dkimSelector,
      dkimPublicKey: domain.dkimPublicKey,
      mailFromSubdomain: domain.mailFromSubdomain,
    });
    const [client, dmarc] = await Promise.all([
      provider === "Cloudflare"
        ? cloudflareZone(zone, [...expected.map((row) => row.name), `_domainkey.${domain.name}`])
        : vercelZone(zone),
      setupDmarc(domain.name, deps.dns),
    ]);
    const records = expected.map((record) => {
      const row = {
        ...record,
        value: record.type === "TXT" ? textValue(record.value) : record.value,
      };
      return { ...row, action: actionFor(row, client.records, dmarc) };
    });
    // An effective wildcard MX is absent from an exact-name API query.
    // Avoid shadowing it even when the new MX would have the same target.
    const mx = records.find((row) => row.type === "MX" && row.action === "create");
    if (mx) {
      const [live] = await checkDnsRecords([mx], deps.dns ?? nodeDnsResolver);
      if (live !== "missing") mx.action = "conflict";
    }
    const preview = { provider, zone, records, dmarc };
    const revision = createHash("sha256").update(JSON.stringify(preview)).digest("hex");
    return {
      preview: { ...preview, revision },
      async apply(confirmed: string) {
        if (confirmed !== revision || records.some((row) => row.action === "conflict")) {
          throw new TRPCError({ code: "CONFLICT" });
        }
        // No rollback by deletion. A retry re-reads the zone and skips records
        // that made it through, even if a provider timed out after accepting one.
        const created: string[] = [];
        for (const row of records) {
          if (row.action !== "create") continue;
          try {
            await client.create(row);
            created.push(`${row.type} ${row.name}`);
          } catch {
            return { created, complete: false };
          }
        }
        return { created, complete: true };
      },
    };
  } catch {
    throw new TRPCError({ code: "BAD_GATEWAY", message: "Cannot read DNS zone" });
  }
}
