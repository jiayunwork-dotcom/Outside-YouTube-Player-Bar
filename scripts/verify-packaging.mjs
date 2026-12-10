#!/usr/bin/env node
/**
 * Terminal regression for Outside YouTube Player Bar store packaging.
 *
 * Runs the complete acceptance flow described for the source-map leak fix:
 *
 *   Phase 1  Empty upload settings: `pnpm run zip` still builds all three
 *            browser packages; the local receiver records zero API requests;
 *            every runtime zip is free of standalone maps and mapping
 *            directives; manifest + options-page references all resolve.
 *   Phase 2  Point uploads at the in-process Sentry stand-in and run one
 *            `pnpm run zip` for Chrome/Edge/Firefox; the receiver gets the
 *            maps (the run must answer within 240s and the plugin must not
 *            report upload errors).
 *   Phase 3  Craft four error frames from the delivered Chrome/Firefox
 *            `background.js` and `content-scripts/youtube.js`, pair each
 *            script with the map received by the stand-in via the Sentry
 *            debug id, and symbolicate to the exact repo file/line/column.
 *            Chrome vs Firefox background.js must stay paired to their own
 *            delivered script/map.
 *   Phase 4  The Firefox `-sources.zip` contains source, lockfile and the
 *            tracked `*.css.d.ts.map` files, and no runtime build artifacts.
 *   Phase 5  Extract the sources zip into an empty directory, install the
 *            locked dependencies with empty upload settings, rebuild
 *            `pnpm run zip:firefox`, and compare every entry path and byte
 *            with the originally submitted Firefox runtime zip.
 *
 * Usage:
 *   node scripts/verify-packaging.mjs [--work-dir <dir>] [--skip-audit]
 *                                     [--pnpm <pnpm-bin>] [--keep]
 *
 * Exit code is non-zero if any check fails. Zero runtime dependencies.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	debugIdOfScript,
	findFrameForSource,
	repoSourceSuffix,
	symbolicate,
} from "./lib/sourcemap.mjs";
import { extractZipToDir, readZipEntries } from "./lib/zip.mjs";
import { startSentryStandin } from "./sentry-standin.mjs";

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
const SKIP_AUDIT = cliArgs["skip-audit"] === true;
const KEEP = cliArgs.keep === true;
const PNPM_BIN = cliArgs.pnpm ?? process.env.PNPM_BIN ?? "pnpm";
const WORK_DIR =
	cliArgs["work-dir"] ??
	path.join(
		os.tmpdir(),
		"oypb-packaging-regression",
		`${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
	);
fs.mkdirSync(WORK_DIR, { recursive: true });

const packageJson = JSON.parse(
	fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
);
const VERSION = packageJson.version;
const OUTPUT_DIR = path.join(REPO_ROOT, ".output");
const RUNTIME_ZIPS = {
	chrome: path.join(
		OUTPUT_DIR,
		`outside-youtube-player-bar-${VERSION}-chrome.zip`,
	),
	edge: path.join(OUTPUT_DIR, `outside-youtube-player-bar-${VERSION}-edge.zip`),
	firefox: path.join(
		OUTPUT_DIR,
		`outside-youtube-player-bar-${VERSION}-firefox.zip`,
	),
};
const SOURCES_ZIP = path.join(
	OUTPUT_DIR,
	`outside-youtube-player-bar-${VERSION}-sources.zip`,
);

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
			const text = chunk.toString();
			stdout += text;
			logStream?.write(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			const text = chunk.toString();
			stderr += text;
			logStream?.write(chunk);
		});
		const timer = options.timeoutMs
			? setTimeout(() => {
					child.kill("SIGKILL");
				}, options.timeoutMs)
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

function childEnv(overrides = {}) {
	const env = { ...process.env };
	for (const key of [
		"SENTRY_AUTH_TOKEN",
		"SENTRY_URL",
		"SENTRY_ORG",
		"SENTRY_PROJECT",
		"SENTRY_RELEASE",
		"SENTRY_LOG_LEVEL",
		"SENTRY_STANDIN_PORT",
		"SENTRY_STANDIN_OUT",
	]) {
		delete env[key];
	}
	return { ...env, ...overrides };
}

function loadZip(file) {
	const buffer = fs.readFileSync(file);
	return { buffer, entries: readZipEntries(buffer) };
}

function resolveZipRef(zipEntryDir, ref) {
	let clean = String(ref).split("?")[0].split("#")[0];
	if (clean.startsWith("/")) clean = clean.slice(1);
	else clean = path.posix.normalize(path.posix.join(zipEntryDir || "", clean));
	return clean.replaceAll("\\", "/");
}

/** Validate manifest JSON + every script/style/icon/page reference in a package. */
function validatePackageReferences(browser, entries) {
	const manifestRaw = entries.get("manifest.json");
	if (!manifestRaw) {
		check(`${browser}: manifest.json present`, false);
		return null;
	}
	let manifest;
	try {
		manifest = JSON.parse(manifestRaw.toString("utf8"));
		check(`${browser}: manifest.json is valid JSON`, true);
	} catch (error) {
		check(`${browser}: manifest.json is valid JSON`, false, error.message);
		return null;
	}

	const refs = new Set();
	const collect = (value) => {
		if (typeof value === "string") refs.add(value);
	};
	collect(manifest.icons);
	collect(manifest.action?.default_icon);
	collect(manifest.action?.default_popup);
	collect(manifest.options_ui?.page);
	for (const sw of [
		manifest.background?.service_worker,
		manifest.background?.service_worker,
	]) {
		if (typeof sw === "string") refs.add(sw);
	}
	if (Array.isArray(manifest.background?.scripts)) {
		for (const script of manifest.background.scripts) {
			collect(typeof script === "string" ? script : script?.file);
		}
	}
	for (const cs of manifest.content_scripts ?? []) {
		for (const js of cs.js ?? []) refs.add(js);
		for (const css of cs.css ?? []) refs.add(css);
	}
	for (const war of manifest.web_accessible_resources ?? []) {
		const resources = Array.isArray(war) ? war : (war.resources ?? []);
		for (const resource of resources) refs.add(resource);
	}

	const missing = [];
	for (const ref of refs) {
		const entryPath = resolveZipRef("", ref);
		if (!entries.has(entryPath)) missing.push(ref);
	}
	check(
		`${browser}: every manifest-referenced script/style/icon/page exists`,
		missing.length === 0,
		missing.length
			? `missing: ${missing.join(", ")}`
			: `${refs.size} references`,
	);

	// Options page: scripts and styles linked from options.html.
	const optionsHtml = entries.get("options.html");
	if (optionsHtml) {
		const html = optionsHtml.toString("utf8");
		const htmlRefs = [...html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/g)]
			.map((match) => match[1])
			.filter((ref) => !/^[a-z]+:/i.test(ref) && !ref.startsWith("//"));
		const htmlMissing = [];
		for (const ref of htmlRefs) {
			const entryPath = resolveZipRef("", ref);
			if (!entries.has(entryPath)) htmlMissing.push(ref);
		}
		check(
			`${browser}: every options.html script/style exists`,
			htmlMissing.length === 0,
			htmlMissing.length
				? `missing: ${htmlMissing.join(", ")}`
				: `${htmlRefs.length} refs`,
		);
	} else {
		check(`${browser}: options.html present`, false);
	}

	check(
		`${browser}: locale messages for __MSG_*__ manifest`,
		entries.has("_locales/en/messages.json"),
	);
	return manifest;
}

