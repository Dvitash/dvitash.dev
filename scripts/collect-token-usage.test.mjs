import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("takes daily tokens from the counter while keeping omp requests and cost", (t) => {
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
  // Hours that end at another time than this snapshot do not belong to it.
  const hours = { end: 0, hours: [{ at: -3600, tokens: 1, requests: 1 }], computers: [] };
  writeFileSync(reports, `hours\t${JSON.stringify(hours)}\n0\t${JSON.stringify(report)}\n`);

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
  assert.deepEqual(Object.keys(saved).filter((k) => k.startsWith("token")), []);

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

test("publishes the counter's rolling hours, which end at the time of the snapshot", (t) => {
  const home = mkdtempSync(join(tmpdir(), "token-usage-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".omp"));
  writeFileSync(join(home, "omp"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const db = new DatabaseSync(join(home, ".omp/stats.db"));
  db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_s.jsonl','a',${Date.now() - 90 * 60_000},'claude-opus-5-6','anthropic',1,2,3,4,10,0.5);`);
  db.close();
  execFileSync(process.execPath, [SCRIPT], {
    env: { HOME: home, PATH: `${home}:${process.env.PATH}`, TOKEN_USAGE_WINDOWS_HOSTS: "" },
  });
  const saved = JSON.parse(readFileSync(join(home, ".local/state/dvitash-web/token-usage.json"), "utf8"));
  const end = Date.parse(saved.generatedAt) / 1000;
  assert.equal(end % 60, 0);
  assert.equal(saved.tokenHours.length, 720);
  assert.equal(saved.tokenHours.at(-1).at, end - 3600);
  assert.deepEqual(saved.tokenHours.filter((h) => h.requests), [{ at: end - 7200, tokens: 10, requests: 1 }]);
  assert.deepEqual(saved.tokenComputers.map((c) => c.name), ["Spark"]);
  assert.deepEqual(saved.tokenHistory, { step: 3600, rows: [] });
  assert.deepEqual(saved.tokenRecent.rows.filter((r) => r[2]), [[end - 5400, 10, 1]]);
});
