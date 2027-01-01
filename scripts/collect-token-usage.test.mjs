import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./collect-token-usage.mjs", import.meta.url));

function localDay(ms) {
  return new Intl.DateTimeFormat("sv-SE").format(ms);
}

test("takes daily tokens, and OMP requests and cost by computer, from the counter", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-usage-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const today = localDay(now);
  const yesterday = localDay(now - 86_400_000);
  const twoDaysAgo = localDay(now - 2 * 86_400_000);

  const reports = join(dir, "reports.tsv");
  const out = join(dir, "token-usage.json");
  // An earlier snapshot: a computer the counter has no requests for keeps its days, a counted one gets them anew.
  const kept = { updatedAt: "2026-01-01T00:00:00.000Z", days: { [yesterday]: { requests: 7, cost: 2 } } };
  writeFileSync(
    out,
    JSON.stringify({ sources: { "offline-pc/omp": kept, "local/omp": { days: { [today]: { requests: 99, cost: 99 } } } } }),
  );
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
  const omp = { local: { [yesterday]: [1, 3.25], [today]: [1, 1.5] } };
  writeFileSync(reports, `hours\t${JSON.stringify(hours)}\nomp\t${JSON.stringify(omp)}\n0\t${JSON.stringify(report)}\n`);
  const env = { ...process.env, TOKEN_SNAPSHOT_PATH: out, TOKEN_USAGE_REPORTS: reports };

  execFileSync(process.execPath, [SCRIPT], { env });

  const saved = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(saved.today, today);

  const byDay = new Map(saved.timeSeries.map((b) => [new Date(b.timestamp).toISOString().slice(0, 10), b]));
  // Day present only in the counter (e.g. Claude/Codex with zero OMP) still appears with exact tokens
  assert.deepEqual(byDay.get(twoDaysAgo), { timestamp: Date.parse(twoDaysAgo), tokens: 9000, requests: 0, cost: 0 });
  // Requests and cost add up over the computers, the offline one's from before.
  assert.deepEqual(byDay.get(yesterday), { timestamp: Date.parse(yesterday), tokens: 5000, requests: 8, cost: 5.25 });
  assert.deepEqual(byDay.get(today), { timestamp: Date.parse(today), tokens: 4000, requests: 1, cost: 1.5 });
  assert.deepEqual(Object.keys(saved).filter((k) => k.startsWith("token")), []);

  // A missing reports.tsv fails the run, but keeps every saved day
  rmSync(reports);
  assert.equal(spawnSync(process.execPath, [SCRIPT], { env }).status, 1);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).timeSeries, saved.timeSeries);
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
  // A --session-dir session, which OMP's index never holds.
  mkdirSync(join(home, ".omp/agent/custom-session-files"), { recursive: true });
  writeFileSync(join(home, ".omp/agent/custom-session-files/0a"), join(home, "elsewhere.jsonl"));
  const usage = { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } };
  const message = { role: "assistant", model: "gpt-5.6", provider: "openai", timestamp: Date.now() - 90 * 60_000, usage };
  writeFileSync(join(home, "elsewhere.jsonl"), `${JSON.stringify({ type: "message", id: "b", message })}\n`);
  execFileSync(process.execPath, [SCRIPT], {
    env: { HOME: home, PATH: `${home}:${process.env.PATH}`, TOKEN_USAGE_WINDOWS_HOSTS: "" },
  });
  const saved = JSON.parse(readFileSync(join(home, ".local/state/dvitash-web/token-usage.json"), "utf8"));
  const end = Date.parse(saved.generatedAt) / 1000;
  assert.equal(end % 60, 0);
  assert.equal(saved.tokenHours.length, 720);
  assert.equal(saved.tokenHours.at(-1).at, end - 3600);
  assert.deepEqual(saved.tokenHours.filter((h) => h.requests), [{ at: end - 7200, tokens: 20, requests: 2 }]);
  assert.deepEqual(
    saved.timeSeries.map((b) => [b.tokens, b.requests, b.cost]),
    [[20, 2, 0.75]],
  );
  assert.deepEqual(saved.tokenComputers.map((c) => c.name), ["Spark"]);
  assert.deepEqual(saved.tokenHistory, { step: 3600, rows: [] });
  assert.deepEqual(saved.tokenRecent.rows.filter((r) => r[2]), [[end - 5400, 20, 2]]);
});
