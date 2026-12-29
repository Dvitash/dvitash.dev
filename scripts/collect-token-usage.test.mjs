import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./collect-token-usage.mjs", import.meta.url));

function makeOmpDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE messages(timestamp INTEGER, total_tokens INTEGER, cost_total REAL)`);
  const insert = db.prepare("INSERT INTO messages VALUES(?, ?, ?)");
  for (const [ts, tokens, cost] of rows) insert.run(ts, tokens, cost);
  db.close();
}

function localDay(ms) {
  return new Intl.DateTimeFormat("sv-SE").format(ms);
}

test("takes daily tokens from the counter while keeping omp requests, cost, and hourly buckets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-usage-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const today = localDay(now);
  const yesterday = localDay(now - 86_400_000);
  const twoDaysAgo = localDay(now - 2 * 86_400_000);

  const ompDb = join(dir, "stats.db");
  makeOmpDb(ompDb, [
    [now - 30 * 60_000, 1000, 1.5],
    [now - 86_400_000, 2000, 3.25],
  ]);

  const reports = join(dir, "reports.tsv");
  const report = {
    name: "dvitash",
    since: twoDaysAgo,
    today,
    updated: now,
    days: [
      [twoDaysAgo, 9000],
      [yesterday, 5000],
      [today, 4000],
    ],
    usage: {
      devices: [
        { id: "local", name: "Spark", updated: now, state: "ok", error: "" },
        { id: "offline-pc", name: "offline-pc", updated: 0, state: "offline", error: "Could not connect." },
      ],
    },
  };
  writeFileSync(reports, `0\t${JSON.stringify(report)}\n`);

  const out = join(dir, "token-usage.json");
  execFileSync(process.execPath, [SCRIPT], {
    env: {
      ...process.env,
      TOKEN_SNAPSHOT_PATH: out,
      TOKEN_USAGE_REPORTS: reports,
      OMP_STATS_DB: ompDb,
      // offline-pc would fail SSH if the collector didn't respect the counter's fresh offline state
      TOKEN_USAGE_WINDOWS_HOSTS: "offline-pc",
    },
  });

  const saved = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(saved.today, today);

  const byDay = new Map(saved.timeSeries.map((b) => [new Date(b.timestamp).toISOString().slice(0, 10), b]));
  // Day present only in the counter (e.g. Claude/Codex with zero OMP) still appears with exact tokens
  assert.deepEqual(byDay.get(twoDaysAgo), { timestamp: Date.parse(twoDaysAgo), tokens: 9000, requests: 0, cost: 0 });
  // Days in both take tokens from the counter (not OMP) and keep requests/cost from OMP
  assert.deepEqual(byDay.get(yesterday), { timestamp: Date.parse(yesterday), tokens: 5000, requests: 1, cost: 3.25 });
  assert.deepEqual(byDay.get(today), { timestamp: Date.parse(today), tokens: 4000, requests: 1, cost: 1.5 });
  // Hourly buckets still come from OMP (both 30m ago and 24h ago fall inside the 25h window)
  assert.ok(saved.hourlySeries.length >= 2);
  assert.equal(saved.hourlySeries.reduce((s, h) => s + h.tokens, 0), 3000);

  // Missing reports.tsv preserves previously saved the counter days without crashing
  rmSync(reports);
  execFileSync(process.execPath, [SCRIPT], {
    env: {
      ...process.env,
      TOKEN_SNAPSHOT_PATH: out,
      TOKEN_USAGE_REPORTS: reports,
      OMP_STATS_DB: ompDb,
      TOKEN_USAGE_WINDOWS_HOSTS: "",
    },
  });
  const afterMissing = JSON.parse(readFileSync(out, "utf8"));
  const afterByDay = new Map(afterMissing.timeSeries.map((b) => [new Date(b.timestamp).toISOString().slice(0, 10), b]));
  assert.equal(afterByDay.get(today)?.tokens, 4000);
  assert.equal(afterByDay.get(twoDaysAgo)?.tokens, 9000);
});
