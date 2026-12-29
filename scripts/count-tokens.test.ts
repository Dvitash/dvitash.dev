import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./count-tokens.cjs", import.meta.url));
function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "home-usage-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	function file(p: string) {
		const f = join(home, p);
		mkdirSync(dirname(f), { recursive: true });
		return f;
	}
	function append(p: string, ...rows: object[]) {
		appendFileSync(file(p), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
	}
	function run(hosts: object[] = [], days = 0, zone = "America/New_York") {
		const result = execFileSync(process.execPath, [script, "--refresh", home], {
			encoding: "utf8",
			input: JSON.stringify({ hosts }),
			env: { HOME: home, PATH: `${home}:${process.env.PATH}`, TOKEN_USAGE_ZONE: zone },
		});
		return JSON.parse(
			result
				.split("\n")
				.find((l) => l.startsWith(`${days}\t`))!
				.split("\t")[1]!,
		);
	}
	return { home, file, append, run };
}
const timestamp = "2026-04-06T02:00:00Z";
const claude = (id: string, o = 5) => ({
	timestamp,
	type: "assistant",
	sessionId: "s",
	requestId: id,
	message: {
		id,
		role: "assistant",
		model: "claude-opus-5-6",
		usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: o },
	},
});

test("Claude content blocks, forks, and a partially written tail count each response once", (t) => {
	const { append, file, run } = fixture(t);
	const p = ".claude/projects/x/s.jsonl";
	append(p, claude("a", 2), claude("a"));
	append(".claude/projects/x/fork.jsonl", { ...claude("a"), sessionId: "fork" });
	appendFileSync(file(p), JSON.stringify(claude("b")).slice(0, -1));
	assert.equal(run().totals.tokens, 65);
	appendFileSync(file(p), "}\n");
	assert.equal(run().totals.tokens, 130);
	assert.equal(run().totals.tokens, 130);
});

test("Codex ledger supersedes repeated snapshots, archives and fork preambles", (t) => {
	const { append, run } = fixture(t);
	const usage = { input_tokens: 60, cached_input_tokens: 30, output_tokens: 10, total_tokens: 70 };
	const header = { timestamp, type: "session_meta", payload: { id: "s" } };
	const context = { type: "turn_context", payload: { model: "gpt-5.6-sol" } };
	const ledger = { timestamp, type: "token_usage_record", payload: { response_id: "a", usage } };
	const snapshot = {
		timestamp,
		type: "event_msg",
		payload: { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } },
	};
	for (const dir of ["sessions", "archived_sessions"])
		append(`.codex/${dir}/s.jsonl`, header, context, ledger, snapshot, snapshot);
	append(
		".config/orca/codex-runtime-home/home/sessions/fork.jsonl",
		{ ...header, payload: { id: "f", forked_from_id: "s" } },
		context,
		ledger,
		snapshot,
		{ ...ledger, timestamp: "2026-04-06T02:00:04Z", payload: { response_id: "b", usage } },
	);
	const body = run();
	assert.equal(body.totals.tokens, 140);
	assert.equal(body.usage.models[0]!.name, "GPT-5.6 Sol");
	assert.equal(body.usage.apps.find((a) => a.id === "orca")!.tokens, 70);
});

test("Grok counts a completed turn by model, not both inclusive input and cache", (t) => {
	const { append, run } = fixture(t);
	const usage = {
		inputTokens: 100,
		modelUsage: {
			grok: {
				inputTokens: 100,
				cachedReadTokens: 70,
				cacheCreationTokens: 10,
				outputTokens: 23,
				costUsdTicks: 2500000000,
			},
		},
	};
	const turn = {
		params: {
			sessionId: "g",
			_meta: { agentTimestampMs: Date.parse(timestamp) },
			update: { sessionUpdate: "turn_completed", prompt_id: "1", usage },
		},
	};
	append(".grok/sessions/x/updates.jsonl", turn, turn);
	const b = run();
	assert.equal(b.usage.tokens, 123);
	assert.equal(b.usage.models[0]!.tokens, 123);
	assert.equal(b.totals.peakDay, "2026-04-05");
});

