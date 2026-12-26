#!/usr/bin/env node
// Merges daily token usage from every coding agent into the file the homepage chart reads.
//
//   omp:     ~/.omp/stats.db
//   T3 Code: `t3 usage cost`, which scans Claude Code, Codex, OpenCode and Antigravity
//            transcripts, whether or not T3 Code started the session
//
// omp keeps its own transcripts, which T3 Code does not scan, so the two add up. The one exception
// is omp driving the Antigravity CLI, which leaves a transcript in both; that is far below 0.1%.
// Days are UTC, the only day boundary `t3 usage` offers.
// Each source keeps its last good days, so an offline PC or a restarting server loses nothing.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const run = promisify(execFile);
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 31;
const KEEP_DAYS = 90;
const OUT = process.env.TOKEN_SNAPSHOT_PATH ?? join(homedir(), ".local/state/dvitash-web/token-usage.json");
const WINDOWS_HOSTS = (process.env.TOKEN_USAGE_WINDOWS_HOSTS ?? "daniel-pc,legion").split(",").filter(Boolean);

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const now = Date.now();
const since = dayKey(now - (WINDOW_DAYS - 1) * DAY_MS);
const until = dayKey(now);

const OMP_SQL = `select date(timestamp / 1000, 'unixepoch') as day, count(*) as requests,
  sum(total_tokens) as tokens, sum(cost_total) as cost
  from messages where timestamp >= ${Date.parse(since)} group by 1`;

function ompDays(rows) {
  return Object.fromEntries(rows.map(({ day, tokens, requests, cost }) => [day, { tokens, requests, cost }]));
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

async function localOmp() {
  const db = new DatabaseSync(join(homedir(), ".omp/stats.db"), { readOnly: true, timeout: 10_000 });
  try {
    return ompDays(db.prepare(OMP_SQL).all());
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
  return t3Days(stdout);
}

async function powershell(host, script) {
  const encoded = Buffer.from(`$ProgressPreference="SilentlyContinue"\n${script}`, "utf16le").toString("base64");
  const { stdout } = await run(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", host, `powershell -NoProfile -EncodedCommand ${encoded}`],
    { timeout: 90_000, maxBuffer: 64 << 20 },
  );
  return stdout;
}

async function windowsT3(host) {
  // The desktop app ships the CLI. It is a GUI executable, so PowerShell only waits for it when piped.
  return t3Days(
    await powershell(
      host,
      `$env:ELECTRON_RUN_AS_NODE="1"
$app="$env:LOCALAPPDATA\\Programs\\t3code"
$exe=(Get-ChildItem $app -Filter "T3*.exe" | Select-Object -First 1).FullName
& $exe "$app\\resources\\server.asar\\apps\\server\\dist\\bin.mjs" usage cost --since ${since} --until ${until} | Write-Output`,
    ),
  );
}

async function windowsOmp(host) {
  // `omp stats --json` syncs new sessions into stats.db but only reports the last day, so query the database.
  const js = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(require("node:os").homedir() + "/.omp/stats.db", { readOnly: true });
console.log(JSON.stringify(db.prepare(${JSON.stringify(OMP_SQL)}).all()));`;
  return ompDays(JSON.parse(await powershell(host, `omp stats --json | Out-Null\n@'\n${js}\n'@ | node -`)));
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
      const older = Object.entries(previous[name]?.days ?? {}).filter(([day]) => day < since && day >= oldest);
      sources[name] = { updatedAt: new Date(now).toISOString(), days: { ...Object.fromEntries(older), ...fresh } };
    } catch (error) {
      if (name.startsWith("local/")) localFailed = true;
      const reason = String(error.stderr || error.message).trim().split("\n")[0];
      console.error(`${name}: ${reason}; keeping data from ${previous[name]?.updatedAt ?? "never"}`);
    }
  }),
);

const merged = {};
for (const { days } of Object.values(sources)) {
  for (const [day, usage] of Object.entries(days)) {
    const total = (merged[day] ??= { timestamp: Date.parse(day), tokens: 0, requests: 0, cost: 0 });
    total.tokens += usage.tokens;
    total.requests += usage.requests;
    total.cost += usage.cost;
  }
}

// First run with a local source down: leave the site on its fallback instead of publishing a partial chart.
if (!sources["local/omp"] || !sources["local/t3"]) process.exit(1);

const timeSeries = Object.values(merged).sort((a, b) => a.timestamp - b.timestamp);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(`${OUT}.tmp`, JSON.stringify({ generatedAt: new Date(now).toISOString(), timeSeries, sources }, null, 1));
renameSync(`${OUT}.tmp`, OUT);
if (localFailed) process.exitCode = 1;
