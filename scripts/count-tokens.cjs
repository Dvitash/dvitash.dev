// Counts the tokens every agent and app used on this computer, and with `--refresh <dir>` (the computers and the end of
// the rolling hours as JSON on stdin) on the others too, printing one `hours\t<rolling hours JSON>` line, one
// `omp\t<{computer: {day: [requests, cost]}} of OMP>` line and one `<days>\t<report JSON>` line per period. It reaches
// another computer by sending this very file to `node -` or `bun -` over SSH, so it stays one self-contained CommonJS
// file.
// Local or SSH stdin. Only usage, IDs and timestamps leave this computer.
const fs = require("node:fs"),
	os = require("node:os"),
	path = require("node:path");
const { join, basename } = path;
const Database = globalThis.Bun ? require("bun:sqlite").Database : require("node:sqlite").DatabaseSync;
const home = os.homedir(),
	env = process.env;
const cacheDir = env.TOKEN_USAGE_CACHE || join(home, ".cache/token-usage");
const zone = env.TOKEN_USAGE_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
const calendar = new Intl.DateTimeFormat("sv-SE", {
	timeZone: zone,
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
});
const day = (ms) => calendar.format(ms);
const MINUTE = 60000,
	HOUR = 60 * MINUTE,
	HOURS = 720,
	RECENT = 5 * MINUTE;