function assertNoMapsOrDirectives(browser, entries) {
	const mapEntries = [...entries.keys()].filter((name) =>
		name.endsWith(".map"),
	);
	check(
		`${browser}: no standalone *.map in runtime zip`,
		mapEntries.length === 0,
		mapEntries.length ? mapEntries.slice(0, 5).join(", ") : "0 maps",
	);

	const offenders = [];
	for (const [name, content] of entries) {
		if (/\.(js|mjs|cjs|css)$/i.test(name)) {
			const text = content.toString("utf8");
			if (text.includes("sourceMappingURL")) offenders.push(name);
		}
	}
	check(
		`${browser}: JS/CSS contains no sourceMappingURL or inline map`,
		offenders.length === 0,
		offenders.length ? offenders.join(", ") : "clean",
	);
}

async function waitFor(
	predicate,
	{ timeoutMs = 60_000, intervalMs = 250, label = "condition" } = {},
) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = predicate();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	throw new Error(`timed out waiting for ${label}`);
}

// ---------------------------------------------------------------------------
// Phase 1: empty upload settings -> all packages, no receiver records
// ---------------------------------------------------------------------------
section("Phase 1 — empty upload settings build + package hygiene");
const emptyReceiver = await startSentryStandin({
	port: 0,
	out: path.join(WORK_DIR, "receiver-empty"),
	log: () => {},
});
console.log(`  empty-config receiver on ${emptyReceiver.baseUrl}`);

