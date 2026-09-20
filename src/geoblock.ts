import { config } from "./config.js";

export interface GeoblockStatus {
  blocked: boolean;
  country?: string;
  region?: string;
  checkedAt: string;
}

export async function fetchGeoblock(): Promise<GeoblockStatus> {
  const r = await fetch(config.geoUrl, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`Geoblock check failed: HTTP ${r.status}`);
  const data = (await r.json()) as { blocked?: boolean; country?: string; region?: string };
  return {
    blocked: Boolean(data.blocked),
    country: data.country,
    region: data.region,
    checkedAt: new Date().toISOString(),
  };
}

export async function checkGeoblock(): Promise<GeoblockStatus> {
  const status = await fetchGeoblock();
  if (status.blocked) {
    throw new Error(`Trading unavailable from this IP (${status.country ?? "?"}/${status.region ?? "?"}).`);
  }
  console.log(`[geo] API says this runtime IP is not blocked (${status.country ?? "?"}/${status.region ?? "?"}).`);
  return status;
}