test("Native logs replace app fallback across computers, retaining offline usage until reconnect", (t) => {
	const { file, run } = fixture(t);
	const db = new DatabaseSync(file(".t3/userdata/statev2.sqlite"));
	db.exec(`CREATE TABLE orchestration_v2_projection_provider_threads(provider_thread_id,thread_id,provider,payload_json);
    CREATE TABLE orchestration_v2_projection_run_attempts(attempt_id,payload_json);
    CREATE TABLE orchestration_v2_projection_provider_turns(provider_thread_id,completed_at,run_attempt_id,payload_json);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES('p','thread','codex','{"nativeThreadRef":{"nativeId":"s"}}');
    INSERT INTO orchestration_v2_projection_provider_turns VALUES('p','${timestamp}',null,'{"model":"gpt-5.6-sol","turnTokenUsage":{"inputTokens":150,"cachedInputTokens":10,"outputTokens":20}}');`);
	db.close();
	assert.equal(run().totals.tokens, 170);
	const hosts = [{ host: "pc", name: "PC" }];
	const ssh = (script: string) => writeFileSync(file("ssh"), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
	const transport = (n: number) =>
		ssh(
			`case "$*" in *%OS%*) echo Windows_NT;; *) cat >/dev/null; echo '["codex","s","terminal","2026-04-05","gpt-5.6-sol","openai",${n},10,5,0]'; echo end ${String(n).padStart(32, "0")};; esac`,
		);
	transport(200);
	assert.equal(run(hosts).usage.apps.find((a) => a.id === "t3")!.tokens, 215);
	ssh("exit 1");
	const offline = run(hosts);
	assert.equal(offline.usage.devices.find((d) => d.id === "pc")!.state, "offline");
	assert.equal(offline.totals.tokens, 215);
	// A server without agents answers, and fails to start the collector.
	ssh(`case "$*" in *%OS%*) echo %OS%;; *) cat >/dev/null; exit 127;; esac`);
	const bare = run([...hosts, { host: "server", name: "Server" }]);
	assert.equal(
		bare.usage.devices.some((d) => d.id === "server"),
		false,
	);
	assert.equal(bare.usage.devices.find((d) => d.id === "pc")!.state, "error");
	transport(300);
	assert.equal(run(hosts).totals.tokens, 315);
});

test("Moved OMP sessions combine distinct answers while copies and provider variants collapse", (t) => {
	const { file, run } = fixture(t);
	const db = new DatabaseSync(file(".omp/stats.db"));
	db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_s.jsonl','a',${Date.parse(timestamp)},'gemini-3.7-flash','google',10,10,10,10,40,0.5);
    INSERT INTO messages VALUES('/sessions/y/one_s.jsonl','a',${Date.parse(timestamp)},'gemini-3.7-flash','google',10,10,10,10,40,0.5);
    INSERT INTO messages VALUES('/sessions/x/two_fork.jsonl','a',${Date.parse(timestamp)},'gemini-3.7-flash','google',10,10,10,10,40,0.5);
    INSERT INTO messages VALUES('/sessions/y/one_s.jsonl','b',${Date.parse(timestamp) + 86400000},'google/gemini-3.7-flash','openrouter',10,10,10,10,40,0.5);`);
	const r = run();
	db.close();
	assert.deepEqual(r.usage.models, [
		{ id: "gemini-3.7-flash", name: "Gemini 3.7 Flash", provider: "multiple", tokens: 80 },
	]);
	assert.equal(r.totals.longest, 2);
	assert.equal(r.totals.tokens, 80);
});

const meta = (id: string, extra = {}) => ({ type: "session_meta", timestamp, payload: { id, ...extra } });
const context = { type: "turn_context", payload: { model: "gpt-5.6-sol" } };
const snapshot = (time: string, input = 60) => ({
	type: "event_msg",
	timestamp: time,
	payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, output_tokens: 10 } } },
});
test("T3 sample ledger takes precedence over separate Codex snapshot file", (t) => {
	const { append, run } = fixture(t);
	append(".codex/sessions/one.jsonl", meta("one"), context, snapshot(timestamp));
	assert.equal(run().totals.tokens, 70);
	append(".t3/userdata/usage/codex-samples/x/one.jsonl", meta("one"), context, {
		type: "token_usage_record",
		timestamp,
		payload: { response_id: "a", usage: { input_tokens: 60, output_tokens: 10 } },
	});
	assert.equal(run().totals.tokens, 70);
});
test("Turns from days before a session had a ledger still count", (t) => {
	const { append, run } = fixture(t);
	append(".codex/sessions/one.jsonl", meta("one"), context, snapshot("2026-04-08T12:00:00Z"));
	append(".t3/userdata/usage/codex-samples/x/one.jsonl", meta("one"), context, {
		type: "token_usage_record",
		timestamp: "2026-04-10T12:00:00Z",
		payload: { response_id: "late", usage: { input_tokens: 60, output_tokens: 10 } },
	});
	assert.equal(run().totals.tokens, 140);
});
test("An OMP answer without a model counts and leaves the rest alone", (t) => {
	const { append, file, run } = fixture(t);
	const db = new DatabaseSync(file(".omp/stats.db"));
	db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','a',${Date.parse(timestamp)},NULL,'openai',90,10,0,0)`);
	db.close();
	append(".claude/projects/x/s.jsonl", claude("ok"));
	assert.equal(run().totals.tokens, 165);
});
test("A fork replays widely separated turns before its creation; neither is new", (t) => {
	const { append, run } = fixture(t);
	const prior = [snapshot("2026-04-06T01:00:00Z", 110), snapshot("2026-04-06T01:59:00Z", 220)];
	append(".codex/sessions/a.jsonl", meta("a"), context, ...prior);
	append(".codex/sessions/b.jsonl", meta("b", { forked_from_id: "a" }), context, ...prior);
	assert.equal(run().totals.tokens, 350);
});
test("A copied parent header and re-stamped turns do not claim the child session", (t) => {
	const { append, run } = fixture(t);
	const parent = "019f627a-c984-7481-a6ad-443020083843";
	const child = "019f6700-bee0-7f50-b5ba-2ba060d6c8f7";
	const turn = (id: string) => ({ type: "turn_context", payload: { model: "gpt-5.6-sol", turn_id: id } });
	const original = turn("019f627a-ca7f-7ad0-a335-38975d8bca3c");
	append(".codex/sessions/a.jsonl", meta(parent), original, snapshot(timestamp));
	append(
		".codex/sessions/b.jsonl",
		meta(child, { forked_from_id: parent }),
		meta(parent),
		original,
		snapshot("2026-04-06T02:00:00.010Z"),
		turn("019f6700-c030-7052-b008-25aa7c3a157c"),
		snapshot("2026-04-06T02:00:00.800Z", 80),
	);
	append(".t3/userdata/usage/codex-samples/x/b.jsonl", meta(child), context, {
		type: "token_usage_record",
		timestamp,
		payload: { response_id: "child", usage: { input_tokens: 80, output_tokens: 10 } },
	});
	assert.equal(run().totals.tokens, 160);
});
test("A subagent owns its first response even 800 ms after launch", (t) => {
	const { append, run } = fixture(t);
	append(
		".codex/sessions/b.jsonl",
		meta("b", { source: { subagent: { thread_spawn: { parent_thread_id: "a" } } } }),
		context,
		snapshot("2026-04-06T02:00:00.800Z", 110),
	);
	assert.equal(run().totals.tokens, 120);
});
test("A malformed launcher file or transcript line does not discard neighboring usage", (t) => {
	const { append, file, run } = fixture(t);
	writeFileSync(file("Herb/burn/state/interrupted.json"), '{"sid":');
	writeFileSync(file(".claude/projects/x/s.jsonl"), '{"usage":\n');
	append(".claude/projects/x/s.jsonl", claude("ok"));
	assert.equal(run().totals.tokens, 65);
});
test("Shared OMP answers survive reindexing, and disappear when the source no longer counts them", (t) => {
	const { file, run } = fixture(t);
	const db = new DatabaseSync(file(".omp/stats.db"));
	db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','shared',${Date.parse(timestamp)},'gpt-5.6','openai',140,10,0,0);
    INSERT INTO messages VALUES('/sessions/x/one_b.jsonl','shared',${Date.parse(timestamp)},'gpt-5.6','openai',140,10,0,0);`);
	assert.equal(run().totals.tokens, 150);
	db.exec(`DELETE FROM messages WHERE rowid=1;
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','shared',${Date.parse(timestamp)},'gpt-5.6','openai',140,10,0,0);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','new',${Date.parse(timestamp) + 20},'gpt-5.6','openai',5,5,0,0);`);
	assert.equal(run().totals.tokens, 160);
	db.exec("DELETE FROM messages");
	db.close();
	assert.equal(run().totals.tokens, 0);
});
test("Half-hour and quarter-hour zones assign OMP answers at local midnight", (t) => {
	const { file, run } = fixture(t);
	const db = new DatabaseSync(file(".omp/stats.db"));
	db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens);
    INSERT INTO messages VALUES('/sessions/x/a.jsonl','a',${Date.parse("2026-04-05T18:20:00Z")},'gpt-5.6','openai',50,10,0,0);
    INSERT INTO messages VALUES('/sessions/x/a.jsonl','b',${Date.parse("2026-04-05T18:45:00Z")},'gpt-5.6','openai',80,10,0,0);`);
	db.close();
	assert.equal(run([], 0, "Asia/Kolkata").totals.peakDay, "2026-04-06");
	assert.equal(run([], 0, "Asia/Kathmandu").totals.peak, 150);
});
test("Truncating a positional log replaces all its claims; pruning keeps lifetime usage", (t) => {
	const { file, append, run } = fixture(t);
	const p = ".grok/sessions/a/updates.jsonl";
	const turn = (n: number) => ({
		params: {
			sessionId: "g",
			_meta: { agentTimestampMs: Date.parse(timestamp) + n },
			update: { sessionUpdate: "turn_completed", usage: { inputTokens: n, outputTokens: 10 } },
		},
	});
	append(p, turn(100), turn(200));
	assert.equal(run().totals.tokens, 320);
	truncateSync(file(p));
	append(p, turn(200));
	assert.equal(run().totals.tokens, 210);
	unlinkSync(file(p));
	assert.equal(run().totals.tokens, 210);
});
test("A larger rewrite is not an append, including a large irrelevant line", (t) => {
	const { file, append, run } = fixture(t);
	const p = ".claude/projects/x/a.jsonl";
	append(p, claude("a"));
	assert.equal(run().totals.tokens, 65);
	writeFileSync(file(p), `${JSON.stringify(claude("b", 440))}\n${" ".repeat(8 * 1024 * 1024)}{}\n`);
	append(p, claude("c", 440));
	assert.equal(run().totals.tokens, 1000);
});
test("Idle scans reuse both the native snapshot and the merged usage report", (t) => {
	const { file, append, run } = fixture(t);
	append(".claude/projects/x/a.jsonl", claude("a"));
	assert.equal(run().totals.tokens, 65);
	const db = new DatabaseSync(file(".cache/token-usage/usage.db"));
	db.exec(`CREATE TRIGGER immutable BEFORE INSERT ON memo BEGIN SELECT RAISE(FAIL,'unexpected reaggregation'); END`);
	const central = new DatabaseSync(file("machines.db"));
	central.exec(`CREATE TRIGGER immutable BEFORE INSERT ON claims BEGIN SELECT RAISE(FAIL,'unexpected rewrite'); END`);
	const again = run();
	assert.equal(again.usage.devices[0]!.state, "ok");
	assert.equal(again.totals.tokens, 65);
	db.close();
	central.close();
});
test("Pre-existing 4-column omp cache migrates cleanly and retains pruned legacy sessions", (t) => {
	const { file, append, run } = fixture(t);
	const db = new DatabaseSync(file(".cache/token-usage/usage.db"));
	db.exec(`
		CREATE TABLE omp(file TEXT PRIMARY KEY,stamp,id,rows) WITHOUT ROWID;
		CREATE TABLE files(file TEXT PRIMARY KEY,size,stamp,state) WITHOUT ROWID;
		CREATE TABLE events(key TEXT PRIMARY KEY,id,agent,app,model,provider,ts,i,o,r,w) WITHOUT ROWID;
		INSERT INTO events VALUES('pruned-k','pruned-s','claude','terminal','claude-opus-5-6','anthropic',${Date.parse(timestamp)},100,20,0,0);
		INSERT INTO events VALUES('live-k','s','claude','terminal','claude-opus-5-6','anthropic',${Date.parse(timestamp)},5,5,0,0);
	`);
	db.close();
	append(".claude/projects/x/s.jsonl", claude("a"));
	assert.equal(run().totals.tokens, 185);
	const migrated = new DatabaseSync(file(".cache/token-usage/usage.db"));
	assert.equal(migrated.prepare("PRAGMA table_info(omp)").all().length, 5);
	assert.equal(migrated.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy'").get(), undefined);
	migrated.close();
});
