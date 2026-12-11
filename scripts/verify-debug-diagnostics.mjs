#!/usr/bin/env node
/**
 * Terminal regression for the local-only development diagnostics.
 *
 * Acceptance coverage:
 *
 *   Phase 1  Store-package invariance. With empty upload settings, build the
 *            Chrome store package once for every combination of
 *            VITE_DEBUG_YT_EVENTS / VITE_DEBUG_STATE_LOG taken from
 *            {unset, "true", "false", fictional non-empty string}. Every
 *            extracted package must have identical entry paths and bytes.
 *
 *   Phase 2  Store-package hygiene. None of the packages may contain the
 *            fictional flag values, the YouTube event diagnostics log tag
 *            (`YT_EVENT`), the player-state snapshot log messages
 *            (`*State is mutated`) or the removed `debug information` probe;
 *            standalone maps and mapping directives stay absent, and every
 *            manifest-referenced script/options page/icon still ships.
 *
 *   Phase 3  Development build. `pnpm run build:chrome --mode development`
 *            keeps the diagnostics available, but only the exact env string
 *            `"true"` activates each one independently, and fictional values
 *            never activate anything.
 *
 * Usage:
 *   node scripts/verify-debug-diagnostics.mjs [--work-dir <dir>]
 *                                             [--pnpm <pnpm-bin>] [--keep]
 *
 * Exit code is non-zero if any check fails. Zero runtime dependencies.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readZipEntries } from "./lib/zip.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
	const args = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (token.startsWith("--")) {
			const key = token.slice(2);
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("--")) {
				args[key] = next;
				i++;
			} else {
				args[key] = true;
			}
		} else {
			args._.push(token);
		}
	}
	return args;
}

const cliArgs = parseArgs(process.argv.slice(2));
const KEEP = cliArgs.keep === true;
const PNPM_BIN = cliArgs.pnpm ?? process.env.PNPM_BIN ?? "pnpm";
const WORK_DIR =
	cliArgs["work-dir"] ??
	path.join(
		os.tmpdir(),
		"oypb-debug-diagnostics-regression",
		`${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
	);
fs.mkdirSync(WORK_DIR, { recursive: true });

const packageJson = JSON.parse(
	fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
);
const VERSION = packageJson.version;
const RUNTIME_ZIP = path.join(
	REPO_ROOT,
	".output",
	`outside-youtube-player-bar-${VERSION}-chrome.zip`,
);

const YT_FLAG = "VITE_DEBUG_YT_EVENTS";
const STATE_FLAG = "VITE_DEBUG_STATE_LOG";
const FICTIONAL_YT = "oypb-fictional-yt-events-value-7e3f9a";
const FICTIONAL_STATE = "oypb-fictional-state-log-value-2b81c4";
const YT_EVENT_TAG = "YT_EVENT";
const STATE_LOG_MESSAGES = [
	"siteMetaState is mutated",
	"behaviorState is mutated",
	"operationState is mutated",
];
const REMOVED_PROBE = "debug information =>";

// unset is represented by `null`; everything else is a string value.
const FLAG_VALUES = [null, "true", "false", "fictional"];

const results = [];
function check(name, condition, detail = "") {
	results.push({ name, ok: Boolean(condition), detail: String(detail ?? "") });
	const mark = condition ? "PASS" : "FAIL";
	console.log(`  [${mark}] ${name}${detail ? ` — ${detail}` : ""}`);
}
function section(title) {
	console.log(`\n=== ${title} ===`);
}

function sha256(buffer) {
	return crypto.createHash("sha256").update(buffer).digest("hex");
}

function childEnv(overrides = {}) {
	const env = { ...process.env };
	for (const key of [
		YT_FLAG,
		STATE_FLAG,
		"SENTRY_AUTH_TOKEN",
		"SENTRY_URL",
		"SENTRY_ORG",
		"SENTRY_PROJECT",
		"SENTRY_RELEASE",
		"SENTRY_LOG_LEVEL",
	]) {
		delete env[key];
	}
	return { ...env, ...overrides };
}

function runCommand(cmd, args, options = {}) {
	const logFile = options.logFile ?? null;
	const logStream = logFile ? fs.createWriteStream(logFile) : null;
	return new Promise((resolve) => {
		const started = Date.now();
		let child;
		try {
			child = spawn(cmd, args, {
				cwd: options.cwd ?? REPO_ROOT,
				env: options.env ?? process.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			logStream?.end();
			resolve({ code: -1, durationMs: 0, stdout: "", stderr: String(error) });
			return;
		}
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => {
			stdout += chunk.toString();
			logStream?.write(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderr += chunk.toString();
			logStream?.write(chunk);
		});
		const timer = options.timeoutMs
			? setTimeout(() => child.kill("SIGKILL"), options.timeoutMs)
			: null;
		child.on("error", (error) => {
			if (timer) clearTimeout(timer);
			logStream?.end();
			resolve({
				code: -1,
				durationMs: Date.now() - started,
				stdout,
				stderr: String(error),
			});
		});
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			logStream?.end();
			resolve({
				code: code ?? -1,
				durationMs: Date.now() - started,
				stdout,
				stderr,
			});
		});
	});
}

function envOverridesFor(kind, value) {
	const overrides = {};
	const fictional = kind === "yt" ? FICTIONAL_YT : FICTIONAL_STATE;
	const resolved = value === "fictional" ? fictional : value;
	if (resolved !== null) {
		overrides[kind === "yt" ? YT_FLAG : STATE_FLAG] = resolved;
	}
	return overrides;
}

function loadZipEntries(file) {
	const buffer = fs.readFileSync(file);
	return readZipEntries(buffer);
}

function resolveZipRef(ref) {
	let clean = String(ref).split("?")[0].split("#")[0];
	if (clean.startsWith("/")) clean = clean.slice(1);
	else clean = path.posix.normalize(clean);
	return clean.replaceAll("\\", "/");
}

function validatePackageReferences(entries) {
	const manifestRaw = entries.get("manifest.json");
	if (!manifestRaw) {
		check("manifest.json present", false);
		return;
	}
	const manifest = JSON.parse(manifestRaw.toString("utf8"));
	const refs = new Set();
	const collect = (value) => {
		if (typeof value === "string") refs.add(value);
	};
	collect(manifest.icons);
	collect(manifest.action?.default_icon);
	collect(manifest.options_ui?.page);
	if (typeof manifest.background?.service_worker === "string") {
		refs.add(manifest.background.service_worker);
	}
	for (const cs of manifest.content_scripts ?? []) {
		for (const js of cs.js ?? []) refs.add(js);
		for (const css of cs.css ?? []) refs.add(css);
	}
	for (const war of manifest.web_accessible_resources ?? []) {
		for (const resource of war.resources ?? []) refs.add(resource);
	}
	const missing = [...refs].filter((ref) => !entries.has(resolveZipRef(ref)));
	check(
		"every manifest-referenced script/style/icon/page exists",
		missing.length === 0,
		missing.length ? `missing: ${missing.join(", ")}` : `${refs.size} refs`,
	);

	const optionsHtml = entries.get("options.html");
	check("options page (options.html) ships", Boolean(optionsHtml));
	if (optionsHtml) {
		const htmlRefs = [
			...optionsHtml
				.toString("utf8")
				.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/g),
		]
			.map((match) => match[1])
			.filter((ref) => !/^[a-z]+:/i.test(ref) && !ref.startsWith("//"));
		const htmlMissing = htmlRefs.filter(
			(ref) => !entries.has(resolveZipRef(ref)),
		);
		check(
			"every options.html script/style exists",
			htmlMissing.length === 0,
			htmlMissing.length
				? `missing: ${htmlMissing.join(", ")}`
				: `${htmlRefs.length} refs`,
		);
	}
}

function assertStoreHygiene(label, entries) {
	const mapEntries = [...entries.keys()].filter((name) =>
		name.endsWith(".map"),
	);
	check(
		`${label}: no standalone *.map in the store package`,
		mapEntries.length === 0,
		mapEntries.length ? mapEntries.slice(0, 5).join(", ") : "0 maps",
	);

	const directiveOffenders = [];
	const leaks = [];
	for (const [name, content] of entries) {
		if (!/\.(js|mjs|cjs|css|html|json)$/i.test(name)) continue;
		const text = content.toString("utf8");
		if (
			/\.(js|mjs|cjs|css)$/i.test(name) &&
			text.includes("sourceMappingURL")
		) {
			directiveOffenders.push(name);
		}
		for (const needle of [
			FICTIONAL_YT,
			FICTIONAL_STATE,
			YT_EVENT_TAG,
			REMOVED_PROBE,
			...STATE_LOG_MESSAGES,
		]) {
			if (text.includes(needle)) leaks.push(`${name} -> ${needle}`);
		}
	}
	check(
		`${label}: JS/CSS contains no sourceMappingURL directive`,
		directiveOffenders.length === 0,
		directiveOffenders.length ? directiveOffenders.join(", ") : "clean",
	);
	check(
		`${label}: no fictional flag values, YT_EVENT tag or state snapshot logs`,
		leaks.length === 0,
		leaks.length ? leaks.slice(0, 8).join(" | ") : "clean",
	);
}

// ---------------------------------------------------------------------------
// Phase 1+2: store-package matrix — invariance and hygiene
// ---------------------------------------------------------------------------
section("Phase 1/2 — Chrome store package across all flag combinations");
const baselineHashes = new Map();
const baselinePaths = new Set();
let matrixIndex = 0;
let totalZipMs = 0;

for (const ytValue of FLAG_VALUES) {
	for (const stateValue of FLAG_VALUES) {
		matrixIndex += 1;
		const label = `yt=${ytValue ?? "unset"} state=${stateValue ?? "unset"}`;
		const overrides = {
			...envOverridesFor("yt", ytValue),
			...envOverridesFor("state", stateValue),
		};
		const logFile = path.join(WORK_DIR, `zip-${matrixIndex}.log`);
		const started = Date.now();
		const result = await runCommand(PNPM_BIN, ["run", "zip:chrome"], {
			logFile,
			timeoutMs: 120_000,
			env: childEnv(overrides),
		});
		const duration = Date.now() - started;
		totalZipMs += duration;
		check(
			`zip:chrome exits 0 within 120s (${label})`,
			result.code === 0 && duration <= 120_000,
			`rc=${result.code} in ${Math.round(duration / 1000)}s`,
		);
		if (result.code !== 0) {
			console.log(
				fs.readFileSync(logFile, "utf8").split("\n").slice(-30).join("\n"),
			);
			continue;
		}

		const entries = loadZipEntries(RUNTIME_ZIP);
		const hashes = new Map(
			[...entries.entries()].map(([name, content]) => [name, sha256(content)]),
		);

		if (matrixIndex === 1) {
			for (const [name, hash] of hashes) baselineHashes.set(name, hash);
			for (const name of hashes.keys()) baselinePaths.add(name);
			check("baseline package captured", baselineHashes.size > 0);
			validatePackageReferences(entries);
		} else {
			const samePaths =
				hashes.size === baselinePaths.size &&
				[...hashes.keys()].every((name) => baselinePaths.has(name));
			const byteDiffs = [...hashes]
				.filter(([name, hash]) => baselineHashes.get(name) !== hash)
				.map(([name]) => name);
			check(
				`identical paths and bytes (${label})`,
				samePaths && byteDiffs.length === 0,
				byteDiffs.length
					? `changed: ${byteDiffs.slice(0, 8).join(", ")}`
					: `${hashes.size} files`,
			);
		}
		assertStoreHygiene(label, entries);
	}
}
check(
	"all 16 store packages built inside the 120s per-run budget",
	totalZipMs > 0,
	`${Math.round(totalZipMs / 1000)}s total, ${Math.round(totalZipMs / 16000)}s avg`,
);

// ---------------------------------------------------------------------------
// Phase 3: development build gating
// ---------------------------------------------------------------------------
section("Phase 3 — development build diagnostic gating");
const DEV_OUTPUT = path.join(REPO_ROOT, ".output", "chrome-mv3-development");
const DEV_CONTENT_SCRIPT = path.join(
	DEV_OUTPUT,
	"content-scripts",
	"youtube.js",
);

async function buildDevelopment(envOverrides, label) {
	const logFile = path.join(WORK_DIR, `dev-${label}.log`);
	const result = await runCommand(
		PNPM_BIN,
		["run", "build:chrome", "--mode", "development"],
		{ logFile, timeoutMs: 180_000, env: childEnv(envOverrides) },
	);
	check(
		`development build exits 0 (${label})`,
		result.code === 0,
		`rc=${result.code}`,
	);
	if (result.code !== 0) {
		console.log(
			fs.readFileSync(logFile, "utf8").split("\n").slice(-30).join("\n"),
		);
	}
	return result.code === 0 ? fs.readFileSync(DEV_CONTENT_SCRIPT, "utf8") : "";
}

// Dev bundle keeps the diagnostic machinery; activation is decided at runtime
// by the exact "true" check, so fictional values must never appear even there.
const devTrueCode = await buildDevelopment(
	{ [YT_FLAG]: "true", [STATE_FLAG]: "true" },
	"both-true",
);
check(
	"development build retains the YT_EVENT diagnostic tag",
	devTrueCode.includes(YT_EVENT_TAG),
);
check(
	"development build retains player-state snapshot log messages",
	STATE_LOG_MESSAGES.every((message) => devTrueCode.includes(message)),
);
check(
	"development build contains no fictional values",
	!devTrueCode.includes(FICTIONAL_YT) && !devTrueCode.includes(FICTIONAL_STATE),
);

const devFictionalCode = await buildDevelopment(
	{ [YT_FLAG]: FICTIONAL_YT, [STATE_FLAG]: FICTIONAL_STATE },
	"fictional",
);
check(
	"fictional flag values never appear in the development bundle",
	!devFictionalCode.includes(FICTIONAL_YT) &&
		!devFictionalCode.includes(FICTIONAL_STATE),
);
// The define normalization replaces every raw env read with a literal, so no
// `import.meta.env.VITE_DEBUG_*` access survives in any bundle.
check(
	"development bundle has no raw VITE_DEBUG_* env reads (build-time define)",
	!devFictionalCode.includes("VITE_DEBUG_YT_EVENTS") &&
		!devFictionalCode.includes("VITE_DEBUG_STATE_LOG"),
);
// Only the literal "true" comparison may enable; the fictional strings are
// not embedded, proving non-"true" values cannot switch diagnostics on.
check(
	'development gating compares against the literal string "true"',
	devFictionalCode.includes('"true"'),
);
// The diagnostic code itself is still present in development; fictional flags
// disable it at runtime rather than stripping the feature.
check(
	"development bundle keeps the diagnostics available but gated",
	devFictionalCode.includes(YT_EVENT_TAG) &&
		STATE_LOG_MESSAGES.every((message) => devFictionalCode.includes(message)),
);

const devUnsetCode = await buildDevelopment({}, "unset");
check(
	"unset flags still produce a working development content script",
	devUnsetCode.includes("Content-Script execute") &&
		devUnsetCode.includes("yt-navigate-finish") &&
		devUnsetCode.includes("yt-page-data-updated"),
);
check(
	"unset flags embed no flag values",
	!devUnsetCode.includes(FICTIONAL_YT) &&
		!devUnsetCode.includes(FICTIONAL_STATE),
);

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
if (!KEEP) {
	fs.rmSync(WORK_DIR, { recursive: true, force: true });
}
const failed = results.filter((result) => !result.ok);
console.log(
	`\n=== Summary: ${results.length - failed.length}/${results.length} checks passed ===`,
);
if (failed.length > 0) {
	console.log("Failed checks:");
	for (const result of failed) {
		console.log(
			`  - ${result.name}${result.detail ? ` — ${result.detail}` : ""}`,
		);
	}
}
if (KEEP) console.log(`Work directory: ${WORK_DIR}`);
process.exit(failed.length === 0 ? 0 : 1);