const phase1Log = path.join(WORK_DIR, "phase1-zip-empty.log");
const phase1Start = Date.now();
const phase1 = await runCommand(PNPM_BIN, ["run", "zip"], {
	logFile: phase1Log,
	timeoutMs: 420_000,
	env: childEnv({ SENTRY_URL: emptyReceiver.baseUrl }),
});
const phase1Duration = Date.now() - phase1Start;
check(
	"Phase 1 `pnpm run zip` exits 0 with empty upload settings",
	phase1.code === 0,
	`rc=${phase1.code} in ${Math.round(phase1Duration / 1000)}s`,
);
if (phase1.code !== 0) {
	console.log(
		fs.readFileSync(phase1Log, "utf8").split("\n").slice(-40).join("\n"),
	);
}
check(
	"Phase 1 receiver recorded zero requests (no upload records)",
	emptyReceiver.state.requestCount === 0,
	`${emptyReceiver.state.requestCount} requests`,
);
await emptyReceiver.close();

const phase1Hashes = {};
for (const browser of ["chrome", "edge", "firefox"]) {
	const zip = RUNTIME_ZIPS[browser];
	check(
		`Phase 1 ${browser} zip exists`,
		fs.existsSync(zip),
		path.basename(zip),
	);
	if (!fs.existsSync(zip)) continue;
	const { entries } = loadZip(zip);
	assertNoMapsOrDirectives(browser, entries);
	validatePackageReferences(browser, entries);
	if (browser === "firefox") {
		phase1Hashes[browser] = new Map(
			[...entries.entries()].map(([name, content]) => [name, sha256(content)]),
		);
	}
}

// ---------------------------------------------------------------------------
// Phase 2: upload to local Sentry stand-in, one `pnpm run zip` for all
// ---------------------------------------------------------------------------
section("Phase 2 — local Sentry stand-in upload during one `pnpm run zip`");
const uploadReceiver = await startSentryStandin({
	port: 0,
	out: path.join(WORK_DIR, "receiver-upload"),
	log: () => {},
});
console.log(`  upload receiver on ${uploadReceiver.baseUrl}`);

const phase2Log = path.join(WORK_DIR, "phase2-zip-standin.log");
const phase2Start = Date.now();
const phase2 = await runCommand(PNPM_BIN, ["run", "zip"], {
	logFile: phase2Log,
	timeoutMs: 420_000,
	env: childEnv({
		SENTRY_URL: uploadReceiver.baseUrl,
		SENTRY_AUTH_TOKEN: "local-regression-token",
		SENTRY_ORG: uploadReceiver.org,
		SENTRY_PROJECT: uploadReceiver.project,
	}),
});
const phase2Duration = Date.now() - phase2Start;
const phase2LogText = fs.existsSync(phase2Log)
	? fs.readFileSync(phase2Log, "utf8")
	: "";
