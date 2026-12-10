#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
/**
 * Local Sentry-compatible receiver ("Sentry 替身") for the OYPB terminal
 * packaging regression.
 *
 * The production build uploads source maps through `@sentry/vite-plugin`,
 * which shells out to `@sentry/cli` (sentry-cli). This server emulates the
 * small slice of the Sentry HTTP API that sentry-cli 2.x uses for:
 *   - chunk-upload option negotiation
 *   - release creation
 *   - chunk/artifact-bundle uploads
 *
 * Every request and body is recorded; uploaded artifact bundles (ZIPs) are
 * unpacked and their `*.map` files persisted with their `debugId`, which lets
 * the regression pair each browser's received map with the exact delivered
 * `background.js` / `content-scripts/youtube.js` (the bundles carry
 * `sentry-dbid-<debugId>`).
 *
 * Standalone:
 *   node scripts/sentry-standin.mjs --port 18923 --out /tmp/oypb-sentry
 *
 * The regression harness imports `startSentryStandin` and drives it in-process.
 * Zero runtime dependencies (Node built-ins + scripts/lib/zip.mjs).
 */
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isZipBuffer, readZipEntries } from "./lib/zip.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1";

export function parseCliArgs(argv) {
	const args = {};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (token.startsWith("--")) {
			const key = token.slice(2);
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) {
				args[key] = true;
			} else {
				args[key] = next;
				i++;
			}
		}
	}
	return args;
}

function splitMultipart(buf, boundary) {
	const parts = [];
	const b = Buffer.from(boundary);
	let start = buf.indexOf(b);
	while (start !== -1) {
		start += b.length;
		if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // closing boundary
		if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
		const next = buf.indexOf(b, start);
		if (next === -1) break;
		const part = buf.subarray(start, next - 2); // drop CRLF before boundary
		const headerEnd = part.indexOf("\r\n\r\n");
		if (headerEnd !== -1) {
			const header = part.subarray(0, headerEnd).toString("utf8");
			const data = part.subarray(headerEnd + 4);
			const nameMatch = header.match(/name="([^"]*)"/);
			const fileMatch = header.match(/filename="([^"]*)"/);
			parts.push({
				name: nameMatch?.[1] ?? null,
				filename: fileMatch?.[1] ?? null,
				contentType: (
					header.match(/Content-Type:\s*([^\r\n]+)/i)?.[1] ?? ""
				).trim(),
				data,
			});
		}
		start = next;
	}
	return parts;
}

