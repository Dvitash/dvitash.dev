#!/usr/bin/env node
// Merges daily and hourly token usage from every coding agent into the file the homepage chart
// and Pi Roam's token timeline read.
//
//   omp:     ~/.omp/stats.db
//   T3 Code: `t3 usage cost` for daily buckets (scans Claude Code, Codex, OpenCode and Antigravity
//            transcripts, whether or not T3 Code started the session), plus T3's persisted scan,
//            Antigravity, and OpenCode caches for UTC hourly buckets.
//
// omp keeps its own transcripts, which T3 Code does not scan, so the two add up. The one exception
// is omp driving the Antigravity CLI, which leaves a transcript in both; that is far below 0.1%.
// Days and hours are UTC, matching `t3 usage`.
// Each source keeps its last good days and hours, so an offline PC or a restarting server loses nothing.
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const run = promisify(execFile);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 31;
const KEEP_DAYS = 90;
const WINDOW_HOURS = 25;
const KEEP_HOURS = 48;
const T3_HOURS_MARKER = "__T3_HOURS__";
const OUT = process.env.TOKEN_SNAPSHOT_PATH ?? join(homedir(), ".local/state/dvitash-web/token-usage.json");
const T3_USERDATA_DIR =
  process.env.T3_USERDATA_DIR ??
  (process.env.T3CODE_HOME ? join(process.env.T3CODE_HOME, "userdata") : join(homedir(), ".t3", "userdata"));
const WINDOWS_HOSTS = (process.env.TOKEN_USAGE_WINDOWS_HOSTS ?? "daniel-pc,legion").split(",").filter(Boolean);

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const hourKey = (ms) => `${new Date(ms).toISOString().slice(0, 13)}:00:00Z`;
const now = Date.now();
const since = dayKey(now - (WINDOW_DAYS - 1) * DAY_MS);
const until = dayKey(now);
const currentHourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
const sinceHourMs = currentHourMs - (WINDOW_HOURS - 1) * HOUR_MS;
const maxHourMs = currentHourMs + HOUR_MS;
const sinceHour = hourKey(sinceHourMs);
const oldestHour = hourKey(currentHourMs - (KEEP_HOURS - 1) * HOUR_MS);

const OMP_SQL = `select date(timestamp / 1000, 'unixepoch') as day, count(*) as requests,
  sum(total_tokens) as tokens, sum(cost_total) as cost
  from messages where timestamp >= ${Date.parse(since)} group by 1`;
const OMP_HOUR_SQL = `select strftime('%Y-%m-%dT%H:00:00Z', timestamp / 1000, 'unixepoch') as hour, count(*) as requests,
  sum(total_tokens) as tokens, sum(cost_total) as cost
  from messages where timestamp >= ${sinceHourMs} group by 1`;

