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
	const command = (name: string, body: string) =>
		writeFileSync(file(name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	// The fixtures write OMP's index themselves, so there is nothing to sync.
	command("omp", "exit 0");
	function line(period: number | "hours" | "omp", input: object, zone = "America/New_York") {
		const result = execFileSync(process.execPath, [script, "--refresh", home], {
			encoding: "utf8",
			input: JSON.stringify(input),
			env: { HOME: home, PATH: `${home}:${process.env.PATH}`, TOKEN_USAGE_ZONE: zone },
		});
		return JSON.parse(
			result
				.split("\n")
				.find((l) => l.startsWith(`${period}\t`))!
				.split("\t")[1]!,
		);
	}
	const run = (hosts: object[] = [], days = 0, zone?: string) => line(days, { hosts }, zone);
	const rolling = (end: number, hosts: object[] = []): Rolling => line("hours", { hosts, end });
	const daily = (hosts: object[] = []): Record<string, Record<string, [number, number]>> => line("omp", { hosts });
	return { file, append, command, run, rolling, daily };
}
// A computer's OMP requests and cost over all its days.
const spent = (days: Record<string, [number, number]>) =>
	Object.values(days).reduce(([n, c], [requests, cost]) => [n + requests, c + cost], [0, 0]);
interface Rolling {
	hours: { at: number; tokens: number; requests: number }[];
	computers: { name: string; through: number }[];
	history: { step: number; rows: number[][] };
	recent: { step: number; rows: number[][] };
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
	const { file, command, run } = fixture(t);
	const db = new DatabaseSync(file(".t3/userdata/statev2.sqlite"));
	db.exec(`CREATE TABLE orchestration_v2_projection_provider_threads(provider_thread_id,thread_id,provider,payload_json);
    CREATE TABLE orchestration_v2_projection_run_attempts(attempt_id,payload_json);
    CREATE TABLE orchestration_v2_projection_provider_turns(provider_thread_id,completed_at,run_attempt_id,payload_json);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES('p','thread','codex','{"nativeThreadRef":{"nativeId":"s"}}');
    INSERT INTO orchestration_v2_projection_provider_turns VALUES('p','${timestamp}',null,'{"model":"gpt-5.6-sol","turnTokenUsage":{"inputTokens":150,"cachedInputTokens":10,"outputTokens":20}}');`);
	db.close();
	assert.equal(run().totals.tokens, 170);
	const hosts = [{ host: "pc", name: "PC" }];
	const transport = (n: number) =>
		command(
			"ssh",
			`case "$*" in *%OS%*) echo Windows_NT;; *) cat >/dev/null; echo '["codex","s","terminal","2026-04-05","gpt-5.6-sol","openai",${n},10,5,0]'; echo end ${String(n).padStart(32, "0")} 0;; esac`,
		);
	transport(200);
	assert.equal(run(hosts).usage.apps.find((a) => a.id === "t3")!.tokens, 215);
	command("ssh", "exit 1");
	const offline = run(hosts);
	assert.equal(offline.usage.devices.find((d) => d.id === "pc")!.state, "offline");
	assert.equal(offline.totals.tokens, 215);
	// A server without agents answers, and fails to start the collector.
	command("ssh", `case "$*" in *%OS%*) echo %OS%;; *) cat >/dev/null; exit 127;; esac`);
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
	const { file, run, daily } = fixture(t);
	const db = new DatabaseSync(file(".omp/stats.db"));
	db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_s.jsonl','a',${Date.parse(timestamp)},'gemini-3.7-flash','google',10,10,10,10,40,0.5);
    INSERT INTO messages VALUES('/sessions/y/one_s.jsonl','a',${Date.parse(timestamp)},'gemini-3.7-flash','google',10,10,10,10,40,0.5);
    INSERT INTO messages VALUES('/sessions/x/two_fork.jsonl','a',${Date.parse(timestamp)},'gemini-3.7-flash','google',10,10,10,10,40,0.5);
    INSERT INTO messages VALUES('/sessions/y/one_s.jsonl','b',${Date.parse(timestamp) + 86400000},'google/gemini-3.7-flash','openrouter',10,10,10,10,40,0.5);`);
	const r = run();
	assert.deepEqual(daily(), { local: { "2026-04-05": [1, 0.5], "2026-04-06": [1, 0.5] } });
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
	db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','a',${Date.parse(timestamp)},NULL,'openai',90,10,0,0,0)`);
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
	db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','shared',${Date.parse(timestamp)},'gpt-5.6','openai',140,10,0,0,0);
    INSERT INTO messages VALUES('/sessions/x/one_b.jsonl','shared',${Date.parse(timestamp)},'gpt-5.6','openai',140,10,0,0,0);`);
	assert.equal(run().totals.tokens, 150);
	db.exec(`DELETE FROM messages WHERE rowid=1;
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','shared',${Date.parse(timestamp)},'gpt-5.6','openai',140,10,0,0,0);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','new',${Date.parse(timestamp) + 20},'gpt-5.6','openai',5,5,0,0,0);`);
	assert.equal(run().totals.tokens, 160);
	db.exec("DELETE FROM messages");
	db.close();
	assert.equal(run().totals.tokens, 0);
});
test("Half-hour and quarter-hour zones assign OMP answers at local midnight", (t) => {
	const { file, run } = fixture(t);
	const db = new DatabaseSync(file(".omp/stats.db"));
	db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/a.jsonl','a',${Date.parse("2026-04-05T18:20:00Z")},'gpt-5.6','openai',50,10,0,0,0);
    INSERT INTO messages VALUES('/sessions/x/a.jsonl','b',${Date.parse("2026-04-05T18:45:00Z")},'gpt-5.6','openai',80,10,0,0,0);`);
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
	assert.equal(migrated.prepare("PRAGMA table_info(omp)").all().length, 6);
	assert.equal(migrated.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy'").get(), undefined);
	migrated.close();
});