function safeName(name) {
	return name.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * @param {object} options
 * @param {number} [options.port=18923] pass 0 for an OS-assigned port
 * @param {string} options.out artifact/request recording directory
 * @param {string} [options.org]
 * @param {string} [options.project]
 * @param {(msg:string)=>void} [options.log]
 */
export async function startSentryStandin(options = {}) {
	const port = Number(options.port ?? process.env.SENTRY_STANDIN_PORT ?? 18923);
	const out = path.resolve(
		options.out ??
			process.env.SENTRY_STANDIN_OUT ??
			path.join(os.tmpdir(), "oypb-sentry-standin"),
	);
	const org = options.org ?? process.env.SENTRY_STANDIN_ORG ?? "4d5e926a0e43";
	const project =
		options.project ?? process.env.SENTRY_STANDIN_PROJECT ?? "oypb";
	const log = options.log ?? ((msg) => console.log(`[sentry-standin] ${msg}`));

	fs.mkdirSync(path.join(out, "bodies"), { recursive: true });
	fs.mkdirSync(path.join(out, "bundles"), { recursive: true });
	fs.mkdirSync(path.join(out, "maps"), { recursive: true });
	const requestLog = fs.createWriteStream(path.join(out, "requests.jsonl"), {
		flags: "a",
	});

	const state = {
		startedAt: new Date().toISOString(),
		out,
		org,
		project,
		requestCount: 0,
		apiRequestCount: 0,
		requests: [],
		maps: [],
		bundles: [],
		chunkPosts: 0,
		releasePosts: 0,
	};

	let seq = 0;

	function persistState() {
		try {
			fs.writeFileSync(
				path.join(out, "state.json"),
				JSON.stringify(state, null, 2),
			);
		} catch {
			/* best effort */
		}
	}

	function recordMap(entryName, content, meta) {
		let mapJson = null;
		try {
			mapJson = JSON.parse(content.toString("utf8"));
		} catch {
			mapJson = null;
		}
		const debugId = mapJson?.debugId ?? mapJson?.debug_id ?? null;
		const sha256 = crypto.createHash("sha256").update(content).digest("hex");
		const relSaved = path.join(
			"maps",
			`${state.maps.length + 1}-${safeName(entryName)}`,
		);
		fs.writeFileSync(path.join(out, relSaved), content);
		const record = {
			entry: entryName,
			savedPath: relSaved,
			sha256,
			bytes: content.length,
			debugId,
			sourceCount: Array.isArray(mapJson?.sources)
				? mapJson.sources.length
				: null,
			mappingLength:
				typeof mapJson?.mappings === "string" ? mapJson.mappings.length : null,
			...meta,
		};
		state.maps.push(record);
		log(
			`received map ${entryName} (${content.length}B${debugId ? ` debugId=${debugId}` : ""})`,
		);
		persistState();
		return record;
	}

	function ingestZip(buffer, sourceMeta) {
		let entries;
		try {
			entries = readZipEntries(buffer);
		} catch (error) {
			log(`zip parse failed (${sourceMeta}): ${error.message}`);
			return 0;
		}
		const bundleSeq = state.bundles.length + 1;
		const bundleDir = path.join(out, "bundles", String(bundleSeq));
		fs.mkdirSync(bundleDir, { recursive: true });
		let mapCount = 0;
		for (const [name, content] of entries) {
			const dest = path.join(bundleDir, name);
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.writeFileSync(dest, content);
			if (name.endsWith(".map")) {
				recordMap(name, content, { via: "bundle", bundle: bundleSeq });
				mapCount++;
			}
		}
		state.bundles.push({
			seq: bundleSeq,
			entries: entries.size,
			maps: mapCount,
			...sourceMeta,
		});
		persistState();
		log(
			`received bundle #${bundleSeq}: ${entries.size} entries, ${mapCount} map(s)`,
		);
		return mapCount;
	}

	function ingestPayload(buffer, contentType, sourceLabel) {
		const summary = { fileParts: [] };
		if (buffer.length === 0) return summary;
		if (isZipBuffer(buffer)) {
			ingestZip(buffer, { source: sourceLabel, contentType });
			return summary;
		}
		const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
		if (boundaryMatch) {
			const boundary = (boundaryMatch[1] || boundaryMatch[2]).trim();
			const parts = splitMultipart(buffer, boundary);
			let formName = null;
			let formHeader = null;
			for (const part of parts) {
				if (part.data.length === 0) continue;
				if (part.filename) {
					const sha1 = crypto
						.createHash("sha1")
						.update(part.data)
						.digest("hex");
					summary.fileParts.push({
						filename: part.filename,
						field: part.name,
						nameField: formName,
						headerField: formHeader,
						sha1,
						bytes: part.data.length,
					});
					if (isZipBuffer(part.data)) {
						ingestZip(part.data, {
							source: `${sourceLabel}:part:${part.name}`,
							filename: part.filename,
						});
					} else if (part.filename.endsWith(".map")) {
						recordMap(part.filename, part.data, {
							via: "multipart",
							field: part.name,
						});
					} else {
						const saved = path.join(
							out,
							"parts",
							`${state.requestCount}-${safeName(part.filename)}`,
						);
						fs.mkdirSync(path.dirname(saved), { recursive: true });
						fs.writeFileSync(saved, part.data);
					}
				} else if (part.name === "name") {
					formName = part.data.toString("utf8");
				} else if (part.name === "header") {
					formHeader = part.data.toString("utf8");
				} else if (isZipBuffer(part.data)) {
					ingestZip(part.data, { source: `${sourceLabel}:part:${part.name}` });
				}
			}
			return summary;
		}
		const trimmed = buffer.subarray(0, 200).toString("utf8");
		if (trimmed.startsWith("{") && trimmed.includes('"mappings"')) {
			recordMap(`${sourceLabel}-raw.map`, buffer, { via: "raw-json" });
		}
		return summary;
	}

	const server = http.createServer((req, res) => {
		const id = ++seq;
		const chunks = [];
		let bodyLength = 0;
		req.on("data", (chunk) => {
			bodyLength += chunk.length;
			if (bodyLength <= 256 * 1024 * 1024) chunks.push(chunk);
		});
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			const url = new URL(
				req.url ?? "/",
				`http://${req.headers.host ?? `${HOST}:${port}`}`,
			);
			const pathname = url.pathname;
			const isApi = pathname.startsWith("/api/");
			let ingestSummary = { fileParts: [] };

			const meta = {
				id,
				at: new Date().toISOString(),
				method: req.method,
				path: pathname,
				query: Object.fromEntries(url.searchParams),
				contentType: req.headers["content-type"] ?? null,
				contentLength: bodyLength,
				userAgent: req.headers["user-agent"] ?? null,
				authorization: req.headers.authorization ? "Bearer ***" : null,
			};
			state.requestCount++;
			if (isApi) state.apiRequestCount++;
			state.requests.push(meta);
			requestLog.write(`${JSON.stringify(meta)}\n`);

			if (body.length > 0) {
				const bodyFile = path.join(
					out,
					"bodies",
					`${id}-${req.method.toUpperCase()}-${safeName(pathname) || "root"}.bin`,
				);
				fs.writeFileSync(bodyFile, body);
				meta.bodyFile = path.relative(out, bodyFile);
				ingestSummary = ingestPayload(
					body,
					req.headers["content-type"] ?? "",
					`req-${id}`,
				);
			} else {
				ingestSummary = { fileParts: [] };
			}

			const status = 200;
			let payload;
			const host = req.headers.host ?? `${HOST}:${port}`;

			if (pathname === "/__standin/state") {
				payload = state;
			} else if (pathname === "/__standin/health") {
				payload = {
					ok: true,
					maps: state.maps.length,
					requests: state.requestCount,
				};
			} else if (req.method === "GET" && pathname.endsWith("/chunk-upload/")) {
				// ChunkUploadOptions expected by sentry-cli 2.58 (serde camelCase).
				payload = {
					url: `http://${host}${pathname}`,
					chunkSize: 104_857_600,
					chunksPerRequest: 1,
					maxRequestSize: 104_857_600,
					maxFileSize: 104_857_600,
					maxWait: 30,
					hashAlgorithm: "sha1",
					concurrency: 1,
					compression: [],
					accept: ["application/json"],
					version: 1,
				};
			} else if (req.method === "POST" && /\/releases\/?$/.test(pathname)) {
				state.releasePosts++;
				let requestBody = {};
				try {
					requestBody = JSON.parse(body.toString("utf8") || "{}");
				} catch {
					/* non-JSON release post */
				}
				payload = {
					id: String(id),
					version: requestBody.version ?? `mock-release-${id}`,
					// sentry-cli deserializes the Release response and expects
					// ProjectSlugAndName objects rather than plain slug strings.
					projects: (requestBody.projects ?? [project]).map((p) =>
						typeof p === "string" ? { slug: p, name: p } : p,
					),
					dateCreated: new Date().toISOString(),
					dateStarted: requestBody.dateStarted ?? new Date().toISOString(),
					status: "open",
				};
			} else if (req.method === "POST" && pathname.endsWith("/chunk-upload/")) {
				state.chunkPosts++;
				payload = { ok: true, id: `chunk-${id}` };
			} else if (pathname.includes("/artifact-bundles")) {
				payload = {
					id: `bundle-${id}`,
					state: "ok",
					status: "ok",
					missingChunks: [],
					missing: [],
				};
			} else if (
				req.method === "GET" &&
				/\/releases\/[^/]+\/files\/?$/.test(pathname)
			) {
				// Legacy release-files listing: sentry-cli deserializes a sequence.
				payload = [];
			} else if (
				req.method === "POST" &&
				/\/releases\/[^/]+\/files\/?$/.test(pathname)
			) {
				// Multipart release-file upload; bodies are ingested above.
				// sentry-cli deserializes a ReleaseFile requiring `sha1`.
				const uploaded = ingestSummary.fileParts[0];
				const now = new Date().toISOString();
				payload = {
					id: `file-${id}`,
					name: uploaded?.nameField ?? uploaded?.filename ?? `file-${id}`,
					sha1:
						uploaded?.sha1 ??
						crypto.createHash("sha1").update(body).digest("hex"),
					size: uploaded?.bytes ?? body.length,
					dateCreated: now,
					created: now,
					dist: null,
					headers: uploaded?.headerField
						? { Sourcemap: uploaded.headerField }
						: {},
				};
			} else if (
				pathname.endsWith("/files/") ||
				/\/releases\/[^/]+\/files\/?$/.test(pathname)
			) {
				payload = { id: `file-${id}` };
			} else if (pathname === "/api/0/" || pathname === "/api/0") {
				payload = {
					version: "0",
					auth: { scopes: ["project:releases", "project:write"] },
				};
			} else if (isApi && pathname.includes("/releases/")) {
				// Catch-all for release-scoped calls (`finalize`, `commits`, ...):
				// echo a Release-shaped document so sentry-cli response parsing succeeds.
				const releaseMatch = pathname.match(/\/releases\/([^/]+)/);
				const releaseVersion = releaseMatch
					? decodeURIComponent(releaseMatch[1])
					: `mock-${id}`;
				const now = new Date().toISOString();
				if (pathname.endsWith("/commits/") || pathname.endsWith("/commits")) {
					payload = { id: `commits-${id}`, commits: [] };
				} else {
					payload = {
						id: `release-${id}`,
						version: releaseVersion,
						projects: [project].map((p) => ({ slug: p, name: p })),
						dateCreated: now,
						dateStarted: now,
						dateReleased: now,
						status: "open",
					};
				}
			} else {
				payload = { id: `mock-${id}`, state: "ok", status: "ok" };
			}

			const json = JSON.stringify(payload);
			res.writeHead(status, {
				"content-type": "application/json; charset=utf-8",
				"content-length": Buffer.byteLength(json),
			});
			res.end(json);
			log(`${req.method} ${pathname} -> ${status} (${bodyLength}B)`);
			persistState();
		});
		req.on("error", () => {
			try {
				res.writeHead(400);
				res.end();
			} catch {
				/* noop */
			}
		});
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, HOST, () => resolve());
	});
	const address = server.address();
	const actualPort =
		typeof address === "object" && address ? address.port : port;
	const baseUrl = `http://${HOST}:${actualPort}`;
	log(`Sentry stand-in ready at ${baseUrl} (recording to ${out})`);
	persistState();

	return {
		server,
		state,
		out,
		port: actualPort,
		baseUrl,
		org,
		project,
		async close() {
			await new Promise((resolve) => server.close(resolve));
			requestLog.end();
		},
	};
}

// Run standalone: `node scripts/sentry-standin.mjs --port 18923 --out <dir>`
if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const args = parseCliArgs(process.argv.slice(2));
	const standin = await startSentryStandin({
		port: Number(args.port ?? 18923),
		out: args.out ?? undefined,
		org: args.org ?? undefined,
		project: args.project ?? undefined,
	});
	const shutdown = async () => {
		await standin.close();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}