check(
	"Phase 2 `pnpm run zip` exits 0 against local stand-in",
	phase2.code === 0,
	`rc=${phase2.code} in ${Math.round(phase2Duration / 1000)}s`,
);
check(
	"Phase 2 build+upload answers within 240s",
	phase2Duration <= 240_000,
	`${Math.round(phase2Duration / 1000)}s`,
);
check(
	"Phase 2 Sentry plugin reports no upload/CLI errors",
	!/\[sentry-vite-plugin\] Error|failed with exit code|Couldn't finish all operations/.test(
		phase2LogText,
	),
	"see phase2-zip-standin.log",
);
if (phase2.code !== 0) {
	console.log(phase2LogText.split("\n").slice(-50).join("\n"));
}

for (const browser of ["chrome", "edge", "firefox"]) {
	const zip = RUNTIME_ZIPS[browser];
	check(`Phase 2 ${browser} zip exists`, fs.existsSync(zip));
	if (!fs.existsSync(zip)) continue;
	const { entries } = loadZip(zip);
	assertNoMapsOrDirectives(`phase2-${browser}`, entries);
	validatePackageReferences(`phase2-${browser}`, entries);
}
check(
	"Phase 2 Firefox sources zip exists",
	fs.existsSync(SOURCES_ZIP),
	path.basename(SOURCES_ZIP),
);

// Wait for the diagnostic materials (maps) to land at the receiver.
const phase2Zips = {};
for (const browser of ["chrome", "firefox"]) {
	phase2Zips[browser] = loadZip(RUNTIME_ZIPS[browser]);
}
const scriptDbids = {};
for (const browser of ["chrome", "firefox"]) {
	for (const entry of ["background.js", "content-scripts/youtube.js"]) {
		const code = phase2Zips[browser].entries.get(entry)?.toString("utf8") ?? "";
		scriptDbids[`${browser}:${entry}`] = debugIdOfScript(code);
	}
}
console.log(
	"  delivered script debug ids:",
	JSON.stringify(scriptDbids, null, 2),
);

const requiredDbids = new Set(Object.values(scriptDbids).filter(Boolean));
const requiredDbidList = [...requiredDbids];
await waitFor(
	() =>
		requiredDbidList.every((dbid) =>
			uploadReceiver.state.maps.some((m) => m.debugId === dbid),
		),
	{ timeoutMs: 90_000, label: "all paired maps received" },
);
check(
	"Receiver received a debug-id-paired map for every target script",
	requiredDbidList.length >= 3 &&
		requiredDbidList.every((dbid) =>
			uploadReceiver.state.maps.some((m) => m.debugId === dbid),
		),
	`${uploadReceiver.state.maps.length} map receipts, ${requiredDbidList.length} distinct debug ids`,
);

// Empty-vs-upload config must not change delivered Firefox bytes.
const phase2FirefoxHashes = new Map(
	[...phase2Zips.firefox.entries.entries()].map(([name, content]) => [
		name,
		sha256(content),
	]),
);
if (phase1Hashes.firefox) {
	const samePaths =
		phase1Hashes.firefox.size === phase2FirefoxHashes.size &&
		[...phase1Hashes.firefox.keys()].every((name) =>
			phase2FirefoxHashes.has(name),
		);
	const byteDiffs = [...phase1Hashes.firefox]
		.filter(([name, hash]) => phase2FirefoxHashes.get(name) !== hash)
		.map(([name]) => name);
	check(
		"Firefox delivered files identical between empty-upload and stand-in runs",
		samePaths && byteDiffs.length === 0,
		byteDiffs.length
			? `changed: ${byteDiffs.join(", ")}`
			: `${phase2FirefoxHashes.size} files`,
	);
}

