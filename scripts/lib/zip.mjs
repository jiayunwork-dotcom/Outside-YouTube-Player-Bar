// Minimal ZIP reader used by the terminal packaging regression
// (the Sentry stand-in parses uploaded artifact bundles; the audit rebuild
// extracts the WXT sources zip). Supports stored (0) and DEFLATE (8) entries
// and is intentionally dependency-free.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;

/**
 * @param {Buffer} buffer
 * @returns {Map<string, Buffer>} entry path -> content (files only)
 */
export function readZipEntries(buffer) {
	const entries = new Map();

	// Find End Of Central Directory (search backwards; ZIP comments are rare here).
	let eocd = -1;
	for (
		let i = buffer.length - 22;
		i >= Math.max(0, buffer.length - 65557);
		i--
	) {
		if (buffer.readUInt32LE(i) === EOCD_SIG) {
			eocd = i;
			break;
		}
	}
	if (eocd === -1) throw new Error("not a zip: EOCD record not found");

	const total = buffer.readUInt16LE(eocd + 10);
	let cdOffset = buffer.readUInt32LE(eocd + 16);

	for (let n = 0; n < total; n++) {
		if (buffer.readUInt32LE(cdOffset) !== CD_SIG) {
			// ZIP64 or unexpected layout; bail out loudly.
			throw new Error(`bad central directory signature at ${cdOffset}`);
		}
		const method = buffer.readUInt16LE(cdOffset + 10);
		const compressedSize = buffer.readUInt32LE(cdOffset + 20);
		const nameLen = buffer.readUInt16LE(cdOffset + 28);
		const extraLen = buffer.readUInt16LE(cdOffset + 30);
		const commentLen = buffer.readUInt16LE(cdOffset + 32);
		const localOffset = buffer.readUInt32LE(cdOffset + 42);
		const name = buffer.toString(
			"utf8",
			cdOffset + 46,
			cdOffset + 46 + nameLen,
		);

		const localNameLen = buffer.readUInt16LE(localOffset + 26);
		const localExtraLen = buffer.readUInt16LE(localOffset + 28);
		const dataOffset = localOffset + 30 + localNameLen + localExtraLen;
		const raw = buffer.subarray(dataOffset, dataOffset + compressedSize);

		let content;
		if (method === 0) {
			content = Buffer.from(raw);
		} else if (method === 8) {
			content = zlib.inflateRawSync(raw);
		} else {
			throw new Error(
				`unsupported zip compression method ${method} for ${name}`,
			);
		}
		if (!name.endsWith("/")) entries.set(name, content);

		cdOffset += 46 + nameLen + extraLen + commentLen;
	}
	return entries;
}

/**
 * Extract a zip buffer into a directory, creating parent dirs.
 * @param {Buffer} buffer
 * @param {string} targetDir
 */
export function extractZipToDir(buffer, targetDir) {
	const entries = readZipEntries(buffer);
	const resolvedTarget = path.resolve(targetDir);
	fs.mkdirSync(resolvedTarget, { recursive: true });
	for (const [name, content] of entries) {
		const dest = path.join(resolvedTarget, name);
		if (
			dest !== resolvedTarget &&
			!dest.startsWith(resolvedTarget + path.sep)
		) {
			throw new Error(`zip entry escapes target dir: ${name}`);
		}
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, content);
	}
	return entries.size;
}

export function isZipBuffer(buffer) {
	return (
		Buffer.isBuffer(buffer) &&
		buffer.length > 4 &&
		buffer.subarray(0, 4).equals(Buffer.from("PK\x03\x04"))
	);
}
