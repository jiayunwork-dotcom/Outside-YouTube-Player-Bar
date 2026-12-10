/**
 * Store-package source-map hygiene for Outside YouTube Player Bar.
 *
 * The production build enables `build.sourcemap` so `@sentry/vite-plugin` can
 * upload diagnostic maps (and the runtime Sentry client can symbolicate).
 * WXT's `wxt zip` archives the whole browser output directory, which previously
 * shipped the standalone `*.map` files (e.g. `background.js.map`) inside the
 * Chrome, Edge and Firefox store packages, together with the trailing
 * `//# sourceMappingURL=...` directives.
 *
 * This module hooks `zip:extension:start`, which runs after the Vite/Rollup
 * build, after WXT's build summary (which stats every emitted chunk, maps
 * included) and after the Sentry plugin's `writeBundle` upload hooks have
 * settled, but immediately before WXT archives the output directory. It then:
 *   1. strips every `sourceMappingURL` directive (file reference or inline
 *      `data:` map) from emitted JS/CSS, and
 *   2. deletes every standalone `*.map` from the output directory.
 *
 * Hooking `build:done` instead would delete the maps before WXT's build
 * summary runs `fs.lstat` on them and fail the zip command with ENOENT.
 *
 * The sanitization is deterministic and runs regardless of upload settings, so
 * builds produced with an empty Sentry configuration and builds produced with
 * an upload target yield identical delivered file bytes.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { defineWxtModule } from "wxt/modules";

/** Trailing/inline JS source-map directive, including `sourceMappingURL=data:...`. */
export const JS_SOURCE_MAPPING_DIRECTIVE =
	/\/\/[#@][ \t]*sourceMappingURL=(?:data:)?[^\s\r\n]*/g;

/** CSS source-map directive (`/*# sourceMappingURL=... *\/`), including data URIs. */
export const CSS_SOURCE_MAPPING_DIRECTIVE =
	/\/\*[#@][ \t]*sourceMappingURL=(?:data:)?[^*]*?\*\//g;

export type ArtifactKind = "js" | "css";

/**
 * Remove source-map mapping directives from a JS or CSS artifact.
 * Code positions before the directive are untouched: the directive is either
 * the final line of a bundle or a trailing comment, so frame coordinates
 * derived from the corresponding map stay valid for the delivered bytes.
 */
export function stripSourceMappingDirectives(
	content: string,
	kind: ArtifactKind,
): string {
	const pattern =
		kind === "css" ? CSS_SOURCE_MAPPING_DIRECTIVE : JS_SOURCE_MAPPING_DIRECTIVE;
	// Reset lastIndex because the patterns are global and may be reused.
	pattern.lastIndex = 0;
	return content.replace(pattern, "");
}

export interface SanitizeResult {
	removedMaps: string[];
	strippedFiles: string[];
}

interface HygieneLogger {
	info?: (...args: unknown[]) => void;
	success?: (...args: unknown[]) => void;
	warn?: (...args: unknown[]) => void;
	error?: (...args: unknown[]) => void;
}

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const CSS_EXTENSIONS = new Set([".css"]);
const MAP_EXTENSION = ".map";

async function walkFiles(dir: string): Promise<string[]> {
	const out: string[] = [];
	async function walk(current: string): Promise<void> {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await fs.readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const absolute = path.join(current, entry.name);
			if (entry.isDirectory()) {
				await walk(absolute);
			} else if (entry.isFile()) {
				out.push(absolute);
			}
		}
	}
	await walk(dir);
	return out;
}

/**
 * Sanitize a WXT output directory in place: delete `*.map` files and strip
 * sourceMappingURL directives from JS/CSS. Safe to run for every browser.
 */
export async function sanitizeBuildOutput(
	outDir: string,
	logger: HygieneLogger = console,
): Promise<SanitizeResult> {
	const result: SanitizeResult = { removedMaps: [], strippedFiles: [] };
	const files = await walkFiles(outDir);

	for (const file of files) {
		const ext = path.extname(file).toLowerCase();

		if (ext === MAP_EXTENSION) {
			await fs.rm(file, { force: true });
			result.removedMaps.push(
				path.relative(outDir, file).split(path.sep).join("/"),
			);
			continue;
		}

		const kind: ArtifactKind | undefined = JS_EXTENSIONS.has(ext)
			? "js"
			: CSS_EXTENSIONS.has(ext)
				? "css"
				: undefined;
		if (!kind) continue;

		const original = await fs.readFile(file, "utf8");
		if (!original.includes("sourceMappingURL")) continue;

		const sanitized = stripSourceMappingDirectives(original, kind);
		await fs.writeFile(file, sanitized, "utf8");
		result.strippedFiles.push(
			path.relative(outDir, file).split(path.sep).join("/"),
		);
	}

	if (result.removedMaps.length > 0 || result.strippedFiles.length > 0) {
		logger.info?.(
			`[sourcemap-hygiene] removed ${result.removedMaps.length} build map(s) and stripped mapping directives from ${result.strippedFiles.length} JS/CSS file(s) in ${path.basename(outDir)}`,
		);
	}
	return result;
}

export default defineWxtModule({
	name: "oypb-sourcemap-hygiene",
	hooks: {
		async "zip:extension:start"(wxt) {
			await sanitizeBuildOutput(wxt.config.outDir, wxt.logger as HygieneLogger);
		},
	},
});