// The coverage looks back a day further than the rolling hours.
const COVERED = (HOURS + 24) * HOUR;
const count = (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
const name = (s) => (typeof s === "string" && s.length <= 256 ? s : "");
const hash = (s) => require("node:crypto").createHash("sha256").update(s).digest("hex").slice(0, 32);
const stat = (f) => fs.statSync(f, { throwIfNoEntry: false });
const dirs = (root) => (fs.existsSync(root) ? attempt(() => fs.readdirSync(root, { withFileTypes: true })) || [] : []);
let skipped = 0;
function attempt(read) {
	try {
		return read();
	} catch (e) {
		if (
			!(
				e instanceof SyntaxError ||
				e instanceof TypeError ||
				e instanceof RangeError ||
				e.message === "Invalid metadata" ||
				e.message === "Invalid wire type" ||
				[11, 26].includes(e.errcode) ||
				["ENOENT", "ENOTDIR", "EACCES", "SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(e.code)
			)
		)
			throw e;
		skipped++;
	}
}
const json = (file) => (fs.existsSync(file) ? attempt(() => JSON.parse(fs.readFileSync(file, "utf8"))) || {} : {});
const fingerprint = (s) => (s ? `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}` : "");
const signature = (file) => `${fingerprint(stat(file))}/${fingerprint(stat(`${file}-wal`))}`;
// Sums the numbers after the first `n` fields of the rows that share those fields. It keeps the rows it is given.
function tally(n) {
	const rows = new Map();
	return {
		rows,
		add(row) {
			const k = JSON.stringify(row.slice(0, n)),
				sum = rows.get(k);
			if (!sum) rows.set(k, row);
			else for (let j = n; j < row.length; j++) sum[j] += row[j];
		},
	};
}
function* pages(db, query) {
	const next = db.prepare(`${query} LIMIT 512 OFFSET ?`);
	for (let offset = 0; ; offset += 512) {
		const rows = next.all(offset);
		yield* rows;
		if (rows.length < 512) break;
	}
}
function source(file, read) {
	if (!fs.existsSync(file)) return;
	const db = attempt(() => new Database(file, globalThis.Bun ? { readonly: true } : { readOnly: true }));
	if (!db) return;
	try {
		db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1500");
		const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
		return attempt(() => read(db, (t) => !!has.get(t)));
	} finally {
		db.close();
	}
}

// An imported thread belongs to its original app unless a T3 run resumed it.
function owners(memo) {
	const ids = new Map(),
		roots = new Set([join(home, "orca/workspaces")]);
	const t3 = join(home, ".t3/userdata"),
		orca = join(env.APPDATA || join(home, ".config"), "orca");
	const bind = (id, app) => {
		if (id) ids.set(id, app);
	};
	walk(join(home, ".paseo/agents"), (file) => {
		if (!file.endsWith(".json")) return;
		const p = json(file);
		bind(p.persistence?.sessionId, "paseo");
		bind(p.runtimeInfo?.sessionId, "paseo");
	});
	const burn = join(home, "Herb/burn/state");
	for (const d of dirs(burn)) if (d.isFile() && d.name.endsWith(".json")) bind(json(join(burn, d.name)).sid, "burn");
	const state = join(home, ".local/state"),
		pis = join(home, ".local/share/pi/pis");
	function roam(file, table, key) {
		for (const id of memo(
			file,
			() =>
				source(file, (db, has) =>
					has(table)
						? db
								.prepare(`SELECT ${key} id FROM "${table}"`)
								.all()
								.map((r) => r.id)
						: [],
				) || [],
		))
			bind(id, "pi-roam");
	}
	roam(join(state, "verify-stack/thread-history.sqlite"), "names", "id");
	for (const d of dirs(pis))
		roam(join(pis, d.name, "server/store.sqlite"), "pi.sessions.store:pi.sessions.agents", "session");
	const bridge = join(state, "pi/studio-omp");
	for (const d of dirs(bridge))
		if (d.isFile() && /^[a-f0-9]{64}$/.test(d.name)) {
			attempt(() => {
				const saved = fs.readFileSync(join(bridge, d.name), "utf8").trim();
				bind(saved.startsWith("{") ? JSON.parse(saved).sessionId : saved, "pi-roam");
			});
		}
	walk(join(state, "verify-stack/roam-migration"), (file) => {
		if (basename(file) !== "verify.json") return;
		for (const slice of Object.values(json(file).slices || {})) {
			if (typeof slice.session === "string") bind(basename(slice.session, ".jsonl").split("_").pop(), "verify");
		}
	});
	for (const k of Object.keys(json(join(state, "verify-stack/stack.json")).threads || {}))
		bind(k.split(":").pop(), "verify");
	const history = join(state, "verify-stack/events.jsonl");
	if (stat(history))
		for (const id of memo(history, () => {
			const ids = new Set();
			lines(
				history,
				0,
				stat(history).size,
				() => true,
				(r) => ids.add(r.threadId?.split(":").pop()),
			);
			return [...ids];
		}))
			bind(id, "verify");
	for (const d of dirs(join(state, "verify-hubs")))
		if (d.name.endsWith(".json"))
			bind(
				json(join(state, "verify-hubs", d.name))
					.thread?.split(":")
					.pop(),
				"verify",
			);
	for (const d of dirs(join(orca, "profiles")))
		attempt(() => {
			const p = json(join(orca, "profiles", d.name, "orca-data.json"));
			for (const root of [p.settings?.workspaceDir, ...(p.settings?.workspaceDirHistory || [])])
				if (name(root)) roots.add(root);
			for (const id of Object.values(p.claudeLivePtySessionIds || {})) bind(id, "orca");
		});
	const stateDB = join(t3, "statev2.sqlite");
	const [bindings, fallback] = memo(
		stateDB,
		() =>
			source(stateDB, (db, has) => {
				const prefix = "orchestration_v2_projection_",
					bindings = [],
					fallback = [];
				if (has(`${prefix}provider_threads`))
					for (const r of pages(
						db,
						`SELECT payload_json ->> '$.nativeThreadRef.nativeId' id,
        payload_json ->> '$.nativeConversationHeadRef.nativeId' head FROM ${prefix}provider_threads
        WHERE json_valid(payload_json) AND coalesce(thread_id,'') NOT LIKE 'import:%' AND coalesce(thread_id,'') NOT LIKE 'thread:import:%'`,
					))
						bindings.push(r.id, r.head);
				if (has(`${prefix}run_attempts`))
					for (const r of pages(
						db,
						`SELECT payload_json ->> '$.nativeThreadId' id FROM ${prefix}run_attempts WHERE json_valid(payload_json)`,
					))
						bindings.push(r.id);
				if (has(`${prefix}provider_turns`))
					for (const a of pages(
						db,
						`SELECT h.provider,coalesce(a.payload_json ->> '$.nativeThreadId',h.payload_json ->> '$.nativeThreadRef.nativeId') id,
        t.completed_at ts,t.payload_json ->> '$.model' model,t.payload_json ->> '$.turnTokenUsage' usage
        FROM ${prefix}provider_turns t JOIN ${prefix}provider_threads h USING(provider_thread_id)
        LEFT JOIN ${prefix}run_attempts a ON a.attempt_id=t.run_attempt_id
        WHERE t.completed_at IS NOT NULL AND coalesce(h.thread_id,'') NOT LIKE '%import:%' AND json_valid(t.payload_json)
        AND json_valid(h.payload_json) AND (a.payload_json IS NULL OR json_valid(a.payload_json))`,
					))
						attempt(() => {
							const u = JSON.parse(a.usage);
							if (!u || !a.id || !inclusive(u).some(Boolean)) return;
							const agent = a.provider.startsWith("claude") ? "claude" : a.provider;
							fallback.push([
								agent,
								a.id,
								"t3",
								day(Date.parse(a.ts)),
								a.model || u.models?.[0] || "unknown",
								{ claude: "anthropic", antigravity: "google", codex: "openai" }[agent] || agent,
								...inclusive(u),
								1,
								Math.floor(Date.parse(a.ts) / MINUTE),
							]);
						});
				return [bindings, fallback];
			}) || [[], []],
	);
	for (const id of bindings) bind(id, "t3");
	const folders = [...roots].flatMap((f) => [f, f.replace(home, "").replace(/[\\/]/g, "-")]).filter(Boolean);
	function app(id, cwd = "") {
		if (ids.has(id)) return ids.get(id);
		if (/^(?:-?herb-|.*[\\/]Herb[\\/])/.test(cwd)) return "herb";
		if (cwd.includes(".paseo-worktrees-") || cwd.includes(".paseo/worktrees/")) return "paseo";
		if (cwd.includes(".herdr-worktrees-") || cwd.includes(".herdr/worktrees/")) return "herdr";
		if (cwd.startsWith("-worktrees-") || cwd.startsWith(join(home, "worktrees") + path.sep)) return "verify";
		if (folders.some((f) => cwd === f || cwd.startsWith(f + path.sep) || cwd.startsWith(`${f}-`))) return "orca";
		if (cwd.includes(".local-share-pi-scratch-") || cwd.includes(".local/share/pi/scratch/")) return "pi-roam";
		return "terminal";
	}
	return { app, t3, orca, fallback, signature: hash(JSON.stringify([...ids])) };
}

// OMP replaces row IDs. Use rollups as the change index; release the WAL between sessions.
function omp(cache, app) {
	const file = join(home, ".omp/stats.db");
	source(file, (db, has) => {
		if (!has("messages")) return;
		const sessions = db
			.prepare(
				has("session_rollup")
					? "SELECT session_file f,requests n,ended_at t,total_tokens v FROM session_rollup"
					: "SELECT session_file f,count(*) n,max(timestamp) t,sum(input_tokens+output_tokens+cache_read_tokens+cache_write_tokens) v FROM messages GROUP BY session_file",
			)
			.all();
		const dirty = new Set(
			has("session_dirty")
				? db
						.prepare("SELECT session_file FROM session_dirty")
						.all()
						.map((r) => r.session_file)
				: [],
		);
		if (dirty.size) for (const f of dirty.difference(new Set(sessions.map((s) => s.f)))) sessions.push({ f });
		const cached = new Map(
			cache
				.prepare("SELECT file,stamp FROM omp")
				.all()
				.map((r) => [r.file, r.stamp]),
		);
		const scan =
			db.prepare(`SELECT timestamp/${MINUTE} m,model,provider,sum(input_tokens) i,sum(output_tokens) o,sum(cache_read_tokens) r,sum(cache_write_tokens) w,count(*) n,total(cost_total) c
      FROM messages WHERE session_file=? GROUP BY 1,2,3`);
		const save = cache.prepare("INSERT OR REPLACE INTO omp VALUES(?,?,?,?,?,?)");
		for (const { f, n, t, v } of sessions) {
			const path = f.replaceAll("\\", "/").split("/sessions/").pop().split("/"),
				id = basename(path[1] || path[0], ".jsonl")
					.split("_")
					.pop();
			const session = [id, ...path.slice(2)].join("/"),
				owner = app(id, path[0]),
				k = hash(f),
				stamp = `${zone}:${n}:${t}:${v}:${owner}`;
			const same = cached.get(k) === stamp && !dirty.has(f);
			cached.delete(k);
			if (same) continue;
			const days = tally(3),
				minutes = tally(1);
			for (const a of scan.iterate(f)) {
				days.add([day(a.m * MINUTE), name(a.model) || "unknown", a.provider, a.i, a.o, a.r, a.w, 0, a.n, a.c]);
				minutes.add([a.m, a.i + a.o + a.r + a.w, a.n]);
			}
			save.run(
				k,
				dirty.has(f) ? "dirty" : stamp,
				session,
				owner,
				JSON.stringify([...days.rows.values()]),
				JSON.stringify([...minutes.rows.values()]),
			);
		}
		const drop = cache.prepare("DELETE FROM omp WHERE file=?");
		for (const k of cached.keys()) drop.run(k);
		// Correct fork overlaps at read time, leaving both cached histories intact.
		cache.exec("DELETE FROM copies");
		if (
			!sessions.length ||
			!db
				.prepare("PRAGMA table_info(messages)")
				.all()
				.some((c) => c.name === "entry_id")
		)
			return;
		const duplicate = db.prepare(`SELECT timestamp,entry_id FROM messages WHERE timestamp>=? AND timestamp<?
      GROUP BY timestamp,entry_id HAVING count(*)>1`);
		const extra =
			db.prepare(`SELECT session_file,timestamp,model,provider,input_tokens i,output_tokens o,cache_read_tokens r,cache_write_tokens w,cost_total c
      FROM messages WHERE timestamp=? AND entry_id=? ORDER BY session_file LIMIT -1 OFFSET 1`);
		const put = cache.prepare("INSERT INTO copies VALUES(?,?)");
		const { lo, hi } = db
			.prepare("SELECT (SELECT min(timestamp) FROM messages) lo,(SELECT max(timestamp) FROM messages) hi")
			.get();
		for (let start = lo; start <= hi; start += 604800000)
			for (const row of duplicate.all(start, start + 604800000))
				for (const a of extra.all(row.timestamp, row.entry_id))
					put.run(
						hash(a.session_file),
						JSON.stringify([
							Math.floor(a.timestamp / MINUTE),
							day(a.timestamp),
							a.model,
							a.provider,
							-a.i,
							-a.o,
							-a.r,
							-a.w,
							0,
							-1,
							-a.c,
						]),
					);
	});
}

// Commit only through the last newline. A large line is copied once, not once per chunk.
function lines(file, start, size, marker, visit) {
	const fd = fs.openSync(file, "r"),
		buf = Buffer.allocUnsafe(Math.min(size - start, 256 * 1024));
	let chunks = [],
		offset = start,
		pos = start;
	try {
		while (pos < size) {
			const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
			if (!n) break;
			const block = buf.subarray(0, n);
			let begin = 0;
			for (let end = block.indexOf(10); end >= 0; end = block.indexOf(10, begin)) {
				const last = block.subarray(begin, end),
					line = chunks.length ? Buffer.concat([...chunks, last]) : last;
				if (line.length && marker(line)) attempt(() => visit(JSON.parse(line.toString()), offset));
				chunks = [];
				begin = end + 1;
				offset = pos + begin;
			}
			if (begin < n) chunks.push(Buffer.from(block.subarray(begin)));
			pos += n;
		}
	} finally {
		fs.closeSync(fd);
	}
	return offset;
}
function inclusive(u) {
	const r = count(u.cachedInputTokens ?? u.cachedReadTokens),
		w = count(u.cacheCreationTokens);
	return [Math.max(0, count(u.inputTokens) - r - w), count(u.outputTokens), r, w];
}
function codex(r, s, ms, emit) {
	const p = r.payload || {};
	if (r.type === "session_meta" && !s.id) {
		// Ignore nested parent headers.
		s.id = name(p.id);
		s.provider = name(p.model_provider) || "openai";
		s.cwd = name(p.cwd);
		s.fork = p.forked_from_id || p.source?.subagent?.thread_spawn?.parent_thread_id ? ms : 0;
		return;
	}
	if (r.type === "turn_context") {
		s.model = name(p.model) || s.model;
		s.turn = name(p.turn_id);
		return;
	}
	const ledger = r.type === "token_usage_record";
	if (!ledger && (p.type !== "token_count" || !p.info)) return;
	const total = p.info?.total_token_usage,
		u = ledger ? p.usage : p.info.last_token_usage;
	const prev = s.total,
		sig = total && [total.input_tokens, total.output_tokens, total.cached_input_tokens].join(":");
	if (sig) s.total = sig;
	// Re-stamped copies retain UUIDv7 turn IDs that predate the child session.
	if (s.fork && (ms <= s.fork || (/^[\da-f]{8}-[\da-f]{4}-7/.test(s.turn) && s.turn < s.id))) return;
	if (!u || !s.model || !s.id) return;
	const i = count(u.input_tokens),
		o = count(u.output_tokens),
		c = count(u.cached_input_tokens);
	if ((!i && !o) || c > i || (u.total_tokens != null && u.total_tokens !== i + o)) return;
	const last = [i, o, c].join(":");
	if (ledger ? !p.response_id : sig ? sig === prev : last === s.last) return;
	s.last = last;
	emit(
		s.id,
		p.response_id || `${s.turn || `${s.id}:${ms}`}:${sig || last}`,
		ms,
		s.model,
		s.provider,
		[i - c, o, c, 0],
		s.cwd,
		ledger ? 0 : 1,
	);
}
// OMP indexes only its own sessions folder. It registers the sessions kept elsewhere (--session-dir), one file each; a
// session's subagents are in the folder of its name.
function* outsideOmp() {
	const register = join(home, ".omp/agent/custom-session-files");
	for (const d of dirs(register))
		for (const line of (attempt(() => fs.readFileSync(join(register, d.name), "utf8")) || "").split("\n")) {
			const file = line.trim();
			if (!file.endsWith(".jsonl")) continue;
			yield file;
			const agents = [];
			walk(file.slice(0, -6), (f) => f.endsWith(".jsonl") && agents.push(f));
			yield* agents;
		}
}
// The name OMP's index gives a session: its ID, then the path of a subagent below it.
function ompSession(file) {
	const parts = file.split(/[\\/]/),
		at = parts.findIndex((p) => /_[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}(\.jsonl)?$/.test(p));
	return at < 0 ? hash(file) : [basename(parts[at], ".jsonl").split("_").pop(), ...parts.slice(at + 1)].join("/");
}
function transcript(agent, file, s, size, emit) {
	const marker =
		agent === "codex"
			? (line) =>
					line.includes('"token_count"') ||
					line.includes('"turn_context"') ||
					line.includes('"session_meta"') ||
					line.includes('"token_usage_record"')
			: agent === "grok"
				? (line) => line.includes('"turn_completed"')
				: agent === "omp"
					? (line) => line.includes('"usage"') || line.includes('"type":"session"')
					: (line) => line.includes('"usage"');
	s.offset = lines(file, s.offset || 0, size, marker, (r, pos) => {
		if (agent === "omp") {
			if (r.type === "session") s.cwd ??= name(r.cwd);
			const m = r.type === "model_usage" ? r : r.type === "message" && r.message?.role === "assistant" && r.message,
				u = m?.usage;
			if (!u) return;
			const time = typeof m.timestamp === "number" ? m.timestamp : Date.parse(m.timestamp);
			// The key by which the index knows it.
			const tokens = [u.input, u.output, u.cacheRead, u.cacheWrite];
			emit(ompSession(file), `${time}:${r.id}`, time, m.model, m.provider, tokens, s.cwd, 0, u.cost?.total);
			return;
		}
		const ms =
			typeof r.timestamp === "number" ? r.timestamp * (r.timestamp < 1e12 ? 1000 : 1) : Date.parse(r.timestamp);
		if (agent === "codex") return codex(r, s, ms, emit);
		if (agent === "grok") {
			const p = r.params,
				update = p?.update,
				u = update?.usage;
			if (update?.sessionUpdate !== "turn_completed" || !u) return;
			const time = p._meta?.agentTimestampMs ?? ms;
			let entries = Object.entries(u.modelUsage || {}).filter(([, v]) => v && inclusive(v).some(Boolean));
			if (!entries.length) entries = [["grok", u]];
			for (const [model, v] of entries) {
				emit(
					p.sessionId,
					`${p.sessionId}:${time}:${update.prompt_id ?? pos}:${model}`,
					time,
					model,
					"xai",
					inclusive(v),
				);
			}
			return;
		}
		const m = r.message,
			u = m?.usage;
		if (m?.role !== "assistant" || !u || !m.model || m.model === "<synthetic>") return;
		const id = r.sessionId || basename(file, ".jsonl"),
			key = m.id || r.requestId ? `${m.id || ""}:${r.requestId || ""}` : r.uuid || `${id}:${pos}`;
		const tokens = (a) => [a.input_tokens, a.output_tokens, a.cache_read_input_tokens, a.cache_creation_input_tokens];
		emit(id, key, ms, m.model, "anthropic", tokens(u), r.cwd);
		for (const [j, v] of (u.iterations || []).entries())
			if (v.type === "advisor_message") emit(id, `${key}:${j}`, ms, v.model, "anthropic", tokens(v), r.cwd);
	});
}

// Generation and step metadata mirror the same calls. Never fetch step_payload.
function fields(buf, wanted) {
	let p = 0;
	const out = {};
	function integer() {
		for (let n = 0, k = 0; k < 70 && p < buf.length; k += 7) {
			const b = buf[p++];
			n += (b & 127) * 2 ** k;
			if (b < 128) return n;
		}
		throw Error("Invalid metadata");
	}
	while (p < buf?.length) {
		const key = integer(),
			tag = key >> 3;
		let value;
		switch (key & 7) {
			case 0:
				value = integer();
				break;
			case 1:
				p += 8;
				continue;
			case 5:
				p += 4;
				continue;
			case 2: {
				const n = integer();
				value = buf.subarray(p, p + n);
				p += n;
				break;
			}
			default:
				throw Error("Invalid wire type");
		}
		if (wanted.includes(tag)) {
			if (tag === 17 || tag === 28) {
				out[tag] ??= [];
				out[tag].push(value);
			} else out[tag] = value;
		}
	}
	return out;
}
function antigravity(file, emit) {
	const id = basename(file, ".db"),
		text = (b) => (b instanceof Uint8Array ? Buffer.from(b).toString() : "");
	source(file, (db, has) => {
		const seen = new Map(),
			times = new Map();
		// Only the steps have times, so read those first.
		for (const pass of ["times", "gen_metadata", "steps"]) {
			const step = pass !== "gen_metadata",
				table = step ? "steps" : pass;
			if (!has(table)) continue;
			for (const r of pages(db, `SELECT idx,${step ? "metadata" : "data"} data FROM ${table}`))
				attempt(() => {
					const meta = step
						? fields(r.data, [1, 8, 9, 24, 28])
						: fields(fields(r.data, [1])[1], [4, 9, 17, 19, 21]);
					const model = step ? fields(meta[24], [8, 12]) : meta;
					const label = text(model[step ? 12 : 19]) || text(model[step ? 8 : 21]);
					const own = fields(step ? meta[8] || meta[1] : fields(meta[9], [4])[4], [1])[1];
					const usages = [meta[step ? 9 : 4], ...(meta[step ? 28 : 17] || []).map((v) => fields(v, [2])[2])];
					for (const [j, usage] of usages.entries())
						if (usage) {
							const a = fields(usage, [1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
							const keys = [11, 12, 7].map((k) => text(a[k])).filter(Boolean);
							if (pass === "times") {
								for (const k of keys) if (own) times.set(k, own);
								continue;
							}
							const ts = own || times.get(keys.find((k) => times.has(k))),
								tokens = [a[2], Math.max(a[3] || 0, (a[9] || 0) + (a[10] || 0)), a[5], a[4]];
							if (!tokens.some(count)) continue;
							// The file's own time says nothing about this call: leave it out as damaged, which ends the coverage.
							if (!ts) throw TypeError("Usage without a time");
							const key = keys.map((k) => seen.get(k)).find(Boolean) || keys[0] || `${id}:${r.idx}:${j}`;
							for (const k of keys) seen.set(k, key);
							emit(id, key, ts * 1000, label || `model-${a[1] || "unknown"}`, "google", tokens);
						}
				});
		}
	});
}

function walk(root, visit) {
	for (const d of dirs(root))
		if (d.isFile() || d.isDirectory()) d.isFile() ? visit(join(root, d.name)) : walk(join(root, d.name), visit);
}
// OMP's index trails its session files by minutes. True once it holds everything they do.
function syncOmp() {
	if (!stat(join(home, ".omp"))) return true;
	const { BUN_BE_BUN: _, ...clean } = env;
	const sync = { env: clean, stdio: "ignore", timeout: 300000, windowsHide: true };
	return require("node:child_process").spawnSync("omp", ["stats", "--json"], sync).status === 0;
}
// Returns the version of the counted usage, and the time up to which nothing in the rolling hours is missing from it:
// 0 when a source could not be read this time.
function collect(output, known) {
	const began = Date.now(),
		synced = syncOmp();
	const db = new Database(join(cacheDir, "usage.db"));
	const columns = db.prepare("PRAGMA table_info(omp)").all().length;
	// REMOVE-AFTER: 2027-01-12 drop once legion and daniel-pc have refreshed onto the 5-column omp cache
	if (columns === 4) db.exec("BEGIN; DROP TABLE omp; DROP TABLE files; ALTER TABLE events RENAME TO legacy; COMMIT");
	// REMOVE-AFTER: 2027-01-31 drop once every computer has read its logs again for the minutes
	if (columns === 5)
		db.exec(
			"BEGIN; DROP TABLE omp; DELETE FROM files; DELETE FROM memo; ALTER TABLE events ADD COLUMN minute; COMMIT",
		);
	db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS omp(file TEXT PRIMARY KEY,stamp,id,app,rows,minutes) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS copies(file,row);
    CREATE TABLE IF NOT EXISTS files(file TEXT PRIMARY KEY,size,stamp,state) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS events(file,key,id,agent,app,model,provider,date,i,o,r,w,rank,minute,cost,PRIMARY KEY(file,key)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS memo(file TEXT PRIMARY KEY,stamp,data) WITHOUT ROWID`);
	// REMOVE-AFTER: 2027-01-31 drop once every computer has read OMP again: earlier caches lack its requests and cost
	if (!db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name='cost'").get())
		db.exec(`BEGIN; ALTER TABLE events ADD COLUMN cost; DELETE FROM omp;
      DELETE FROM files WHERE file IN (SELECT file FROM events WHERE agent='omp'); DELETE FROM memo; COMMIT`);
	// REMOVE-AFTER: 2027-01-31 drop once every computer has read OMP's index again: earlier caches hold 31 days of its minutes
	const { user_version } = db.prepare("PRAGMA user_version").get();
	if (!user_version) db.exec("BEGIN; DELETE FROM omp; DELETE FROM memo; PRAGMA user_version=1; COMMIT");
	// REMOVE-AFTER: 2027-01-31 drop once every computer has read Antigravity again: earlier caches hold the file's time.
	// What has no log any more keeps its day, but its time is unknown.
	if (user_version < 2)
		db.exec(`BEGIN; DELETE FROM files WHERE file IN (SELECT file FROM events WHERE agent='antigravity');
      UPDATE events SET minute=NULL WHERE agent='antigravity'; DELETE FROM memo WHERE file='snapshot'; PRAGMA user_version=2; COMMIT`);
	const prior = db.prepare("SELECT * FROM files WHERE file=?"),
		save = db.prepare("INSERT OR REPLACE INTO files VALUES(?,?,?,?)");
	const load = db.prepare("SELECT * FROM memo WHERE file=?"),
		store = db.prepare("INSERT OR REPLACE INTO memo VALUES(?,?,?)");
	function memo(file, read, stamp = zone + signature(file)) {
		const k = hash(file),
			old = load.get(k);
		if (old?.stamp === stamp) return JSON.parse(old.data);
		const value = read();
		store.run(k, stamp, JSON.stringify(value));
		return value;
	}
	const { app, t3, orca, fallback, signature: ownersKey } = owners(memo);
	const ompFile = join(home, ".omp/stats.db"),
		ompStamp = zone + ownersKey + signature(ompFile);
	const before = skipped;
	const ompRead = memo(
		ompFile,
		() => {
			omp(db, app);
			return skipped === before;
		},
		ompStamp,
	);
	const put = db.prepare(`INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(file,key) DO UPDATE SET
    i=excluded.i,o=excluded.o,r=excluded.r,w=excluded.w,cost=excluded.cost
    WHERE excluded.i+excluded.o+excluded.r+excluded.w>i+o+r+w`);
	const roots = new Map(),
		subdirs = {
			codex: ["sessions", "archived_sessions"],
			claude: ["projects"],
			grok: ["sessions"],
			antigravity: ["conversations"],
		};
	function config(agent, dir, origin = "terminal", folders = subdirs[agent]) {
		if (typeof dir === "string" && dir && folders)
			for (const sub of folders) roots.set(join(dir, sub), { agent, origin });
	}
	config("claude", join(home, ".claude"));
	config("claude", env.CLAUDE_CONFIG_DIR);
	config("codex", join(home, ".codex"));
	config("codex", env.CODEX_HOME);
	config("codex", join(orca, "codex-runtime-home/home"), "orca");
	config("grok", join(home, ".grok"));
	config("codex", t3, "t3", ["usage/codex-samples"]);
	for (const d of ["antigravity-cli", "antigravity", "antigravity-ide", "antigravity-backup"])
		config("antigravity", join(home, ".gemini", d));
	config("antigravity", join(home, ".config/antigravity"));
	for (const d of env.ANTIGRAVITY_DATA_DIR?.split(",") || []) config("antigravity", d.trim());
	const anti = join(t3, "providers/antigravity");
	for (const d of dirs(anti)) config("antigravity", join(anti, d.name, "antigravity-acp"), "t3");
	for (const p of Object.values(json(join(t3, "settings.json")).providerInstances || {}))
		attempt(() => {
			const agent = p.driver === "claudeAgent" ? "claude" : p.driver;
			config(agent, p.config?.homePath || p.config?.codexHome);
			for (const e of p.environment || [])
				if (["CODEX_HOME", "CLAUDE_CONFIG_DIR"].includes(e.name)) config(agent, e.value);
		});
	const drop = db.prepare("DELETE FROM events WHERE file=?"),
		first = db.prepare("SELECT min(minute) m FROM events WHERE file=?"),
		invalidate = db.prepare("DELETE FROM memo WHERE file='snapshot'");
	let noted = 0;
	function parse(file, agent, origin) {
		const start = skipped,
			info = stat(file);
		if (!info) return;
		const key = hash(file),
			old = prior.get(key),
			stamp = zone + (file.endsWith(".jsonl") ? fingerprint(info) : signature(file));
		if (old?.stamp === stamp) return;
		let s = old ? JSON.parse(old.state) : {};
		let append = false;
		if (file.endsWith(".jsonl")) {
			const buf = Buffer.alloc(Math.min(info.size, 512)),
				fd = fs.openSync(file, "r");
			try {
				fs.readSync(fd, buf, 0, buf.length, 0);
			} finally {
				fs.closeSync(fd);
			}
			append = old && info.size > old.size && info.ino === s.ino && s.prefix === hash(buf.subarray(0, old.size));
			if (!append) s = {};
			s.ino = info.ino;
			s.prefix = hash(buf);
		} else s = {};
		function emit(id, response, ms, model, provider, tokens, cwd, rank = 0, cost = 0) {
			// OMP's index counts its calls without tokens as requests too.
			if (!name(id) || !name(model) || !Number.isFinite(ms) || !(agent === "omp" || tokens.some(count))) return;
			const owner = app(id.split("/")[0], cwd);
			put.run(
				key,
				agent === "omp" ? response : hash(`${agent}:${response}`),
				id,
				agent,
				owner === "terminal" ? origin : owner,
				model,
				name(provider),
				day(ms),
				...tokens.map(count),
				rank,
				Math.floor(ms / MINUTE),
				Number.isFinite(cost) ? cost : 0,
			);
		}
		db.exec("BEGIN");
		try {
			if (!append) drop.run(key);
			if (agent === "antigravity") antigravity(file, emit);
			else if (agent === "opencode")
				source(file, (src, has) => {
					if (has("message"))
						for (const a of pages(
							src,
							`SELECT m.id,m.session_id sid,m.time_created ts,m.data ->> '$.tokens' tokens,
          m.data ->> '$.providerID' provider,m.data ->> '$.modelID' model,s.directory cwd FROM message m LEFT JOIN session s ON s.id=m.session_id
          WHERE json_valid(m.data) AND m.data ->> '$.role'='assistant'`,
						))
							attempt(() => {
								const t = JSON.parse(a.tokens);
								if (t)
									emit(
										a.sid,
										a.id,
										a.ts,
										a.model,
										a.provider,
										[t.input, count(t.output) + count(t.reasoning), t.cache?.read, t.cache?.write],
										a.cwd,
									);
							});
				});
			else transcript(agent, file, s, info.size, emit);
			const lost = skipped - start;
			// The time of a malformed record is unknown: any time since the file began. A copied file is younger than its records.
			if (lost) s.lost = [Math.min(info.birthtimeMs, (first.get(key).m ?? Infinity) * MINUTE), began];
			save.run(key, info.size, stamp, JSON.stringify(s));
			invalidate.run();
			db.exec("COMMIT");
			noted += lost;
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
	}
	for (const [root, { agent, origin }] of roots)
		walk(root, (file) => {
			if (
				agent === "antigravity"
					? file.endsWith(".db")
					: agent === "grok"
						? basename(file) === "updates.jsonl"
						: file.endsWith(".jsonl")
			)
				attempt(() => parse(file, agent, origin));
		});
	for (const file of outsideOmp()) attempt(() => parse(file, "omp", "terminal"));
	attempt(() =>
		parse(join(env.XDG_DATA_HOME || join(home, ".local/share"), "opencode/opencode.db"), "opencode", "terminal"),
	);
	// REMOVE-AFTER: 2027-01-12 drop once legion and daniel-pc have refreshed onto the 5-column omp cache
	// Earlier caches had no file ownership. Keep only already-pruned sessions.
	if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy'").get()) {
		db.exec("BEGIN");
		for (const a of db
			.prepare("SELECT * FROM legacy WHERE (agent,id) NOT IN (SELECT agent,id FROM events)")
			.iterate())
			put.run(
				"legacy",
				...[a.key, a.id, a.agent, a.app, a.model, a.provider, day(a.ts), a.i, a.o, a.r, a.w, 0],
				Math.floor(a.ts / MINUTE),
				0,
			);
		db.exec("DROP TABLE legacy; COMMIT");
	}
	const stamp = hash(ompStamp + JSON.stringify(fallback)),
		snapshot = load.get("snapshot");
	if (snapshot?.stamp !== stamp) {
		// A session copied into or out of OMP's own folder: the index has these calls already.
		source(ompFile, (index, has) => {
			if (!has("messages")) return;
			const indexed = index.prepare("SELECT 1 FROM messages WHERE timestamp=? AND entry_id=? LIMIT 1");
			const calls = db.prepare("SELECT DISTINCT key FROM events WHERE agent='omp'").all();
			const known = calls.filter(({ key }) => {
				const at = key.indexOf(":");
				return indexed.get(Number(key.slice(0, at)), key.slice(at + 1));
			});
			// One pass: events has no index by key, and reading every session again brings back thousands of them.
			if (known.length)
				db.prepare("DELETE FROM events WHERE agent='omp' AND key IN (SELECT value FROM json_each(?))").run(
					JSON.stringify(known.map((c) => c.key)),
				);
		});
		const rows = tally(6),
			minutes = tally(4);
		const used = (agent, id, fallback, minute) => minutes.add([agent, id, fallback, ...minute]);
		for (const a of db.prepare("SELECT * FROM omp").iterate()) {
			for (const row of JSON.parse(a.rows)) rows.add(["omp", a.id, a.app, ...row]);
			for (const row of JSON.parse(a.minutes)) used("omp", a.id, 0, row);
		}
		for (const a of db.prepare("SELECT id,app,row FROM copies JOIN omp USING(file)").iterate()) {
			const [minute, ...row] = JSON.parse(a.row);
			rows.add(["omp", a.id, a.app, ...row]);
			used("omp", a.id, 0, [minute, row[3] + row[4] + row[5] + row[6], -1]);
		}
		// One source class per session and day, one copy per response, even after rotation.
		for (const a of db
			.prepare(`WITH sources AS (SELECT *,min(rank) OVER (PARTITION BY agent,id,date) best FROM events)
      SELECT *,max(i+o+r+w) FROM sources WHERE rank=best GROUP BY key`)
			.iterate()) {
			const bound = app(a.id),
				owner = bound === "terminal" ? a.app : bound;
			rows.add([a.agent, a.id, owner, a.date, a.model, a.provider, a.i, a.o, a.r, a.w, 0, 1, a.cost ?? 0]);
			if (a.minute !== null) used(a.agent, a.id, 0, [a.minute, a.i + a.o + a.r + a.w, 1]);
		}
		// T3 records a turn, not its requests: it counts as one.
		for (const [agent, id, , , , , i, o, r, w, , minute] of fallback)
			used(agent, id, 1, [minute, i + o + r + w, 1]);
		const sessions = new Map();
		for (const [agent, id, fallback, ...minute] of minutes.rows.values()) {
			if (!minute[2]) continue;
			const k = JSON.stringify([agent, id, fallback]);
			if (!sessions.has(k)) sessions.set(k, [agent, id, fallback, []]);
			sessions.get(k)[3].push(minute);
		}
		const body = JSON.stringify([
			// OMP's calls without tokens are requests all the same.
			...[...rows.rows.values()].filter((r) => r[6] + r[7] + r[8] + r[9] > 0 || r[11] > 0),
			// Without the minute a T3 turn is counted at: a row's later fields are its requests and cost.
			...fallback.map((r) => r.slice(0, 11)),
			...sessions.values(),
		]);
		store.run("snapshot", stamp, body);
	}
	const data = snapshot?.stamp === stamp ? snapshot.data : load.get("snapshot").data,
		version = hash(data);
	if (version !== known) for (const row of JSON.parse(data)) output(row);
	// Usage with a date but no time breaks the hours from that day on. Its log is gone, so only its age repairs that.
	const undated = db.prepare("SELECT min(date) d FROM events WHERE minute IS NULL AND date>=?").get(day(began - COVERED)).d;
	const lost = db
		.prepare("SELECT min(state ->> '$.lost[0]') t FROM files WHERE state ->> '$.lost[1]'>=?")
		.get(began - COVERED).t;
	db.close();
	// The calendar day starts up to 14 hours before its UTC midnight.
	const breaks = [began, undated ? Date.parse(undated) - 14 * HOUR : began, lost ?? began];
	const whole = synced && ompRead && skipped - before === noted;
	return { version, through: whole ? Math.max(0, Math.floor(Math.min(...breaks))) : 0 };
}
try {
	os.setPriority(0, os.constants.priority.PRIORITY_LOW);
} catch {
	/* already constrained */
}

const labels = {
	omp: "OMP",
	claude: "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
	antigravity: "Antigravity",
	grok: "Grok",
	t3: "T3 Code",
	orca: "Orca",
	"pi-roam": "Pi Roam",
	verify: "Verify",
	paseo: "Paseo",
	herdr: "Herdr",
	herb: "Herb",
	burn: "Burn",
	other: "Other",
};
function modelId(id) {
	return id
		.replace(/^(anthropic|google|openai|deepseek|antigravity|openrouter)\//i, "")
		.replace(/-\d{8}$/, "")
		.replace(/^(claude-\w+-\d+)\.(\d+)/, "$1-$2")
		.replace(/^(gpt|gemini)-(\d+)-(\d+)(?=-|$)/, "$1-$2.$3");
}
function display(id) {
	return (
		labels[id] ||
		id
			.replace(/^(claude-\w+-\d+)-(\d+)/, "$1.$2")
			.split("-")
			.map((s) => ({ gpt: "GPT", deepseek: "DeepSeek", swe: "SWE" })[s] || s.charAt(0).toUpperCase() + s.slice(1))
			.join(" ")
			.replace(/^GPT (\d)/, "GPT-$1")
	);
}
function report(rows, today) {
	const days = new Map(),
		periods = [7, 30, 0].map((n) => ({
			n,
			tokens: 0,
			agents: new Map(),
			apps: new Map(),
			models: new Map(),
			devices: new Map(),
		}));
	function add(map, id, tokens, provider) {
		const row = map.get(id) || { id, name: display(id), provider, tokens: 0 };
		if (row.provider !== provider) row.provider = "multiple";
		row.tokens += tokens;
		map.set(id, row);
	}
	for (const { agent, app, date, model, provider, device, tokens } of rows) {
		const age = (Date.parse(today) - Date.parse(date)) / 86400000;
		days.set(date, (days.get(date) || 0) + tokens);
		for (const q of periods)
			if (age >= 0 && (!q.n || age < q.n)) {
				q.tokens += tokens;
				add(q.agents, agent, tokens);
				add(q.apps, app, tokens);
				add(q.models, modelId(model), tokens, provider);
				q.devices.set(device, (q.devices.get(device) || 0) + tokens);
			}
	}
	const ordered = [...days].sort(([a], [b]) => a.localeCompare(b));
	const totals = { tokens: 0, peak: 0, peakDay: "", active: days.size, longest: 0, streak: 0 };
	let prev = 0;
	for (const [date, n] of ordered) {
		totals.tokens += n;
		if (n > totals.peak) {
			totals.peak = n;
			totals.peakDay = date;
		}
		totals.streak = Date.parse(date) - prev === 86400000 ? totals.streak + 1 : 1;
		totals.longest = Math.max(totals.longest, totals.streak);
		prev = Date.parse(date);
	}
	if (Date.parse(today) - prev > 86400000) totals.streak = 0;
	const base = {
		name: os.userInfo().username,
		since: ordered[0]?.[0] || "",
		today,
		totals,
		days: ordered.filter(([d]) => Date.parse(today) - Date.parse(d) <= 370 * 86400000 && d <= today),
	};
	const list = (m) => [...m.values()].sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
	return periods.map((q) => [
		q.n,
		{
			...base,
			usage: {
				tokens: q.tokens,
				agents: list(q.agents),
				apps: list(q.apps),
				models: list(q.models),
				devices: Object.fromEntries(q.devices),
			},
		},
	]);
}

// The rolling hours before `end`, from the same copy of each session as the days. An hour without usage is a zero only
// when every computer was read through its end; it is left out otherwise. `recent` splits the last day finer by the same
// rule. `history` has the hours before those, back to the first usage, and only those with usage: no coverage reaches them.
function rolling(db, hosts, end) {
	const slots = (n, size) =>
		Array.from({ length: n }, (_, s) => ({ at: (end - (n - s) * size) / 1000, tokens: 0, requests: 0 }));
	const start = end - HOURS * HOUR,
		hours = slots(HOURS, HOUR),
		recent = slots((24 * HOUR) / RECENT, RECENT),
		history = new Map();
	const add = (slot, tokens, requests) => {
		if (!slot) return;
		slot.tokens += tokens;
		slot.requests += requests;
	};
	const sessions = db.prepare(`WITH copies AS (SELECT agent,session,device,fallback,sum(tokens) n
      FROM (SELECT agent,session,device,fallback,tokens FROM claims UNION ALL SELECT agent,session,device,fallback,0 FROM minutes)
      GROUP BY agent,session,device,fallback),
      ranked AS (SELECT *,row_number() OVER (PARTITION BY agent,session ORDER BY n=0,fallback,n DESC,device) rank FROM copies)
      SELECT data FROM minutes JOIN ranked USING(agent,session,device,fallback) WHERE rank=1`);
	for (const { data } of sessions.iterate())
		for (const [minute, tokens, requests] of JSON.parse(data)) {
			const ms = minute * MINUTE,
				s = Math.floor((ms - start) / HOUR);
			if (s < 0 && !history.has(s)) history.set(s, { at: start / 1000 + s * 3600, tokens: 0, requests: 0 });
			add(s < 0 ? history.get(s) : hours[s], tokens, requests);
			add(recent[Math.floor((ms - end + 24 * HOUR) / RECENT)], tokens, requests);
		}
	const through = db.prepare("SELECT through FROM coverage WHERE id=?");
	const computers = hosts.map(({ host, name }) => ({
		name,
		through: Math.floor((through.get(host)?.through ?? 0) / 1000),
	}));
	const whole = Math.min(...computers.map((c) => c.through));
	const known = (slots, step) => slots.filter((s) => s.requests || s.at + step <= whole);
	const series = (step, slots) => ({ step, rows: slots.map((s) => [s.at, s.tokens, s.requests]) });
	return {
		end,
		hours: known(hours, 3600),
		computers,
		history: series(3600, [...history.values()].sort((a, b) => a.at - b.at)),
		recent: series(RECENT / 1000, known(recent, RECENT / 1000)),
	};
}

// Replace a device atomically. Native logs on any device outrank app fallbacks.
function refresh(dir, hosts, end) {
	const db = new Database(join(dir, "machines.db"));
	db.exec(`PRAGMA busy_timeout=10000;
    CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,name,updated,state,error);
    CREATE TABLE IF NOT EXISTS versions(id TEXT PRIMARY KEY,version);
    CREATE TABLE IF NOT EXISTS claims(device,agent,session,app,date,model,provider,tokens,fallback,requests,cost);
    CREATE TABLE IF NOT EXISTS minutes(device,agent,session,fallback,data);
    CREATE TABLE IF NOT EXISTS coverage(id TEXT PRIMARY KEY,through);
    CREATE INDEX IF NOT EXISTS sessions ON claims(agent,session,device,fallback);
    CREATE TABLE IF NOT EXISTS summary(day,body)`);
	// REMOVE-AFTER: 2027-01-31 drop once Spark's machines.db has requests and cost
	if (!db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='cost'").get())
		db.exec("BEGIN; ALTER TABLE claims ADD COLUMN requests; ALTER TABLE claims ADD COLUMN cost; COMMIT");
	const put = db.prepare("INSERT INTO claims VALUES(?,?,?,?,?,?,?,?,?,?,?)"),
		putMinutes = db.prepare("INSERT INTO minutes VALUES(?,?,?,?,?)");
	const ssh = [
		"-T",
		"-oBatchMode=yes",
		"-oStrictHostKeyChecking=yes",
		"-oUpdateHostKeys=no",
		"-oConnectTimeout=7",
		"-oServerAliveInterval=15",
		"-oServerAliveCountMax=3",
		"--",
	];
	const run = require("node:child_process").spawnSync;
	const script = `process.env.TOKEN_USAGE_ZONE=${JSON.stringify(zone)};\n${fs.readFileSync(__filename, "utf8")}`;
	for (const { host, name: label, local } of hosts) {
		let state = "error";
		try {
			const known = db.prepare("SELECT version FROM versions WHERE id=?").get(host)?.version || "",
				rows = [];
			let version, through;
			if (local) ({ version, through } = collect((row) => rows.push(row), known));
			else {
				const probe = run("ssh", [...ssh, host, "echo %OS%"], { encoding: "utf8", timeout: 12000 });
				if (probe.status !== 0) {
					state = "offline";
					throw Error();
				}
				const cmd = probe.stdout.includes("Windows_NT")
					? 'if exist "%LOCALAPPDATA%\\Programs\\omp\\omp.exe" (set "BUN_BE_BUN=1"&& "%LOCALAPPDATA%\\Programs\\omp\\omp.exe" -) else (node -)'
					: "export PATH=$HOME/.local/bin:$PATH; if command -v bun >/dev/null; then exec bun -; elif command -v omp >/dev/null; then BUN_BE_BUN=1 exec omp -; else exec node -; fi";
				const result = run("ssh", [...ssh, host, cmd], {
					input: `process.env.TOKEN_USAGE_KNOWN=${JSON.stringify(known)};\n${script}`,
					encoding: "utf8",
					timeout: 600000,
					maxBuffer: 67108864,
				});
				[, version, through] = result.stdout?.match(/end ([a-f0-9]{32}) (\d+)\r?\n$/) || [];
				if (result.status !== 0 || !version)
					throw Error(result.stderr?.trim().slice(-300) || result.error?.message || "It ended early");
				for (const line of result.stdout.split("\n")) if (line.startsWith("[")) rows.push(JSON.parse(line));
			}
			db.exec("BEGIN");
			if (version !== known) {
				db.prepare("DELETE FROM claims WHERE device=?").run(host);
				db.prepare("DELETE FROM minutes WHERE device=?").run(host);
				for (const row of rows) {
					if (Array.isArray(row[3])) {
						putMinutes.run(host, row[0], row[1], row[2], JSON.stringify(row[3]));
						continue;
					}
					const [agent, id, app, date, model, provider, i, o, r, w, fallback = 0, requests = 0, cost = 0] = row;
					if (!name(agent) || !name(id) || !name(app) || !name(model) || !/^\d{4}-\d\d-\d\d$/.test(date))
						throw Error();
					put.run(
						host,
						agent,
						id,
						app,
						date,
						model,
						name(provider),
						count(i) + count(o) + count(r) + count(w),
						fallback,
						count(requests),
						Number.isFinite(cost) ? cost : 0,
					);
				}
				db.prepare("INSERT OR REPLACE INTO versions VALUES(?,?)").run(host, version);
				db.exec("DELETE FROM summary");
			}
			// An unreadable source leaves the coverage where the last whole read put it.
			if (Number(through)) db.prepare("INSERT OR REPLACE INTO coverage VALUES(?,?)").run(host, Number(through));
			db.prepare("INSERT OR REPLACE INTO devices VALUES(?,?,?,'ok','')").run(host, label, Date.now());
			db.exec("COMMIT");
		} catch (e) {
			try {
				db.exec("ROLLBACK");
			} catch {
				/* it failed before the transaction */
			}
			if (state === "error") {
				console.error(`${host}: ${e.message}`);
				// Reached and never counted: a server without agents.
				if (!local && !db.prepare("SELECT 1 FROM versions WHERE id=?").get(host)) {
					db.prepare("DELETE FROM devices WHERE id=?").run(host);
					continue;
				}
			}
			db.prepare(
				`INSERT INTO devices VALUES(?,?,0,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,error=excluded.error`,
			).run(host, label, state, state === "offline" ? "Could not connect." : "Could not read usage.");
		}
	}
	const devices = db.prepare("SELECT * FROM devices ORDER BY id").all();
	// Keep the most complete native copy and recover the launcher from any copy.
	const today = day(Date.now()),
		updated = Date.now();
	let body = db.prepare("SELECT body FROM summary WHERE day=?").get(today)?.body;
	if (!body) {
		const rows =
			db.prepare(`WITH copies AS (SELECT agent,session,device,fallback,sum(tokens) n,max(nullif(app,'terminal')) owner
      FROM claims GROUP BY agent,session,device,fallback),
      ranked AS (SELECT *,row_number() OVER (PARTITION BY agent,session ORDER BY fallback,n DESC,device) rank,
        max(owner) OVER (PARTITION BY agent,session) origin FROM copies)
      SELECT u.device,u.agent,coalesce(r.origin,'other') app,u.date,u.model,u.provider,sum(u.tokens) tokens,
        sum(u.requests) requests,sum(u.cost) cost
      FROM claims u JOIN ranked r USING(agent,session,device,fallback) WHERE r.rank=1
      GROUP BY u.device,u.agent,3,u.date,u.model,u.provider`);
		// OMP's requests and cost, from the same copy of each session. A computer not read since claims have them is left
		// out, and one whose sessions all count elsewhere is empty.
		const omp = {};
		for (const { device } of db
			.prepare("SELECT DISTINCT device FROM claims WHERE agent='omp' AND requests IS NOT NULL")
			.all())
			omp[device] = {};
		function* tokenRows() {
			for (const row of rows.iterate()) {
				if (row.agent === "omp" && row.requests !== null) {
					const sum = (omp[row.device][row.date] ??= [0, 0]);
					sum[0] += row.requests;
					sum[1] += row.cost;
				}
				// Requests without tokens make no day, app or model of the token report.
				if (row.tokens) yield row;
			}
		}
		const periods = report(tokenRows(), today);
		body = JSON.stringify([["omp", omp], ...periods]);
		db.exec("DELETE FROM summary");
		db.prepare("INSERT INTO summary VALUES(?,?)").run(today, body);
	}
	process.stdout.write(`hours\t${JSON.stringify(rolling(db, hosts, end))}\n`);
	for (const [days, r] of JSON.parse(body)) {
		if (days !== "omp") {
			r.updated = updated;
			r.usage.devices = devices
				.map((d) => ({ ...d, tokens: r.usage.devices[d.id] || 0 }))
				.sort((a, b) => b.tokens - a.tokens);
		}
		process.stdout.write(`${days}\t${JSON.stringify(r)}\n`);
	}
	db.close();
}
// SQLite's file lock is released by the OS even after a forced termination.
fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
const lock = new Database(join(cacheDir, "lock.db"));
lock.exec("PRAGMA busy_timeout=600000; BEGIN EXCLUSIVE");
try {
	if (process.argv[2] === "--refresh") {
		const { hosts = [], end = Math.floor(Date.now() / MINUTE) * MINUTE } = JSON.parse(fs.readFileSync(0, "utf8"));
		if (!hosts.some((h) => h.local)) hosts.unshift({ host: "local", name: "Spark", local: true });
		refresh(process.argv[3], hosts, end);
	} else {
		const { version, through } = collect(
			(row) => process.stdout.write(`${JSON.stringify(row)}\n`),
			env.TOKEN_USAGE_KNOWN,
		);
		process.stdout.write(`end ${version} ${through}\n`);
	}
	if (skipped) console.error(`Skipped ${skipped} malformed usage records or files`);
} finally {
	lock.close();
}
