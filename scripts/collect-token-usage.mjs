#!/usr/bin/env node
// Builds the token usage snapshot of the homepage and of Valve's /home feed from count-tokens.cjs plus what it lacks:
//
//   all-agents: daily token totals across every coding agent and computer, and the rolling hours that end at
//               `generatedAt`. count-tokens.cjs writes them to ~/.local/share/token-usage/reports.tsv, before this reads
//               them; TOKEN_USAGE_REPORTS names an existing file to read instead.
//   omp:        daily request/cost estimates (local ~/.omp/stats.db, plus the Windows hosts that count-tokens.cjs could
//               reach).
//
// Each source keeps its last good days, so an offline PC or a restarting server loses nothing. The hours are only ever
// those of this run: without them the snapshot has no `tokenHours`, `tokenComputers`, `tokenHistory` or `tokenRecent`.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 31;
const KEEP_DAYS = 90;
const REPORT_FRESH_MS = 30 * 60_000;
const OUT = process.env.TOKEN_SNAPSHOT_PATH ?? join(homedir(), ".local/state/dvitash-web/token-usage.json");
const REPORTS =
  process.env.TOKEN_USAGE_REPORTS ?? join(homedir(), ".local/share/token-usage/reports.tsv");
const OMP_DB = process.env.OMP_STATS_DB ?? join(homedir(), ".omp/stats.db");
const WINDOWS_HOSTS = (process.env.TOKEN_USAGE_WINDOWS_HOSTS ?? "daniel-pc,legion").split(",").filter(Boolean);

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
// Usage is counted per minute, so a whole minute keeps the edges of the rolling hours exact.
const now = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
const since = dayKey(now - (WINDOW_DAYS - 1) * DAY_MS);

const OMP_SQL = `select date(timestamp / 1000, 'unixepoch', 'localtime') as day, count(*) as requests,
  sum(total_tokens) as tokens, sum(cost_total) as cost
  from messages where timestamp >= ${Date.parse(since) - DAY_MS} group by 1`;

function ompDays(rows) {
  return Object.fromEntries(
    rows
      .filter(({ day }) => typeof day === "string" && day >= since)
      .map(({ day, tokens, requests, cost }) => [
        day,
        { tokens: Number(tokens) || 0, requests: Number(requests) || 0, cost: Number(cost) || 0 },
      ]),
  );
}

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
  for (const line of text.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const period = line.slice(0, tab);
    const parsed = JSON.parse(line.slice(tab + 1));
    if (period === "hours") rolling = parsed;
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
    rolling,
  };
}

async function localOmp() {
  const db = new DatabaseSync(OMP_DB, { readOnly: true, timeout: 10_000 });
  try {
    return ompDays(db.prepare(OMP_SQL).all());
  } finally {
    db.close();
  }
}

function powershell(host, script) {
  const encoded = Buffer.from(`$ProgressPreference="SilentlyContinue"\n${script}`, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    execFile(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", host, `powershell -NoProfile -EncodedCommand ${encoded}`],
      { timeout: 90_000, maxBuffer: 64 << 20 },
      (error, stdout, stderr) => {
        if (error) {
          error.stderr = stderr;
          reject(error);
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

async function windowsOmp(host) {
  // count-tokens.cjs has just synced the sessions into stats.db.
  const js = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(require("node:os").homedir() + "/.omp/stats.db", { readOnly: true });
console.log(JSON.stringify(db.prepare(${JSON.stringify(OMP_SQL)}).all()));`;
  return ompDays(JSON.parse(await powershell(host, `@'\n${js}\n'@ | node -`)));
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
} catch (error) {
  const reason = String(error.stderr || error.message).trim().split("\n")[0];
  console.error(`all-agents: ${reason}; keeping data from ${previous["all-agents"]?.updatedAt ?? "never"}`);
}

const freshDevices =
  counted && counted.updated > 0 && now - counted.updated <= REPORT_FRESH_MS ? counted.devices : null;

const collectors = { "local/omp": localOmp };
for (const host of WINDOWS_HOSTS) {
  if (freshDevices?.get(host)?.state === "offline") continue;
  collectors[`${host}/omp`] = () => windowsOmp(host);
}

let localFailed = false;
await Promise.all(
  Object.entries(collectors).map(async ([name, collect]) => {
    try {
      const fresh = await collect();
      const olderDays = Object.entries(previous[name]?.days ?? {}).filter(([day]) => day < since && day >= oldest);
      sources[name] = {
        updatedAt: new Date(now).toISOString(),
        days: { ...Object.fromEntries(olderDays), ...fresh },
      };
    } catch (error) {
      if (name.startsWith("local/")) localFailed = true;
      const reason = String(error.stderr || error.message).trim().split("\n")[0];
      console.error(`${name}: ${reason}; keeping data from ${previous[name]?.updatedAt ?? "never"}`);
    }
  }),
);

const merged = {};
for (const [name, { days }] of Object.entries(sources)) {
  if (name === "all-agents") continue;
  for (const [day, usage] of Object.entries(days ?? {})) {
    const total = (merged[day] ??= { timestamp: Date.parse(day), tokens: 0, requests: 0, cost: 0 });
    total.tokens += usage.tokens;
    total.requests += usage.requests;
    total.cost += usage.cost;
  }
}

const allAgents = sources["all-agents"];
if (allAgents?.days) {
  for (const [day, usage] of Object.entries(allAgents.days)) {
    if (day < oldest) continue;
    const total = (merged[day] ??= { timestamp: Date.parse(day), tokens: 0, requests: 0, cost: 0 });
    total.tokens = Number(usage.tokens) || 0;
  }
  for (const [day, total] of Object.entries(merged)) {
    if ((!allAgents.since || day >= allAgents.since) && (!allAgents.today || day <= allAgents.today) && !Object.hasOwn(allAgents.days, day)) {
      total.tokens = 0;
    }
  }
}

// First run with both the counter and local omp down: leave the site on its fallback instead of publishing a partial chart.
if (!sources["all-agents"] && !sources["local/omp"]) process.exit(1);

const timeSeries = Object.values(merged).sort((a, b) => a.timestamp - b.timestamp);
const rolling = counted?.rolling?.end === now ? counted.rolling : null;
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(
  `${OUT}.tmp`,
  JSON.stringify(
    {
      generatedAt: new Date(now).toISOString(),
      ...(allAgents?.today ? { today: allAgents.today } : {}),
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
if (localFailed) process.exitCode = 1;