// ---------------------------------------------------------------------------
// Phase 3: four error frames -> exact repo file/line/column via received maps
// ---------------------------------------------------------------------------
section("Phase 3 — four frames symbolicate to exact repo locations");
const FRAME_CASES = [
	{
		id: "chrome-background",
		browser: "chrome",
		scriptEntry: "background.js",
		sourceSuffix: "src/entrypoints/background/index.ts",
		sourceLine: 12,
		symbol: "setupGlobalCaptureError",
	},
	{
		id: "firefox-background",
		browser: "firefox",
		scriptEntry: "background.js",
		sourceSuffix: "src/entrypoints/background/index.ts",
		sourceLine: 12,
		symbol: "setupGlobalCaptureError",
	},
	{
		id: "chrome-youtube",
		browser: "chrome",
		scriptEntry: "content-scripts/youtube.js",
		sourceSuffix: "src/entrypoints/youtube.content/index.tsx",
		sourceLine: 19,
		symbol: "setupGlobalCaptureError",
	},
	{
		id: "firefox-youtube",
		browser: "firefox",
		scriptEntry: "content-scripts/youtube.js",
		sourceSuffix: "src/entrypoints/youtube.content/index.tsx",
		sourceLine: 19,
		symbol: "setupGlobalCaptureError",
	},
];

const frameReport = [];
const mapByDebugId = new Map();
for (const receipt of uploadReceiver.state.maps) {
	if (receipt.debugId && !mapByDebugId.has(receipt.debugId)) {
		const mapPath = path.join(uploadReceiver.out, receipt.savedPath);
		try {
			mapByDebugId.set(
				receipt.debugId,
				JSON.parse(fs.readFileSync(mapPath, "utf8")),
			);
		} catch {
			/* ignore unreadable receipt */
		}
	}
}

for (const testCase of FRAME_CASES) {
	const zip = phase2Zips[testCase.browser];
	const scriptCode =
		zip.entries.get(testCase.scriptEntry)?.toString("utf8") ?? "";
	const dbid = debugIdOfScript(scriptCode);
	const map = dbid ? mapByDebugId.get(dbid) : null;
	check(
		`${testCase.id}: delivered script pairs with received map via debug id`,
		Boolean(map),
		dbid ? `dbid=${dbid}` : "no debug id in script",
	);
	if (!map) continue;

	const { frame, resolved } = findFrameForSource(
		map,
		testCase.sourceSuffix,
		testCase.sourceLine,
	);
	const repoSourcePath = path.join(REPO_ROOT, testCase.sourceSuffix);
	const sourceLines = fs.readFileSync(repoSourcePath, "utf8").split("\n");
	const repoLine = sourceLines[testCase.sourceLine - 1] ?? "";
	const expectedCol1 = repoLine.indexOf(testCase.symbol) + 1;

	const resolvedSuffix = repoSourceSuffix(resolved.source);
	const exactFile = resolvedSuffix === testCase.sourceSuffix;
	const exactLine = resolved.sourceLine === testCase.sourceLine;
	const exactCol = resolved.sourceCol1 === expectedCol1;

	const reportEntry = {
		case: testCase.id,
		browser: testCase.browser,
		script: testCase.scriptEntry,
		scriptSha256: sha256(Buffer.from(scriptCode)),
		debugId: dbid,
		frame: {
			filename: testCase.scriptEntry,
			function: resolved.name ?? null,
			lineno: frame.line,
			colno: frame.column1,
		},
		resolved: {
			source: resolved.source,
			repoSuffix: resolvedSuffix,
			line: resolved.sourceLine,
			column1: resolved.sourceCol1,
			symbol: resolved.name ?? null,
		},
		expected: {
			file: testCase.sourceSuffix,
			line: testCase.sourceLine,
			column1: expectedCol1,
		},
	};
	frameReport.push(reportEntry);
	console.log(
		`    frame ${testCase.scriptEntry}:${frame.line}:${frame.column1} -> ` +
			`${resolvedSuffix}:${resolved.sourceLine}:${resolved.sourceCol1} (want ${testCase.sourceSuffix}:${testCase.sourceLine}:${expectedCol1})`,
	);
	check(
		`${testCase.id}: resolves to exact repo file`,
		exactFile,
		resolvedSuffix,
	);
	check(
		`${testCase.id}: resolves to exact repo line`,
		exactLine,
		`got ${resolved.sourceLine}`,
	);
	check(
		`${testCase.id}: resolves to exact repo column`,
		exactCol,
		`got col ${resolved.sourceCol1}, symbol starts at ${expectedCol1}`,
	);
}

