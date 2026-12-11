/**
 * @references
 * https://vitejs.dev/guide/env-and-mode.html#env-files
 * https://vitejs.dev/config/shared-options.html#define
 */

/**
 * Declarations for import.meta.env[keys]
 */
interface ImportMetaEnv {
	/**
	 * Local-only development flag for YouTube event diagnostics.
	 *
	 * @defineAt .env.development or the shell environment
	 * @property only the exact string "true" enables the diagnostic; unset,
	 *           "false" and any other non-empty string keep it disabled
	 */
	readonly VITE_DEBUG_YT_EVENTS?: string;

	/**
	 * Local-only development flag for player-state snapshot diagnostics.
	 *
	 * @defineAt .env.development or the shell environment
	 * @property only the exact string "true" enables the diagnostic; unset,
	 *           "false" and any other non-empty string keep it disabled
	 */
	readonly VITE_DEBUG_STATE_LOG?: string;

	/**
	 * @only vitest
	 * @defineAt vitest.config.ts
	 * @property "true" | "false"
	 */
	readonly RUN_ON_TESTING: string;
}

interface ImportMeta {
	readonly env: ImportMetaEnv;
}

// # Augmenting Global Definitions
/**
 * @defineAt vite.config.ts
 */
declare const __APP_VERSION__: readonly string;