function ompDays(rows) {
  return Object.fromEntries(
    rows.map(({ day, tokens, requests, cost }) => [
      day,
      { tokens: Number(tokens) || 0, requests: Number(requests) || 0, cost: Number(cost) || 0 },
    ]),
  );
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

function t3Days(stdout) {
  const report = JSON.parse(stdout);
  if (!Array.isArray(report.buckets)) throw new Error("unexpected `t3 usage` output");
  const days = {};
  for (const { day, totals, records, costUsd } of report.buckets) {
    const total = (days[day] ??= { tokens: 0, requests: 0, cost: 0 });
    // reasoningTokens are already part of outputTokens
    total.tokens +=
      totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens + totals.outputTokens;
    total.requests += records;
    total.cost += costUsd;
  }
  return days;
}

// Self-contained so the exact same parser runs both locally and inside `node -` on Windows hosts.
function readT3HoursFromCaches(fsMod, pathMod, userdataDir, cutoffMs, maxMs) {
  const HOUR = 3_600_000;
  const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const rec = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
  const safeJson = (filePath) => {
    try {
      return rec(JSON.parse(fsMod.readFileSync(filePath, "utf8")));
    } catch {
      return null;
    }
  };
  const seen = new Set();
  const hours = {};
  let parsedAny = false;

  const recordUsage = (provider, ts, tokens, dedupeKey, reportedCost) => {
    if (!Number.isFinite(ts) || ts < cutoffMs || ts >= maxMs) return;
    if (typeof dedupeKey === "string" && dedupeKey.length > 0) {
      const key = `${provider}\0${dedupeKey}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    const hour = `${new Date(Math.floor(ts / HOUR) * HOUR).toISOString().slice(0, 13)}:00:00Z`;
    const prev = (hours[hour] ??= { tokens: 0, requests: 0, cost: 0 });
    prev.tokens += Math.max(0, finite(tokens));
    prev.requests += 1;
    prev.cost += Math.max(0, finite(reportedCost));
  };

  let scanBasePath = null;
  try {
    let bestVersion = -1;
    for (const name of fsMod.readdirSync(userdataDir)) {
      const match = /^usage-scan-cache-v(\d+)\.json$/.exec(name);
      if (!match) continue;
      const version = Number(match[1]);
      if (version > bestVersion) {
        bestVersion = version;
        scanBasePath = pathMod.join(userdataDir, name);
      }
    }
  } catch {
    return null;
  }

  // 1. Transcript scan cache + .changes overlay (Claude, Codex, Pi, Grok, etc.).
  const scanFiles = new Map();
  for (const filePath of scanBasePath ? [scanBasePath, `${scanBasePath}.changes`] : []) {
    const doc = safeJson(filePath);
    const files = doc ? rec(doc.files) : null;
    if (!files) continue;
    parsedAny = true;
    for (const [p, entry] of Object.entries(files)) {
      if (entry === null) {
        scanFiles.delete(p);
      } else {
        const file = rec(entry);
        if (file) scanFiles.set(p, file);
      }
    }
  }
  for (const file of scanFiles.values()) {
    const provider = typeof file.p === "string" ? file.p : "unknown";
    for (const key of ["r", "t"]) {
      const rows = file[key];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        // Skip 3-element CopyRange pointers; their target file is already in scanFiles and deduped.
        if (!Array.isArray(row) || row.length < 11) continue;
        recordUsage(provider, finite(row[0]), finite(row[3]) + finite(row[4]) + finite(row[5]) + finite(row[6]), row[8], row[9]);
      }
    }
  }

  // 2. Antigravity SQLite usage cache.
  const agDoc = safeJson(pathMod.join(userdataDir, "usage-antigravity-cache-v1.json"));
  const agDbs = agDoc ? rec(agDoc.databases) : null;
  if (agDbs) {
    parsedAny = true;
    for (const entry of Object.values(agDbs)) {
      const candidates = rec(entry)?.c;
      if (!Array.isArray(candidates)) continue;
      for (const row of candidates) {
        if (!Array.isArray(row) || row.length < 9) continue;
        recordUsage("antigravity", finite(row[0]), finite(row[3]) + finite(row[4]) + finite(row[5]) + finite(row[6]), row[8], null);
      }
    }
  }

  // 3. OpenCode SQLite usage cache (note extra rateModelIndex at slot 2).
  const ocDoc = safeJson(pathMod.join(userdataDir, "usage-opencode-cache-v1.json"));
  const ocDbs = ocDoc ? rec(ocDoc.databases) : null;
  if (ocDbs) {
    parsedAny = true;
    for (const entry of Object.values(ocDbs)) {
      const rows = rec(entry)?.r;
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 11) continue;
        recordUsage("opencode", finite(row[0]), finite(row[4]) + finite(row[5]) + finite(row[6]) + finite(row[7]), row[10], row[9]);
      }
    }
  }

  return parsedAny ? hours : null;
}

const localFs = { readFileSync, readdirSync };
const localPath = { join };

async function localOmp() {
  const db = new DatabaseSync(join(homedir(), ".omp/stats.db"), { readOnly: true, timeout: 10_000 });
  try {
    return {
      days: ompDays(db.prepare(OMP_SQL).all()),
      hours: ompHours(db.prepare(OMP_HOUR_SQL).all()),
    };
  } finally {
    db.close();
  }
}

async function localT3() {
  const { stdout } = await run(
    join(homedir(), ".local/bin/t3"),
    ["usage", "cost", "--since", since, "--until", until],
    { timeout: 60_000, maxBuffer: 64 << 20 },
  );
  return {
    days: t3Days(stdout),
    hours: readT3HoursFromCaches(localFs, localPath, T3_USERDATA_DIR, sinceHourMs, maxHourMs),
  };
}

function powershell(host, script, stdinText) {
  const encoded = Buffer.from(`$ProgressPreference="SilentlyContinue"\n${script}`, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const child = execFile(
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
    child.stdin?.end(stdinText);
  });
}

async function windowsT3(host) {
  // The desktop app ships the CLI. It is a GUI executable, so PowerShell only waits for it when piped.
  // Pipe the cache reader script over stdin to stay well under Windows' 8,191-char command line limit.
  const hoursJs = `const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dir = process.env.T3CODE_HOME ? path.join(process.env.T3CODE_HOME, "userdata") : path.join(os.homedir(), ".t3", "userdata");
const readT3HoursFromCaches = ${readT3HoursFromCaches.toString()};
try {
  console.log(JSON.stringify(readT3HoursFromCaches(fs, path, dir, ${sinceHourMs}, ${maxHourMs})));
} catch {
  console.log("null");
}`;
  const stdout = await powershell(
    host,
    `$env:ELECTRON_RUN_AS_NODE="1"
$app="$env:LOCALAPPDATA\\Programs\\t3code"
$exe=(Get-ChildItem $app -Filter "T3*.exe" | Select-Object -First 1).FullName
& $exe "$app\\resources\\server.asar\\apps\\server\\dist\\bin.mjs" usage cost --since ${since} --until ${until} | Write-Output
Write-Output "${T3_HOURS_MARKER}"
$input | node -`,
    hoursJs,
  );
  const splitAt = stdout.indexOf(T3_HOURS_MARKER);
  if (splitAt === -1) return { days: t3Days(stdout), hours: null };
  const daysStdout = stdout.slice(0, splitAt).trim();
  const hoursStdout = stdout.slice(splitAt + T3_HOURS_MARKER.length).trim();
  let hours = null;
  try {
    const parsed = JSON.parse(hoursStdout);
    hours = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    hours = null;
  }
  return { days: t3Days(daysStdout), hours };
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

const collectors = { "local/omp": localOmp, "local/t3": localT3 };
for (const host of WINDOWS_HOSTS) {
  collectors[`${host}/omp`] = () => windowsOmp(host);
  collectors[`${host}/t3`] = () => windowsT3(host);
}

let previous = {};
try {
  previous = JSON.parse(readFileSync(OUT, "utf8")).sources ?? {};
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const sources = { ...previous };
const oldest = dayKey(now - KEEP_DAYS * DAY_MS);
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
for (const { days, hours } of Object.values(sources)) {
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

// First run with a local source down: leave the site on its fallback instead of publishing a partial chart.
if (!sources["local/omp"] || !sources["local/t3"]) process.exit(1);

const timeSeries = Object.values(merged).sort((a, b) => a.timestamp - b.timestamp);
const hourlySeries = Object.values(mergedHours).sort((a, b) => a.timestamp - b.timestamp);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(
  `${OUT}.tmp`,
  JSON.stringify({ generatedAt: new Date(now).toISOString(), timeSeries, hourlySeries, sources }, null, 1),
);
renameSync(`${OUT}.tmp`, OUT);
if (localFailed) process.exitCode = 1;
