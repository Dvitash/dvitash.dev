#!/usr/bin/env node
// Builds the token usage snapshot of the homepage and of Valve's /home feed from what count-tokens.cjs counts:
//
//   all-agents:     daily token totals across every coding agent and computer, and the rolling hours that end at
//                   `generatedAt`.
//   <computer>/omp: daily OMP requests and cost of each computer.
//
// count-tokens.cjs writes both to ~/.local/share/token-usage/reports.tsv before this reads them; TOKEN_USAGE_REPORTS
// names an existing file to read instead.
//
// Each source keeps its last good days, so an offline PC or a restarting server loses nothing. The hours are only ever
// those of this run: without them the snapshot has no `tokenHours`, `tokenComputers`, `tokenHistory` or `tokenRecent`.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 31;
const KEEP_DAYS = 90;
const OUT = process.env.TOKEN_SNAPSHOT_PATH ?? join(homedir(), ".local/state/dvitash-web/token-usage.json");
const REPORTS =
  process.env.TOKEN_USAGE_REPORTS ?? join(homedir(), ".local/share/token-usage/reports.tsv");
const WINDOWS_HOSTS = (process.env.TOKEN_USAGE_WINDOWS_HOSTS ?? "daniel-pc,legion").split(",").filter(Boolean);

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
// Usage is counted per minute, so a whole minute keeps the edges of the rolling hours exact.
const now = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
const since = dayKey(now - (WINDOW_DAYS - 1) * DAY_MS);

/** Runs the counter and replaces the reports only when it succeeds. */
function countTokens() {
  mkdirSync(dirname(REPORTS), { recursive: true, mode: 0o700 });
  const text = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "count-tokens.cjs"), "--refresh", dirname(REPORTS)],
    {
      input: JSON.stringify({ hosts: WINDOWS_HOSTS.map((host) => ({ host, name: host })), end: now }),
      stdio: ["pipe", "pipe", "inherit"],
      maxBuffer: 16 << 20,
    },
  );
  writeFileSync(`${REPORTS}.next`, text, { mode: 0o600 });
  readReport(`${REPORTS}.next`, "");
  renameSync(`${REPORTS}.next`, REPORTS);
}

function readReport(reportsPath, oldestDay) {
  const text = readFileSync(reportsPath, "utf8");
  let report = null;
  let rolling = null;
  let omp = {};
  for (const line of text.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const period = line.slice(0, tab);
    const parsed = JSON.parse(line.slice(tab + 1));
    if (period === "hours") rolling = parsed;
    if (period === "omp") omp = parsed;
    if (!Array.isArray(parsed?.days) || typeof parsed?.today !== "string") continue;
    report = parsed;
    if (period === "0") break;
  }
  if (!report) throw new Error("no valid report found");
  const days = {};
  for (const entry of report.days) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const [day, tokens] = entry;
    if (day < oldestDay) continue;
    days[day] = { tokens: Number(tokens) || 0 };
  }
  const devices = new Map();
  for (const d of report.usage?.devices ?? []) {
    if (typeof d?.id === "string") devices.set(d.id, d);
  }
  return {
    updated: Number(report.updated) || 0,
    since: typeof report.since === "string" ? report.since : "",
    today: report.today,
    days,
    devices,
    omp,
    rolling,
  };
}

let previous = {};
try {
  previous = JSON.parse(readFileSync(OUT, "utf8")).sources ?? {};
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const sources = { ...previous };
const oldest = dayKey(now - KEEP_DAYS * DAY_MS);

let counted = null;
try {
  if (!process.env.TOKEN_USAGE_REPORTS) countTokens();
  counted = readReport(REPORTS, oldest);
  sources["all-agents"] = {
    updatedAt: new Date(counted.updated || now).toISOString(),
    since: counted.since,
    today: counted.today,
    days: counted.days,
  };
  // A computer the counter has no requests for yet, or an offline PC, keeps what it had.
  for (const [id, days] of Object.entries(counted.omp)) {
    const name = `${id}/omp`;
    const olderDays = Object.entries(previous[name]?.days ?? {}).filter(([day]) => day < since && day >= oldest);
    const fresh = Object.entries(days)
      .filter(([day]) => day >= since)
      .map(([day, [requests, cost]]) => [day, { requests, cost }]);
    sources[name] = {
      updatedAt: new Date(counted.devices.get(id)?.updated || now).toISOString(),
      days: Object.fromEntries([...olderDays, ...fresh]),
    };
  }
  if (counted.devices.get("local")?.state === "error") process.exitCode = 1;
} catch (error) {
  const reason = String(error.stderr || error.message).trim().split("\n")[0];
  console.error(`all-agents: ${reason}; keeping data from ${previous["all-agents"]?.updatedAt ?? "never"}`);
  process.exitCode = 1;
}

// The counter never ran: leave the site on its fallback instead of publishing a partial chart.
const allAgents = sources["all-agents"];
if (!allAgents) process.exit(1);

// Tokens come from the counter alone, requests and cost from each computer's OMP.
const merged = {};
for (const [name, { days }] of Object.entries(sources)) {
  for (const [day, usage] of Object.entries(days ?? {})) {
    if (day < oldest) continue;
    const total = (merged[day] ??= { timestamp: Date.parse(day), tokens: 0, requests: 0, cost: 0 });
    if (name === "all-agents") total.tokens = Number(usage.tokens) || 0;
    else {
      total.requests += usage.requests;
      total.cost += usage.cost;
    }
  }
}

const timeSeries = Object.values(merged).sort((a, b) => a.timestamp - b.timestamp);
const rolling = counted?.rolling?.end === now ? counted.rolling : null;
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(
  `${OUT}.tmp`,
  JSON.stringify(
    {
      generatedAt: new Date(now).toISOString(),
      ...(allAgents.today ? { today: allAgents.today } : {}),
      timeSeries,
      ...(rolling
        ? {
            tokenHours: rolling.hours,
            tokenComputers: rolling.computers,
            tokenHistory: rolling.history,
            tokenRecent: rolling.recent,
          }
        : {}),
      sources,
    },
    null,
    1,
  ),
);
renameSync(`${OUT}.tmp`, OUT);