// Per-browser background pairing isolation: same file name, different bytes,
// and each frame must only resolve correctly through its own browser map.
const chromeBg = FRAME_CASES[0];
const chromeBgCode = phase2Zips.chrome.entries
	.get("background.js")
	.toString("utf8");
const firefoxBgCode = phase2Zips.firefox.entries
	.get("background.js")
	.toString("utf8");
check(
	"Chrome and Firefox background.js are same-named but byte-different",
	sha256(Buffer.from(chromeBgCode)) !== sha256(Buffer.from(firefoxBgCode)),
	`${sha256(Buffer.from(chromeBgCode)).slice(0, 12)} vs ${sha256(Buffer.from(firefoxBgCode)).slice(0, 12)}`,
);
const chromeBgDbid = debugIdOfScript(chromeBgCode);
const firefoxBgDbid = debugIdOfScript(firefoxBgCode);
check(
	"Chrome/Firefox background debug ids differ",
	Boolean(chromeBgDbid) && chromeBgDbid !== firefoxBgDbid,
	`${chromeBgDbid} vs ${firefoxBgDbid}`,
);

if (mapByDebugId.has(chromeBgDbid) && mapByDebugId.has(firefoxBgDbid)) {
	const chromeFrameCoords = findFrameForSource(
		mapByDebugId.get(chromeBgDbid),
		chromeBg.sourceSuffix,
		chromeBg.sourceLine,
	).frame;
	const cross = symbolicate(
		mapByDebugId.get(firefoxBgDbid),
		chromeFrameCoords.line,
		chromeFrameCoords.column0,
	);
	const crossWrong =
		!cross ||
		repoSourceSuffix(cross.source) !== chromeBg.sourceSuffix ||
		cross.sourceLine !== chromeBg.sourceLine;
	check(
		"Chrome background frame does not symbolicate through the Firefox map",
		crossWrong,
		cross
			? `${repoSourceSuffix(cross.source)}:${cross.sourceLine}`
			: "unmapped",
	);
}

fs.writeFileSync(
	path.join(WORK_DIR, "frames-report.json"),
	JSON.stringify(frameReport, null, 2),
);

// ---------------------------------------------------------------------------
// Phase 4: Firefox sources zip contents
// ---------------------------------------------------------------------------
section("Phase 4 — Firefox -sources.zip audit contents");
const sources = loadZip(SOURCES_ZIP);
const sourceNames = [...sources.entries.keys()];
check(
	"sources zip contains pnpm-lock.yaml",
	sources.entries.has("pnpm-lock.yaml"),
);
check("sources zip contains package.json", sources.entries.has("package.json"));
check(
	"sources zip contains vite.config.ts",
	sources.entries.has("vite.config.ts"),
);
check(
	"sources zip contains the source-map hygiene module",
	sources.entries.has("src/wxtModules/sourcemapHygiene.ts"),
);
check(
	"sources zip contains the terminal regression harness",
	sources.entries.has("scripts/verify-packaging.mjs") &&
		sources.entries.has("scripts/sentry-standin.mjs"),
);

