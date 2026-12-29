#!/usr/bin/env node
// Builds the homepage token usage snapshot from count-tokens.cjs plus what it lacks:
//
//   all-agents: daily token totals across every coding agent and computer. count-tokens.cjs writes them to
//               ~/.local/share/token-usage/reports.tsv, before this reads them; TOKEN_USAGE_REPORTS names an existing file to
//               read instead.
//   omp:        daily request/cost estimates and UTC hourly buckets (local ~/.omp/stats.db, plus the
//               Windows hosts that count-tokens.cjs could reach).
//
// Each source keeps its last good days and hours, so an offline PC or a restarting server loses nothing.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 31;
const KEEP_DAYS = 90;
const WINDOW_HOURS = 25;
const KEEP_HOURS = 48;
const REPORT_FRESH_MS = 30 * 60_000;
const OUT = process.env.TOKEN_SNAPSHOT_PATH ?? join(homedir(), ".local/state/dvitash-web/token-usage.json");
const REPORTS =
  process.env.TOKEN_USAGE_REPORTS ?? join(homedir(), ".local/share/token-usage/reports.tsv");
const OMP_DB = process.env.OMP_STATS_DB ?? join(homedir(), ".omp/stats.db");
const WINDOWS_HOSTS = (process.env.TOKEN_USAGE_WINDOWS_HOSTS ?? "daniel-pc,legion").split(",").filter(Boolean);

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const hourKey = (ms) => `${new Date(ms).toISOString().slice(0, 13)}:00:00Z`;
const now = Date.now();
const since = dayKey(now - (WINDOW_DAYS - 1) * DAY_MS);
const currentHourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
const sinceHourMs = currentHourMs - (WINDOW_HOURS - 1) * HOUR_MS;
const sinceHour = hourKey(sinceHourMs);
const oldestHour = hourKey(currentHourMs - (KEEP_HOURS - 1) * HOUR_MS);

const OMP_SQL = `select date(timestamp / 1000, 'unixepoch', 'localtime') as day, count(*) as requests,
  sum(total_tokens) as tokens, sum(cost_total) as cost
  from messages where timestamp >= ${Date.parse(since) - DAY_MS} group by 1`;
const OMP_HOUR_SQL = `select strftime('%Y-%m-%dT%H:00:00Z', timestamp / 1000, 'unixepoch') as hour, count(*) as requests,
  sum(total_tokens) as tokens, sum(cost_total) as cost
  from messages where timestamp >= ${sinceHourMs} group by 1`;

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
      input: JSON.stringify({ hosts: WINDOWS_HOSTS.map((host) => ({ host, name: host })) }),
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
  for (const line of text.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const period = line.slice(0, tab);
    const parsed = JSON.parse(line.slice(tab + 1));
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
  };
}

function ompHours(rows) {
  return Object.fromEntries(
    rows
      .filter(({ hour }) => typeof hour === "string" && hour >= sinceHour)
      .map(({ hour, tokens, requests, cost }) => [
        hour,
        { tokens: Number(tokens) || 0, requests: Number(requests) || 0, cost: Number(cost) || 0 },
      ]),
  );
}

async function localOmp() {
  const db = new DatabaseSync(OMP_DB, { readOnly: true, timeout: 10_000 });
  try {
    return {
      days: ompDays(db.prepare(OMP_SQL).all()),
      hours: ompHours(db.prepare(OMP_HOUR_SQL).all()),
    };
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
  // `omp stats --json` syncs new sessions into stats.db but only reports the last day, so query the database.
  const js = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(require("node:os").homedir() + "/.omp/stats.db", { readOnly: true });
console.log(JSON.stringify({
  days: db.prepare(${JSON.stringify(OMP_SQL)}).all(),
  hours: db.prepare(${JSON.stringify(OMP_HOUR_SQL)}).all(),
}));`;
  const result = JSON.parse(await powershell(host, `omp stats --json | Out-Null\n@'\n${js}\n'@ | node -`));
  return { days: ompDays(result.days), hours: ompHours(result.hours) };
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
  if (freshDevices?.get(host)?.state === "offline") {
    const key = `${host}/omp`;
    if (sources[key]?.hours) {
      sources[key] = {
        ...sources[key],
        hours: Object.fromEntries(Object.entries(sources[key].hours).filter(([hour]) => hour >= oldestHour)),
      };
    }
    continue;
  }
  collectors[`${host}/omp`] = () => windowsOmp(host);
}

let localFailed = false;
await Promise.all(
  Object.entries(collectors).map(async ([name, collect]) => {
    try {
      const fresh = await collect();
      const olderDays = Object.entries(previous[name]?.days ?? {}).filter(([day]) => day < since && day >= oldest);
      const prevHours = previous[name]?.hours;
      let hours;
      if (fresh.hours) {
        const olderHours = Object.entries(prevHours ?? {}).filter(([hour]) => hour < sinceHour && hour >= oldestHour);
        hours = { ...Object.fromEntries(olderHours), ...fresh.hours };
      } else if (prevHours) {
        hours = Object.fromEntries(Object.entries(prevHours).filter(([hour]) => hour >= oldestHour));
      }
      sources[name] = {
        updatedAt: new Date(now).toISOString(),
        days: { ...Object.fromEntries(olderDays), ...fresh.days },
        ...(hours ? { hours } : {}),
      };
    } catch (error) {
      if (name.startsWith("local/")) localFailed = true;
      const reason = String(error.stderr || error.message).trim().split("\n")[0];
      console.error(`${name}: ${reason}; keeping data from ${previous[name]?.updatedAt ?? "never"}`);
    }
  }),
);

const merged = {};
const mergedHours = {};
for (const [name, { days, hours }] of Object.entries(sources)) {
  if (name === "all-agents") continue;
  for (const [day, usage] of Object.entries(days ?? {})) {
    const total = (merged[day] ??= { timestamp: Date.parse(day), tokens: 0, requests: 0, cost: 0 });
    total.tokens += usage.tokens;
    total.requests += usage.requests;
    total.cost += usage.cost;
  }
  for (const [hour, usage] of Object.entries(hours ?? {})) {
    if (hour < oldestHour) continue;
    const total = (mergedHours[hour] ??= { timestamp: Date.parse(hour), tokens: 0, requests: 0, cost: 0 });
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
const hourlySeries = Object.values(mergedHours).sort((a, b) => a.timestamp - b.timestamp);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(
  `${OUT}.tmp`,
  JSON.stringify(
    {
      generatedAt: new Date(now).toISOString(),
      ...(allAgents?.today ? { today: allAgents.today } : {}),
      timeSeries,
      hourlySeries,
      sources,
    },
    null,
    1,
  ),
);
renameSync(`${OUT}.tmp`, OUT);
if (localFailed) process.exitCode = 1;