const hour = 3600000;
const minuteNow = () => Math.floor(Date.now() / 60000) * 60000;
const at = (id: string, ms: number) => ({ ...claude(id), timestamp: new Date(ms).toISOString() });
const used = (r: Rolling) => r.hours.filter((h) => h.requests);
test("Rolling hours count cache once, split at exact edges, and give quiet hours of a read computer as zeros", (t) => {
	const { append, file, rolling } = fixture(t);
	const end = minuteNow(),
		start = end - 720 * hour;
	append(
		".claude/projects/x/s.jsonl",
		...[start - 1, start, end - hour - 1, end - hour, end - 1, end].map((ms, i) => at(`r${i}`, ms)),
	);
	const db = new DatabaseSync(file(".omp/stats.db"));
	db.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','shared',${end - 5 * hour},'gpt-5.6','openai',1,2,3,4,0);
    INSERT INTO messages VALUES('/sessions/x/one_b.jsonl','shared',${end - 5 * hour},'gpt-5.6','openai',1,2,3,4,0);
    INSERT INTO messages VALUES('/sessions/x/one_b.jsonl','unmetered',${end - 5 * hour},'gpt-5.6','openai',0,0,0,0,0);`);
	db.close();
	const r = rolling(end);
	assert.deepEqual(
		r.hours.map((h) => h.at),
		Array.from({ length: 720 }, (_, s) => start / 1000 + s * 3600),
	);
	assert.deepEqual(used(r), [
		{ at: start / 1000, tokens: 65, requests: 1 },
		{ at: end / 1000 - 5 * 3600, tokens: 10, requests: 2 },
		{ at: end / 1000 - 2 * 3600, tokens: 65, requests: 1 },
		{ at: end / 1000 - 3600, tokens: 130, requests: 2 },
	]);
	assert.deepEqual(r.hours[1], { at: start / 1000 + 3600, tokens: 0, requests: 0 });
	assert.ok(r.computers[0]!.through >= end / 1000);
	assert.deepEqual(r.history, { step: 3600, rows: [[start / 1000 - 3600, 65, 1]] });
});
test("History reaches the first usage without zeros, and the last day splits into five minutes that sum to its hours", (t) => {
	const { append, command, rolling } = fixture(t);
	const end = minuteNow(),
		s = end / 1000;
	append(
		".claude/projects/x/s.jsonl",
		...[
			end - 4000 * hour,
			end - 4000 * hour + 1,
			end - 721 * hour,
			end - 24 * hour - 1,
			end - 24 * hour,
			end - hour,
			end - 300001,
			end - 300000,
			end - 1,
		].map((ms, i) => at(`r${i}`, ms)),
	);
	const r = rolling(end);
	assert.deepEqual(r.history.rows, [
		[s - 4000 * 3600, 130, 2],
		[s - 721 * 3600, 65, 1],
	]);
	assert.equal(r.recent.step, 300);
	assert.deepEqual(
		r.recent.rows.map(([at]) => at),
		Array.from({ length: 288 }, (_, n) => s - 86400 + n * 300),
	);
	assert.deepEqual(
		r.recent.rows.filter((x) => x[2]),
		[
			[s - 86400, 65, 1],
			[s - 3600, 65, 1],
			[s - 600, 65, 1],
			[s - 300, 130, 2],
		],
	);
	assert.deepEqual(
		r.hours.slice(-24).map((h) => [h.at, h.tokens, h.requests]),
		r.hours.slice(-24).map((h) => {
			const inside = r.recent.rows.filter(([at]) => at! >= h.at && at! < h.at + 3600);
			return [h.at, inside.reduce((n, x) => n + x[1]!, 0), inside.reduce((n, x) => n + x[2]!, 0)];
		}),
	);
	// A computer that was never read leaves the quiet five minutes unknown too.
	command("ssh", "exit 1");
	assert.equal(rolling(end, [{ host: "pc", name: "PC" }]).recent.rows.length, 4);
});
test("OMP sessions outside its own folder count once, with helper calls, subagents and calls without tokens", (t) => {
	const { append, file, rolling, run, daily } = fixture(t);
	const end = minuteNow(),
		s = end / 1000;
	const dir = "elsewhere/2026-12-12T17-15-22-964Z_01a26b40-8fd4-7014-8957-a78c7fa18ee4";
	const usage = (input: number) => ({
		input,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
		totalTokens: input + 9,
		cost: { total: input / 4 },
	});
	const answer = (id: string, ms: number, u: object) => ({
		type: "message",
		id,
		timestamp: new Date(ms + 60000).toISOString(),
		message: { role: "assistant", model: "gpt-5.6", provider: "openai", timestamp: ms, usage: u },
	});
	const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	append(
		`${dir}.jsonl`,
		{ type: "session", cwd: "/work" },
		answer("copied", end - 800 * hour, usage(1)),
		answer("own", end - 3 * hour, usage(1)),
		answer("empty", end - 3 * hour, none),
		{ type: "model_usage", id: "help", timestamp: new Date(end - 2 * hour).toISOString(), model: "gpt-5.6", provider: "openai", usage: usage(11) },
	);
	append(`${dir}/Worker.jsonl`, answer("sub", end - hour, usage(21)));
	// A fork repeats the call under the same ID and time.
	append(`${dir.replace("964Z", "965Z").replace("8ee4", "8ee5")}.jsonl`, answer("own", end - 3 * hour, usage(1)));
	for (const [n, d] of [dir, dir.replace("964Z", "965Z").replace("8ee4", "8ee5"), "gone"].entries())
		writeFileSync(file(`.omp/agent/custom-session-files/${n}`), file(`${d}.jsonl`));
	const index = new DatabaseSync(file(".omp/stats.db"));
	index.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','copied',${end - 800 * hour},'gpt-5.6','openai',1,2,3,4,0.25);`);
	const expected = [
		{ at: s - 3 * 3600, tokens: 10, requests: 2 },
		{ at: s - 2 * 3600, tokens: 20, requests: 1 },
		{ at: s - 3600, tokens: 30, requests: 1 },
	];
	const first = rolling(end);
	assert.deepEqual(used(first), expected);
	assert.deepEqual(first.history.rows, [[s - 800 * 3600, 10, 1]]);
	assert.ok(first.computers[0]!.through >= s);
	assert.equal(run().totals.tokens, 70);
	// The call in the index, then own, empty, the helper's and the subagent's: each once.
	assert.deepEqual(spent(daily().local!), [5, 8.5]);
	// OMP indexes the session later: still once.
	index.exec(`INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','own',${end - 3 * hour},'gpt-5.6','openai',1,2,3,4,0.25)`);
	index.close();
	assert.deepEqual(used(rolling(end)), expected);
	assert.equal(run().totals.tokens, 70);
	assert.deepEqual(spent(daily().local!), [5, 8.5]);
	// A cache from before it kept cost reads the sessions again.
	const cache = new DatabaseSync(file(".cache/token-usage/usage.db"));
	cache.exec("ALTER TABLE events DROP COLUMN cost");
	cache.close();
	assert.deepEqual(spent(daily().local!), [5, 8.5]);
});
test("A computer not read since requests were counted is left out of them until it is", (t) => {
	const { file, command, append, daily } = fixture(t);
	append(".claude/projects/x/s.jsonl", claude("a"));
	const central = new DatabaseSync(file("machines.db"));
	central.exec(`CREATE TABLE claims(device,agent,session,app,date,model,provider,tokens,fallback);
    INSERT INTO claims VALUES('pc','omp','old','terminal','2026-04-05','gpt-5.6','openai',10,0);`);
	central.close();
	const hosts = [{ host: "pc", name: "PC" }];
	command("ssh", "exit 1");
	assert.deepEqual(daily(hosts), {});
	const row = '["omp","new","terminal","2026-04-05","gpt-5.6","openai",0,0,0,0,0,3,1.5]';
	command("ssh", `case "$*" in *%OS%*) echo Windows_NT;; *) cat >/dev/null; echo '${row}'; echo end ${"1".repeat(32)} 0;; esac`);
	assert.deepEqual(daily(hosts), { pc: { "2026-04-05": [3, 1.5] } });
});
test("Antigravity calls take the time of their step; one without a time is unknown, and older caches are read again", (t) => {
	const { file, rolling } = fixture(t);
	const end = minuteNow(),
		s = end / 1000;
	const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))]);
	const int = (tag: number, n: number) => [...varint(tag * 8), ...varint(n)];
	const sub = (tag: number, b: number[]) => [...varint(tag * 8 + 2), ...varint(b.length), ...b];
	const usage = (key: string, input: number) => [...int(2, input), ...int(3, 5), ...sub(11, [...Buffer.from(key)])];
	const conversation = file(".gemini/antigravity-cli/conversations/c.db");
	const db = new DatabaseSync(conversation);
	db.exec("CREATE TABLE gen_metadata(idx,data); CREATE TABLE steps(idx,metadata)");
	const gen = (idx: number, key: string) =>
		db.prepare("INSERT INTO gen_metadata VALUES(?,?)").run(idx, Buffer.from(sub(1, [...sub(4, usage(key, 60)), ...sub(9, int(2, 1))])));
	const step = (idx: number, key: string, seconds: number, tag = 8) =>
		db.prepare("INSERT INTO steps VALUES(?,?)").run(idx, Buffer.from([...sub(tag, int(1, seconds)), ...sub(9, usage(key, 60))]));
	gen(0, "a");
	gen(1, "b");
	step(0, "a", s - 50 * 3600);
	step(1, "b", s - 3 * 3600, 1);
	const expected = [
		{ at: s - 50 * 3600, tokens: 65, requests: 1 },
		{ at: s - 3 * 3600, tokens: 65, requests: 1 },
	];
	const read = rolling(end);
	assert.deepEqual(used(read), expected);
	assert.ok(read.computers[0]!.through >= s);

	const cache = new DatabaseSync(file(".cache/token-usage/usage.db"));
	cache.exec(`UPDATE events SET minute=${end / 60000 - 1}; DELETE FROM memo WHERE file='snapshot'; PRAGMA user_version=1`);
	cache.close();
	assert.deepEqual(used(rolling(end)), expected);

	gen(2, "timeless");
	db.close();
	const unknown = rolling(end);
	assert.deepEqual(used(unknown), expected);
	assert.ok(unknown.computers[0]!.through <= s - 50 * 3600);
});
test("A cache that kept only recent OMP minutes reads the older ones again", (t) => {
	const { file, rolling } = fixture(t);
	const end = minuteNow();
	const index = new DatabaseSync(file(".omp/stats.db"));
	index.exec(`CREATE TABLE messages(session_file,entry_id,timestamp,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_total);
    INSERT INTO messages VALUES('/sessions/x/one_a.jsonl','old',${end - 2000 * hour},'gpt-5.6','openai',1,2,3,4,0);`);
	index.close();
	const old = [[end / 1000 - 2000 * 3600, 10, 1]];
	assert.deepEqual(rolling(end).history.rows, old);
	const cache = new DatabaseSync(file(".cache/token-usage/usage.db"));
	cache.exec("UPDATE omp SET minutes='[]'; DELETE FROM memo WHERE file='snapshot'; PRAGMA user_version=0");
	cache.close();
	assert.deepEqual(rolling(end).history.rows, old);
});
test("Hours of a disconnected computer are lower bounds without zeros until its history is read", (t) => {
	const { append, command, rolling } = fixture(t);
	const end = minuteNow(),
		hosts = [{ host: "pc", name: "PC" }];
	const slot = (n: number) => end / 1000 - n * 3600;
	// Minutes of the PC, 30 minutes into the slots that begin 10 and 700 hours before the end.
	const minutes = [10, 700].map((n) => [(end - n * hour) / 60000 + 30, 7, 1]);
	const transport = (through: number) =>
		command(
			"ssh",
			`case "$*" in *%OS%*) echo Windows_NT;; *) cat >/dev/null; echo '${JSON.stringify(["omp", "pc-s", 0, minutes])}'; echo end ${"1".padStart(32, "0")} ${through};; esac`,
		);
	append(".claude/projects/x/s.jsonl", at("a", end - 10 * hour), at("b", end - hour));
	command("ssh", "exit 1");
	const never = rolling(end, hosts);
	assert.deepEqual(never.hours, [
		{ at: slot(10), tokens: 65, requests: 1 },
		{ at: slot(1), tokens: 65, requests: 1 },
	]);
	assert.deepEqual(never.computers[1], { name: "PC", through: 0 });

	// An unreadable source on the PC adds what was counted and verifies nothing.
	transport(0);
	const unreadable = rolling(end, hosts);
	assert.deepEqual(
		unreadable.hours.map((h) => [h.at, h.tokens]),
		[
			[slot(700), 7],
			[slot(10), 72],
			[slot(1), 65],
		],
	);
	assert.equal(unreadable.computers[1]!.through, 0);

	// Read through the end of the slot that begins 6 hours before the end, inclusive.
	transport(end - 5 * hour);
	const read = rolling(end, hosts);
	assert.equal(read.hours.length, 716);
	assert.deepEqual(read.hours.slice(-2), [
		{ at: slot(6), tokens: 0, requests: 0 },
		{ at: slot(1), tokens: 65, requests: 1 },
	]);
	// Neither a failed connection nor an unreadable source moves the coverage.
	for (const fail of [() => command("ssh", "exit 1"), () => transport(0)]) {
		fail();
		const kept = rolling(end, hosts);
		assert.deepEqual(kept.hours, read.hours);
		assert.equal(kept.computers[1]!.through, slot(5));
	}

	transport(end);
	const whole = rolling(end, hosts);
	assert.equal(whole.hours.length, 720);
	assert.deepEqual(
		used(whole).map((h) => [h.at, h.tokens, h.requests]),
		[
			[slot(700), 7, 1],
			[slot(10), 72, 2],
			[slot(1), 65, 1],
		],
	);
});
test("Coverage stops before a record whose time is unknown, and a failed OMP sync verifies nothing", (t) => {
	const { append, command, file, rolling } = fixture(t);
	const end = minuteNow();
	const p = ".claude/projects/x/s.jsonl";
	append(p, at("a", end - 3 * hour));
	appendFileSync(file(p), '{"usage":\n');
	const damaged = rolling(end);
	assert.equal(damaged.computers[0]!.through, end / 1000 - 3 * 3600);
	assert.deepEqual(damaged.hours.slice(-2), [
		{ at: end / 1000 - 4 * 3600, tokens: 0, requests: 0 },
		{ at: end / 1000 - 3 * 3600, tokens: 65, requests: 1 },
	]);
	// The damage stays known when the log grows, until it is repaired.
	append(p, at("b", end - 2 * hour));
	assert.equal(rolling(end).computers[0]!.through, end / 1000 - 3 * 3600);
	writeFileSync(file(p), "");
	append(p, at("a", end - 3 * hour), at("b", end - 2 * hour));
	const repaired = rolling(end);
	assert.equal(repaired.hours.length, 720);

	writeFileSync(file(".omp/config.yml"), "");
	command("omp", "exit 1");
	assert.equal(rolling(end).computers[0]!.through, repaired.computers[0]!.through);
});
test("A cache without minutes is counted again; usage whose log is gone keeps its day and breaks the coverage there", (t) => {
	const { file, append, run, rolling } = fixture(t);
	const end = minuteNow(),
		date = new Date(end - 48 * hour).toISOString().slice(0, 10);
	const db = new DatabaseSync(file(".cache/token-usage/usage.db"));
	db.exec(`
		CREATE TABLE omp(file TEXT PRIMARY KEY,stamp,id,app,rows) WITHOUT ROWID;
		CREATE TABLE copies(file,row);
		CREATE TABLE files(file TEXT PRIMARY KEY,size,stamp,state) WITHOUT ROWID;
		CREATE TABLE events(file,key,id,agent,app,model,provider,date,i,o,r,w,rank,PRIMARY KEY(file,key)) WITHOUT ROWID;
		CREATE TABLE memo(file TEXT PRIMARY KEY,stamp,data) WITHOUT ROWID;
		INSERT INTO events VALUES('gone','k','gone-s','claude','terminal','claude-opus-5-6','anthropic','${date}',100,20,0,0,0);
	`);
	db.close();
	append(".claude/projects/x/s.jsonl", at("a", end - hour));
	assert.equal(run().totals.tokens, 185);
	const r = rolling(end);
	assert.deepEqual(used(r), [{ at: end / 1000 - 3600, tokens: 65, requests: 1 }]);
	assert.equal(r.computers[0]!.through, Date.parse(date) / 1000 - 14 * 3600);
});
