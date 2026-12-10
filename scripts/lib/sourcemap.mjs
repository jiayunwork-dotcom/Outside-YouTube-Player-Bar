// Dependency-free Source Map v3 decoder used by the terminal packaging
// regression to craft error frames from the *delivered* scripts and resolve
// them against the maps received by the local Sentry stand-in.

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_MAP = new Map([...B64].map((c, i) => [c, i]));

function decodeVlqAt(str, pos) {
	let result = 0;
	let shift = 0;
	let digit;
	do {
		digit = B64_MAP.get(str[pos++]);
		if (digit === undefined) throw new Error("invalid VLQ base64 digit");
		result |= (digit & 0x1f) << shift;
		shift += 5;
	} while (digit & 0x20);
	const sign = result & 1;
	result >>= 1;
	return { value: sign ? -result : result, pos };
}

/**
 * Decode `mappings` into per-generated-line segment arrays.
 * Segment coordinates use 0-based generated columns; source lines are
 * normalised to 1-based and source columns stay 0-based (source-map spec).
 */
export function decodeMappings(mappings) {
	const lines = [];
	let srcIdx = 0;
	let srcLine = 0;
	let srcCol = 0;
	let nameIdx = 0;
	let genLine = 0;
	for (const lineStr of String(mappings ?? "").split(";")) {
		const segments = [];
		let genCol = 0;
		if (lineStr) {
			for (const segStr of lineStr.split(",")) {
				if (!segStr) continue;
				let p = 0;
				let r = decodeVlqAt(segStr, p);
				p = r.pos;
				genCol += r.value;
				const seg = { genLine: genLine + 1, genCol };
				if (p < segStr.length) {
					r = decodeVlqAt(segStr, p);
					p = r.pos;
					srcIdx += r.value;
					r = decodeVlqAt(segStr, p);
					p = r.pos;
					srcLine += r.value;
					r = decodeVlqAt(segStr, p);
					p = r.pos;
					srcCol += r.value;
					seg.srcIdx = srcIdx;
					seg.srcLine = srcLine + 1;
					seg.srcCol = srcCol;
					if (p < segStr.length) {
						r = decodeVlqAt(segStr, p);
						p = r.pos;
						nameIdx += r.value;
						seg.nameIdx = nameIdx;
					}
				}
				segments.push(seg);
			}
		}
		lines.push(segments);
		genLine += 1;
	}
	return lines;
}

/**
 * Symbolicate a generated frame position.
 * @param {object} map parsed source map
 * @param {number} line1 generated line, 1-based
 * @param {number} col0 generated column, 0-based
 */
export function symbolicate(map, line1, col0) {
	const lines = decodeMappings(map.mappings);
	const segments = lines[line1 - 1] ?? [];
	let best = null;
	for (const seg of segments) {
		if (seg.genCol <= col0) best = seg;
		else break;
	}
	if (!best || best.srcIdx == null) return null;
	return {
		source: map.sources[best.srcIdx],
		sourceLine: best.srcLine, // 1-based
		sourceCol0: best.srcCol, // 0-based
		sourceCol1: best.srcCol + 1, // 1-based
		name: best.nameIdx != null ? map.names[best.nameIdx] : undefined,
		genLine: best.genLine,
		genCol: best.genCol,
	};
}

function normalizeSource(source) {
	return String(source).replaceAll("\\", "/");
}

/**
 * Find a generated position whose mapping lands on a repo source file suffix
 * and (optionally) a specific 1-based source line. The returned frame uses the
 * generated coordinates that a real error stack would report.
 */
export function findFrameForSource(map, sourceSuffix, sourceLine1 = null) {
	const suffix = normalizeSource(sourceSuffix);
	const sourceIndex = map.sources.findIndex((s) =>
		normalizeSource(s).endsWith(suffix),
	);
	if (sourceIndex < 0)
		throw new Error(`source not present in map: ${sourceSuffix}`);

	const lines = decodeMappings(map.mappings);
	let candidate = null;
	if (sourceLine1 != null) {
		for (const segments of lines) {
			for (const seg of segments) {
				if (seg.srcIdx === sourceIndex && seg.srcLine === sourceLine1) {
					candidate = seg;
					break;
				}
			}
			if (candidate) break;
		}
	}
	if (!candidate) {
		for (const segments of lines) {
			for (const seg of segments) {
				if (seg.srcIdx === sourceIndex) {
					candidate = seg;
					break;
				}
			}
			if (candidate) break;
		}
	}
	if (!candidate) {
		throw new Error(
			`no mapping for ${sourceSuffix}${sourceLine1 != null ? `:${sourceLine1}` : ""}`,
		);
	}
	const resolved = symbolicate(map, candidate.genLine, candidate.genCol);
	return {
		frame: {
			line: candidate.genLine,
			column0: candidate.genCol,
			column1: candidate.genCol + 1,
		},
		resolved,
	};
}

/** Extract the deterministic Sentry debug id embedded in a delivered bundle. */
export function debugIdOfScript(code) {
	const match = String(code).match(
		/sentry-dbid-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/,
	);
	return match ? match[1].toLowerCase() : null;
}

/** Normalize a map source path to its repo-relative `src/...` suffix. */
export function repoSourceSuffix(source) {
	const normalized = normalizeSource(source);
	const marker = "src/";
	const index = normalized.lastIndexOf(marker);
	return index >= 0
		? normalized.slice(index)
		: normalized.replace(/^(\.\.\/)+/, "");
}
