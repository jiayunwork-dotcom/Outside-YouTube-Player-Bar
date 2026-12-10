import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	sanitizeBuildOutput,
	stripSourceMappingDirectives,
} from "../../wxtModules/sourcemapHygiene.js";

describe("sourcemapHygiene", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(
			tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
		);
		tempDirs.length = 0;
	});

	describe("stripSourceMappingDirectives", () => {
		test("removes a trailing JS sourceMappingURL without touching code columns", () => {
			const code =
				"const x=1;function f(){return x};\n//# sourceMappingURL=background.js.map";
			const sanitized = stripSourceMappingDirectives(code, "js");
			expect(sanitized).not.toContain("sourceMappingURL");
			expect(sanitized.startsWith("const x=1;function f(){return x};")).toBe(
				true,
			);
			// The code line and its columns are preserved exactly.
			expect(sanitized.split("\n")[0]).toBe(
				"const x=1;function f(){return x};",
			);
		});

		test("removes a CSS sourceMappingURL comment", () => {
			const css = "body{color:red}\n/*# sourceMappingURL=options.css.map */";
			const sanitized = stripSourceMappingDirectives(css, "css");
			expect(sanitized).not.toContain("sourceMappingURL");
			expect(sanitized).toContain("body{color:red}");
		});

		test("removes an inline data: source map directive", () => {
			const js =
				"const y=2;//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==";
			const sanitized = stripSourceMappingDirectives(js, "js");
			expect(sanitized).not.toContain("sourceMappingURL");
			expect(sanitized).toBe("const y=2;");
		});

		test("leaves ordinary comments and code untouched", () => {
			const js = "// ordinary comment\nconst z = 3;";
			expect(stripSourceMappingDirectives(js, "js")).toBe(js);
			const css = "/* ordinary comment */\n.a{display:none}";
			expect(stripSourceMappingDirectives(css, "css")).toBe(css);
		});
	});

	test("sanitizeBuildOutput deletes maps and strips directives on disk", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oypb-hygiene-"));
		tempDirs.push(dir);

		await fs.writeFile(
			path.join(dir, "background.js"),
			"function bg(){}\n//# sourceMappingURL=background.js.map\n",
		);
		await fs.writeFile(
			path.join(dir, "background.js.map"),
			JSON.stringify({
				version: 3,
				sources: ["../src/entrypoints/background/index.ts"],
			}),
		);
		await fs.mkdir(path.join(dir, "assets"), { recursive: true });
		await fs.writeFile(
			path.join(dir, "assets", "options.css"),
			".a{}\n/*# sourceMappingURL=options.css.map */",
		);
		await fs.writeFile(
			path.join(dir, "manifest.json"),
			'{"manifest_version":3}',
		);

		const result = await sanitizeBuildOutput(dir, { info() {} });

		expect(result.removedMaps).toEqual(["background.js.map"]);
		expect(result.strippedFiles.sort()).toEqual([
			"assets/options.css",
			"background.js",
		]);
		await expect(
			fs.access(path.join(dir, "background.js.map")),
		).rejects.toThrow();
		const bg = await fs.readFile(path.join(dir, "background.js"), "utf8");
		expect(bg).not.toContain("sourceMappingURL");
		expect(bg).toContain("function bg(){}");
		const css = await fs.readFile(
			path.join(dir, "assets", "options.css"),
			"utf8",
		);
		expect(css).not.toContain("sourceMappingURL");
		// Non-JS/CSS and non-map files are untouched.
		expect(await fs.readFile(path.join(dir, "manifest.json"), "utf8")).toBe(
			'{"manifest_version":3}',
		);
	});
});
