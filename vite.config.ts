import { readFileSync } from "node:fs";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import react from "@vitejs/plugin-react";
import postcssImport from "postcss-import";
import postcssNesting from "postcss-nesting";
// NOTE(FIXME): rollupが`use client`接頭辞を利用しているnode_modulesを解釈しきれずsourcemapが壊れる問題を対処するために入れている。tanstack-queryとmantineあたりが該当モジュール。 https://github.com/vitejs/vite/issues/15012#issuecomment-2049888711
import preserveDirectives from "rollup-preserve-directives";
import reactSvgr from "vite-plugin-svgr";
// NOTE: WXTがviteをラップしているのでviteのdefineConfigの型を引っ張るためだけにwxtからimportしている（config置き場を分置しておきたいがため）
import type { ConfigEnv as WxtConfigEnv, WxtViteConfig } from "wxt";

export const noExternal = ["@webext-core/storage", "@webext-core/messaging"];

/**
 * Read a KEY=VALUE .env file without third-party dependencies. Blank lines and
 * `#` comments are ignored; surrounding quotes are stripped. A missing file
 * yields an empty record so optional local env files never break the build.
 */
const readDotEnvFile = (filePath: string): Record<string, string> => {
	let content: string;
	try {
		content = readFileSync(filePath, "utf8");
	} catch {
		return {};
	}
	const parsed: Record<string, string> = {};
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const separator = line.indexOf("=");
		if (separator === -1) continue;
		const key = line.slice(0, separator).trim();
		let value = line.slice(separator + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		parsed[key] = value;
	}
	return parsed;
};

/**
 * Resolve a local-only diagnostics flag the same way the Vite/WXT dotenv chain
 * does: `.env.<mode>` then `.env.<mode>.local`, and finally the shell variable
 * wins. Only the exact string "true" enables a flag.
 */
const resolveDebugFlag = (mode: string, key: string): string => {
	const fileValue =
		readDotEnvFile(`.env.${mode}.local`)[key] ??
		readDotEnvFile(`.env.${mode}`)[key];
	const effective = process.env[key] ?? fileValue;
	return effective === "true" ? "true" : "false";
};

const packageJson = JSON.parse(readFileSync("./package.json", "utf-8"));

/**
 * Sentry source-map upload settings.
 *
 * All values are optional: with no `SENTRY_AUTH_TOKEN` the plugin logs a
 * warning and skips every upload/API call, so `pnpm run zip` still produces
 * all three store packages and the diagnostic endpoint records nothing.
 *
 * `SENTRY_URL` points the upload at a local Sentry-compatible stand-in
 * (terminal regression: `node scripts/sentry-standin.mjs`); org/project stay
 * overridable so the same flow works against the real Sentry.
 *
 * The release is pinned to the package version (the same `__APP_VERSION__`
 * the runtime Sentry client uses) instead of the plugin's git-SHA guessing,
 * which would otherwise make bundles differ between a checkout and the
 * source-only audit zip extracted without `.git`.
 */
const sentryUploadOptions = {
	authToken: process.env.SENTRY_AUTH_TOKEN || undefined,
	url: process.env.SENTRY_URL || undefined,
	org: process.env.SENTRY_ORG || "4d5e926a0e43",
	project: process.env.SENTRY_PROJECT || "oypb",
	release: { name: packageJson.version as string },
};

// NOTE(FIXME(future)): vite.config.tsで関数exportは本来defineConfigするが、WXTでラップして使う以上WXT前提の関数となっている。WXTを剥がす場合気をつける。
export default (configEnv: WxtConfigEnv) => {
	// Normalize the local-only diagnostics flags at build time: only the exact
	// string "true" (from .env.<mode> or the shell) enables a diagnostic.
	// The compiled bundle therefore ever contains the literals "true"/"false",
	// never the flag's raw value, so store packages are byte-identical no matter
	// which (unset/true/false/fictional) value was passed.
	const debugFlagDefine = (key: string) => ({
		[`import.meta.env.${key}`]: JSON.stringify(
			resolveDebugFlag(configEnv.mode, key),
		),
	});
	return {
		define: {
			__APP_VERSION__: JSON.stringify(packageJson.version),
			...debugFlagDefine("VITE_DEBUG_YT_EVENTS"),
			...debugFlagDefine("VITE_DEBUG_STATE_LOG"),
		},
		build: {
			sourcemap: true, // Source map generation must be turned on (for Sentry)
		},
		plugins: [
			react(),
			reactSvgr(),
			preserveDirectives(),
			//NOTE: For Source Maps - Need put the Sentry vite plugin after all other plugins.
			// The plugin only uploads maps; store-package map removal and directive
			// stripping are handled by src/wxtModules/sourcemapHygiene.ts after upload.
			configEnv.mode === "production" && sentryVitePlugin(sentryUploadOptions),
		],
		css: {
			postcss: {
				plugins: [postcssNesting, postcssImport()],
			},
		},
		ssr: {
			noExternal,
		},
	} as const satisfies WxtViteConfig;
};