const trackedDtsMaps = [];
function walkForDtsMaps(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const absolute = path.join(dir, entry.name);
		if (entry.isDirectory()) walkForDtsMaps(absolute);
		else if (entry.name.endsWith(".css.d.ts.map")) {
			trackedDtsMaps.push(
				path.relative(REPO_ROOT, absolute).split(path.sep).join("/"),
			);
		}
	}
}
walkForDtsMaps(path.join(REPO_ROOT, "src"));
const missingDtsMaps = trackedDtsMaps.filter(
	(name) => !sources.entries.has(name),
);
check(
	`sources zip contains all ${trackedDtsMaps.length} repo-tracked *.css.d.ts.map`,
	missingDtsMaps.length === 0,
	missingDtsMaps.length
		? `missing: ${missingDtsMaps.join(", ")}`
		: `${trackedDtsMaps.length} included`,
);

const buildArtifactLeaks = sourceNames.filter(
	(name) =>
		name.startsWith(".output/") ||
		name.startsWith("node_modules/") ||
		/(^|\/)(chrome|edge|firefox)-mv[23]-production\//.test(name) ||
		/outside-youtube-player-bar-.*-(chrome|edge|firefox|sources)\.zip$/.test(
			name,
		),
);
check(
	"sources zip excludes the three runtime packages and build output",
	buildArtifactLeaks.length === 0,
	buildArtifactLeaks.length
		? buildArtifactLeaks.slice(0, 10).join(", ")
		: "no build artifacts",
);
const unexpectedMaps = sourceNames.filter(
	(name) => name.endsWith(".map") && !name.endsWith(".css.d.ts.map"),
);
check(
	"sources zip has no build *.map (only tracked css.d.ts.map)",
	unexpectedMaps.length === 0,
	unexpectedMaps.length
		? unexpectedMaps.slice(0, 10).join(", ")
		: "only d.ts.maps",
);

