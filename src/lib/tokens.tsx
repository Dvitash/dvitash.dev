import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clamp } from "./utils";
import type { TokenDay } from "./token-format";
import snapshot from "./token-snapshot.json";

export interface TokenActivity {
  bars: Array<TokenDay>;
  totalTokens: number;
  totalRequests: number;
  totalCost: number;
}

const LAST_DAYS = 30;
const STATS_BASE =
  process.env.OMP_STATS_BASE_URL ?? "http://127.0.0.1:3847";

interface Bucket {
  timestamp: number;
  tokens: number;
  requests: number;
  cost: number;
}

function toDateKey(ts: number): string {
  return new Date(ts).toISOString().split("T")[0];
}

function buildActivity(buckets: Array<Bucket>, endDay?: string): TokenActivity {
  const byDate = new Map<string, Bucket>();
  for (const b of buckets) {
    byDate.set(toDateKey(b.timestamp), b);
  }

  const bars: Array<TokenDay> = [];
  const today =
    typeof endDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(endDay)
      ? new Date(`${endDay}T00:00:00Z`)
      : new Date();
  let max = 0;

  for (let i = LAST_DAYS - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setUTCDate(d.getUTCDate() - i);
    const key = toDateKey(d.getTime());
    const b = byDate.get(key);
    const tokens = b?.tokens ?? 0;
    if (tokens > max) max = tokens;
    bars.push({
      date: key,
      tokens,
      requests: b?.requests ?? 0,
      cost: b?.cost ?? 0,
      opacity: 0,
    });
  }

  // sqrt curve: counts span ~100M–5B, linear would crush small days to black
  let totalTokens = 0;
  let totalRequests = 0;
  let totalCost = 0;
  for (const day of bars) {
    day.opacity =
      day.tokens > 0 && max > 0
        ? clamp(0.25 + 0.75 * Math.sqrt(day.tokens / max), 0, 1)
        : 0.1;
    totalTokens += day.tokens;
    totalRequests += day.requests;
    totalCost += day.cost;
  }

  return { bars, totalTokens, totalRequests, totalCost };
}

async function fetchLiveBuckets(): Promise<Array<Bucket>> {
  const res = await fetch(`${STATS_BASE}/api/stats/overview?range=30d`, {
    headers: { Accept: "application/json" },
    next: { revalidate: 600 },
  });
  if (!res.ok) throw new Error(`stats ${res.status}`);
  const json = await res.json();
  if (!json?.timeSeries) throw new Error("bad stats payload");
  return json.timeSeries as Array<Bucket>;
}

export async function fetchTokenActivity(): Promise<TokenActivity> {
  // 1. every agent's usage, merged by scripts/collect-token-usage.mjs on a timer
  const snapshotPath =
    process.env.TOKEN_SNAPSHOT_PATH ??
    join(homedir(), ".local/state/dvitash-web/token-usage.json");
  try {
    const json = JSON.parse(readFileSync(snapshotPath, "utf-8"));
    if (json?.timeSeries) {
      return buildActivity(
        json.timeSeries as Array<Bucket>,
        typeof json.today === "string" ? json.today : undefined,
      );
    }
  } catch {
    // fall through to live fetch
  }
  // 2. omp-only live stats server, when the collector has never run.
  // omp-stats restarts hourly, so retry once to ride out the restart gap.
  try {
    return buildActivity(await fetchLiveBuckets());
  } catch (err) {
    await sleep(3000);
    try {
      return buildActivity(await fetchLiveBuckets());
    } catch {
      // The committed snapshot is weeks old and renders as 0 for the last 30 days.
      // At runtime, throw instead: a failed ISR revalidation keeps serving the last good page.
      if (process.env.NEXT_PHASE !== "phase-production-build") throw err;
    }
  }
  // 3. build without a stats server: committed snapshot so the build succeeds.
  const buckets = (snapshot as { timeSeries: Array<Bucket> }).timeSeries;
  return buildActivity(buckets);
}
