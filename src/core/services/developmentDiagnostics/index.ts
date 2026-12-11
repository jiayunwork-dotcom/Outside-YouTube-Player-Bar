import { snapshot, subscribe } from "valtio/vanilla";
import {
	behaviorState,
	operationState,
	siteMetaState,
} from "@/core/repositories/contentScript.repository.js";
import { YT_EVENTS } from "../eventEffectServices/libs/YT_EVENTS.js";

/**
 * Local-only development diagnostics.
 *
 * Both diagnostics are gated twice:
 *   1. build gate — `import.meta.env.DEV` so the whole mechanism (including
 *      the log tag and the player-state snapshot messages) is dead-code
 *      eliminated from production store packages, and
 *   2. env gate — the corresponding `VITE_DEBUG_*` variable must be the exact
 *      string `"true"`, so the value itself never needs to appear in a bundle.
 *
 * In development the active diagnostics are additionally bound to the Debug
 * Mode storage option, so turning Debug Mode off tears the listeners down and
 * turning it back on re-attaches them once per event/state change.
 */

export type DiagnosticsDispose = () => void;
export type DiagnosticsAttacher = () => DiagnosticsDispose;

/** Only the exact string `"true"` enables a diagnostic flag. */
export const resolveDiagnosticsEnabled = (value: string | undefined): boolean =>
	value === "true";

/**
 * YouTube event diagnostics: logs every tracked YouTube player/navigation
 * event under the `YT_EVENT` tag while attached.
 */
export const attachYtEventsDiagnostics: DiagnosticsAttacher = () => {
	const abortController = new AbortController();
	// Dedupe: the YT_EVENTS fixture historically repeats some keys, and each
	// tracked event must be logged exactly once per dispatch.
	for (const key of new Set(YT_EVENTS)) {
		document.addEventListener(
			key,
			(event) => {
				logger.withTag("YT_EVENT").log(key, event);
			},
			{ signal: abortController.signal },
		);
	}
	return () => abortController.abort();
};

/**
 * Player-state diagnostics: logs a snapshot whenever one of the valtio
 * content-script stores mutates while attached.
 */
export const attachStateLogDiagnostics: DiagnosticsAttacher = () => {
	const unsubscribes = [
		subscribe(siteMetaState, (op) => {
			logger.debug("siteMetaState is mutated", snapshot(siteMetaState), op);
		}),
		subscribe(behaviorState, (op) => {
			logger.debug("behaviorState is mutated", snapshot(behaviorState), op);
		}),
		subscribe(operationState, (op) => {
			logger.debug("operationState is mutated", snapshot(operationState), op);
		}),
	];
	return () => {
		for (const unsubscribe of unsubscribes) unsubscribe();
	};
};

export interface DevelopmentDiagnosticsOptions {
	/**
	 * Build gate seam. Defaults to `import.meta.env.DEV`; tests can override it
	 * without stubbing the Vite-compiled `DEV` constant.
	 */
	isDevelopmentBuild?: boolean;
	ytEventsAttacher?: DiagnosticsAttacher;
	stateLogAttacher?: DiagnosticsAttacher;
}

export class DevelopmentDiagnostics {
	readonly #isDevelopmentBuild: boolean;
	readonly #ytEventsAttacher: DiagnosticsAttacher;
	readonly #stateLogAttacher: DiagnosticsAttacher;
	#ytEventsEnabledByEnv: boolean;
	#stateLogEnabledByEnv: boolean;
	#debugModeEnabled = false;
	#ytEventsDispose: DiagnosticsDispose | undefined;
	#stateLogDispose: DiagnosticsDispose | undefined;

	constructor(options: DevelopmentDiagnosticsOptions = {}) {
		this.#isDevelopmentBuild =
			options.isDevelopmentBuild ?? import.meta.env.DEV;
		this.#ytEventsAttacher =
			options.ytEventsAttacher ?? attachYtEventsDiagnostics;
		this.#stateLogAttacher =
			options.stateLogAttacher ?? attachStateLogDiagnostics;
		this.#ytEventsEnabledByEnv = resolveDiagnosticsEnabled(
			import.meta.env.VITE_DEBUG_YT_EVENTS,
		);
		this.#stateLogEnabledByEnv = resolveDiagnosticsEnabled(
			import.meta.env.VITE_DEBUG_STATE_LOG,
		);
	}

	/** Re-read the `VITE_DEBUG_*` flags (used in tests via `vi.stubEnv`). */
	public refreshEnvFlags() {
		this.#ytEventsEnabledByEnv = resolveDiagnosticsEnabled(
			import.meta.env.VITE_DEBUG_YT_EVENTS,
		);
		this.#stateLogEnabledByEnv = resolveDiagnosticsEnabled(
			import.meta.env.VITE_DEBUG_STATE_LOG,
		);
		this.#sync();
	}

	/** Drive attachment from the Debug Mode storage option. */
	public setDebugModeEnabled(enabled: boolean) {
		this.#debugModeEnabled = enabled;
		this.#sync();
	}

	public get isYtEventsAttached(): boolean {
		return this.#ytEventsDispose !== undefined;
	}

	public get isStateLogAttached(): boolean {
		return this.#stateLogDispose !== undefined;
	}

	public dispose() {
		this.#ytEventsDispose?.();
		this.#stateLogDispose?.();
		this.#ytEventsDispose = undefined;
		this.#stateLogDispose = undefined;
	}

	#shouldAttachYtEvents(): boolean {
		return (
			this.#isDevelopmentBuild &&
			this.#debugModeEnabled &&
			this.#ytEventsEnabledByEnv
		);
	}

	#shouldAttachStateLog(): boolean {
		return (
			this.#isDevelopmentBuild &&
			this.#debugModeEnabled &&
			this.#stateLogEnabledByEnv
		);
	}

	#sync() {
		if (this.#shouldAttachYtEvents()) {
			this.#ytEventsDispose ??= this.#ytEventsAttacher();
		} else {
			this.#ytEventsDispose?.();
			this.#ytEventsDispose = undefined;
		}

		if (this.#shouldAttachStateLog()) {
			this.#stateLogDispose ??= this.#stateLogAttacher();
		} else {
			this.#stateLogDispose?.();
			this.#stateLogDispose = undefined;
		}
	}
}

/**
 * Process-wide diagnostics handle for the content script. Returns `null` in
 * production builds so store packages never retain the diagnostics machinery.
 */
export const createContentScriptDiagnostics =
	(): DevelopmentDiagnostics | null => {
		if (!import.meta.env.DEV) return null;
		return new DevelopmentDiagnostics();
	};