// ---------------------------------------------------------------------------
// Phase 5: extract audit sources -> locked install -> zip:firefox -> compare
// ---------------------------------------------------------------------------
let auditComparison = null;
if (SKIP_AUDIT) {
	console.log("\n=== Phase 5 skipped (--skip-audit) ===");
} else {
	section("Phase 5 — clean audit extraction, locked install, Firefox rebuild");
	const auditDir = path.join(WORK_DIR, "audit");
	fs.mkdirSync(auditDir, { recursive: true });
	const extractedCount = extractZipToDir(sources.buffer, auditDir);
	check(
		`sources zip extracted into empty audit dir (${extractedCount} files)`,
		extractedCount > 100,
	);
	check("audit dir has no .git", !fs.existsSync(path.join(auditDir, ".git")));
	check(
		"audit dir has no node_modules before install",
		!fs.existsSync(path.join(auditDir, "node_modules")),
	);

	const auditInstallLog = path.join(WORK_DIR, "audit-install.log");
	const installStart = Date.now();
	const install = await runCommand(PNPM_BIN, ["install", "--frozen-lockfile"], {
		cwd: auditDir,
		logFile: auditInstallLog,
		timeoutMs: 600_000,
		env: childEnv({ CI: "true" }),
	});
	check(
		"Audit `pnpm install --frozen-lockfile` succeeds with locked dependencies",
		install.code === 0,
		`rc=${install.code} in ${Math.round((Date.now() - installStart) / 1000)}s`,
	);
	if (install.code !== 0) {
		console.log(
			fs
				.readFileSync(auditInstallLog, "utf8")
				.split("\n")
				.slice(-40)
				.join("\n"),
		);
	}

	const auditZipLog = path.join(WORK_DIR, "audit-zip-firefox.log");
	const auditBuildStart = Date.now();
	const auditBuild = await runCommand(PNPM_BIN, ["run", "zip:firefox"], {
		cwd: auditDir,
		logFile: auditZipLog,
		timeoutMs: 600_000,
		env: childEnv(),
	});
	check(
		"Audit `pnpm run zip:firefox` succeeds with empty upload settings",
		auditBuild.code === 0,
		`rc=${auditBuild.code} in ${Math.round((Date.now() - auditBuildStart) / 1000)}s`,
	);
	if (auditBuild.code !== 0) {
		console.log(
			fs.readFileSync(auditZipLog, "utf8").split("\n").slice(-50).join("\n"),
		);
	}

	const auditFirefoxZip = path.join(
		auditDir,
		".output",
		`outside-youtube-player-bar-${VERSION}-firefox.zip`,
	);
	check(
		"Audit rebuilt Firefox runtime zip exists",
		fs.existsSync(auditFirefoxZip),
	);
	if (fs.existsSync(auditFirefoxZip) && auditBuild.code === 0) {
		const auditZip = loadZip(auditFirefoxZip);
		assertNoMapsOrDirectives("audit-firefox", auditZip.entries);
		validatePackageReferences("audit-firefox", auditZip.entries);

		const auditHashes = new Map(
			[...auditZip.entries.entries()].map(([name, content]) => [
				name,
				sha256(content),
			]),
		);
		const original = phase2FirefoxHashes;
		const onlyInOriginal = [...original.keys()].filter(
			(name) => !auditHashes.has(name),
		);
		const onlyInRebuild = [...auditHashes.keys()].filter(
			(name) => !original.has(name),
		);
		const byteMismatches = [...original]
			.filter(([name, hash]) => auditHashes.get(name) !== hash)
			.map(([name]) => name);
		auditComparison = {
			originalFiles: original.size,
			rebuiltFiles: auditHashes.size,
			onlyInOriginal,
			onlyInRebuild,
			byteMismatches,
		};
		check(
			"Rebuilt Firefox zip has identical entry paths to the submitted zip",
			onlyInOriginal.length === 0 && onlyInRebuild.length === 0,
			[...onlyInOriginal, ...onlyInRebuild].slice(0, 10).join(", ") ||
				`${original.size} paths`,
		);
		check(
			"Rebuilt Firefox zip file bytes match the submitted zip exactly",
			byteMismatches.length === 0,
			byteMismatches.length
				? `mismatch: ${byteMismatches.slice(0, 10).join(", ")}`
				: `${original.size} files sha256-identical`,
		);
	}
}

await uploadReceiver.close();

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const failed = results.filter((result) => !result.ok);
const report = {
	generatedAt: new Date().toISOString(),
	repoRoot: REPO_ROOT,
	workDir: WORK_DIR,
	version: VERSION,
	totalChecks: results.length,
	failedChecks: failed.length,
	results,
	frames: frameReport,
	auditComparison,
};
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
fs.writeFileSync(
	path.join(OUTPUT_DIR, "packaging-regression-report.json"),
	JSON.stringify(report, null, 2),
);
fs.writeFileSync(
	path.join(WORK_DIR, "report.json"),
	JSON.stringify(report, null, 2),
);

console.log(
	`\n=== Summary: ${results.length - failed.length}/${results.length} checks passed ===`,
);
if (failed.length > 0) {
	console.log("Failed checks:");
	for (const result of failed)
		console.log(
			`  - ${result.name}${result.detail ? ` — ${result.detail}` : ""}`,
		);
}
console.log(`Work directory: ${WORK_DIR}`);
console.log(
	`Report: ${path.join(OUTPUT_DIR, "packaging-regression-report.json")}`,
);
if (!KEEP) {
	// Keep the work dir by default? It contains audit node_modules (~large).
	// Leave cleanup to the caller via --keep semantics inverted: default keeps
	// evidence but the audit node_modules is large; remove audit node_modules
	// only, keep logs/reports/receivers.
	try {
		const auditNodeModules = path.join(WORK_DIR, "audit", "node_modules");
		if (fs.existsSync(auditNodeModules))
			fs.rmSync(auditNodeModules, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
}
process.exit(failed.length === 0 ? 0 : 1);
