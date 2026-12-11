// @vitest-environment happy-dom

import { proxy, snapshot, subscribe } from "valtio/vanilla";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { behaviorState } from "@/core/repositories/contentScript.repository.js";
import { YT_EVENTS } from "../eventEffectServices/libs/YT_EVENTS.js";
import {
	attachStateLogDiagnostics,
	attachYtEventsDiagnostics,
	createContentScriptDiagnostics,
	DevelopmentDiagnostics,
	resolveDiagnosticsEnabled,
} from "./index.js";

describe(resolveDiagnosticsEnabled.name, () => {
	test.each([
		["true", true],
		["false", false],
		["other-non-empty-string", false],
		["TRUE", false],
		[" true", false],
		["", false],
		[undefined, false],
	] as const)("resolves %j to %s", (value, expected) => {
		expect(resolveDiagnosticsEnabled(value)).toBe(expected);
	});
});

describe(DevelopmentDiagnostics.name, () => {
	let ytAttachCount: number;
	let ytDisposeCount: number;
	let stateAttachCount: number;
	let stateDisposeCount: number;

	const createDiagnostics = () =>
		new DevelopmentDiagnostics({
			isDevelopmentBuild: true,
			ytEventsAttacher: () => {
				ytAttachCount += 1;
				return () => {
					ytDisposeCount += 1;
				};
			},
			stateLogAttacher: () => {
				stateAttachCount += 1;
				return () => {
					stateDisposeCount += 1;
				};
			},
		});

	beforeEach(() => {
		ytAttachCount = 0;
		ytDisposeCount = 0;
		stateAttachCount = 0;
		stateDisposeCount = 0;
		vi.stubEnv("VITE_DEBUG_YT_EVENTS", "true");
		vi.stubEnv("VITE_DEBUG_STATE_LOG", "true");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test("nothing attaches while Debug Mode is off, even with both env flags true", () => {
		const diagnostics = createDiagnostics();
		diagnostics.setDebugModeEnabled(false);
		expect(diagnostics.isYtEventsAttached).toBe(false);
		expect(diagnostics.isStateLogAttached).toBe(false);
		expect(ytAttachCount).toBe(0);
		expect(stateAttachCount).toBe(0);
	});

	test('only the flag set to "true" attaches once Debug Mode is on', () => {
		vi.stubEnv("VITE_DEBUG_YT_EVENTS", "true");
		vi.stubEnv("VITE_DEBUG_STATE_LOG", "false");
		const diagnostics = createDiagnostics();

		diagnostics.setDebugModeEnabled(true);
		expect(diagnostics.isYtEventsAttached).toBe(true);
		expect(diagnostics.isStateLogAttached).toBe(false);
		expect(ytAttachCount).toBe(1);
		expect(stateAttachCount).toBe(0);
	});

	test('unset, "false" and other non-empty values never attach', () => {
		for (const value of [undefined, "false", "fictional-local-value"]) {
			vi.stubEnv("VITE_DEBUG_YT_EVENTS", value as string);
			vi.stubEnv("VITE_DEBUG_STATE_LOG", value as string);
			const diagnostics = createDiagnostics();
			diagnostics.setDebugModeEnabled(true);
			expect(diagnostics.isYtEventsAttached).toBe(false);
			expect(diagnostics.isStateLogAttached).toBe(false);
			diagnostics.dispose();
		}
		expect(ytAttachCount).toBe(0);
		expect(stateAttachCount).toBe(0);
	});

	test("toggling Debug Mode off detaches, re-enabling re-attaches exactly once", () => {
		const diagnostics = createDiagnostics();

		diagnostics.setDebugModeEnabled(true);
		expect(ytAttachCount).toBe(1);
		expect(stateAttachCount).toBe(1);

		// Repeatedly setting the same state does not re-attach.
		diagnostics.setDebugModeEnabled(true);
		expect(ytAttachCount).toBe(1);
		expect(stateAttachCount).toBe(1);

		diagnostics.setDebugModeEnabled(false);
		expect(diagnostics.isYtEventsAttached).toBe(false);
		expect(diagnostics.isStateLogAttached).toBe(false);
		expect(ytDisposeCount).toBe(1);
		expect(stateDisposeCount).toBe(1);

		diagnostics.setDebugModeEnabled(true);
		expect(diagnostics.isYtEventsAttached).toBe(true);
		expect(diagnostics.isStateLogAttached).toBe(true);
		expect(ytAttachCount).toBe(2);
		expect(stateAttachCount).toBe(2);

		diagnostics.dispose();
		expect(ytDisposeCount).toBe(2);
		expect(stateDisposeCount).toBe(2);
	});

	test("refreshEnvFlags reacts to flag changes without recreating the instance", () => {
		const diagnostics = createDiagnostics();
		diagnostics.setDebugModeEnabled(true);
		expect(diagnostics.isYtEventsAttached).toBe(true);

		vi.stubEnv("VITE_DEBUG_YT_EVENTS", "false");
		diagnostics.refreshEnvFlags();
		expect(diagnostics.isYtEventsAttached).toBe(false);
		expect(ytDisposeCount).toBe(1);

		vi.stubEnv("VITE_DEBUG_YT_EVENTS", "true");
		diagnostics.refreshEnvFlags();
		expect(diagnostics.isYtEventsAttached).toBe(true);
		expect(ytAttachCount).toBe(2);
	});

	test("production builds never attach regardless of flags and Debug Mode", () => {
		const diagnostics = new DevelopmentDiagnostics({
			isDevelopmentBuild: false,
			ytEventsAttacher: () => {
				ytAttachCount += 1;
				return () => {};
			},
			stateLogAttacher: () => {
				stateAttachCount += 1;
				return () => {};
			},
		});
		diagnostics.setDebugModeEnabled(true);
		expect(diagnostics.isYtEventsAttached).toBe(false);
		expect(diagnostics.isStateLogAttached).toBe(false);
		expect(ytAttachCount).toBe(0);
		expect(stateAttachCount).toBe(0);
	});
});

describe(createContentScriptDiagnostics.name, () => {
	test("returns an instance under the vitest development build", () => {
		expect(createContentScriptDiagnostics()).toBeInstanceOf(
			DevelopmentDiagnostics,
		);
	});
});

describe("real attachers", () => {
	test("YouTube event attacher receives each event once and nothing after dispose", () => {
		const received: string[] = [];
		const tagSpy = vi
			.spyOn(logger, "withTag")
			.mockReturnValue({ log: (key: string) => received.push(key) } as never);

		const dispose = attachYtEventsDiagnostics();
		document.dispatchEvent(new Event("yt-navigate-finish"));
		document.dispatchEvent(new Event("yt-page-data-updated"));
		document.dispatchEvent(new Event("yt-navigate-finish"));
		expect(received).toEqual([
			"yt-navigate-finish",
			"yt-page-data-updated",
			"yt-navigate-finish",
		]);
		expect(tagSpy).toHaveBeenCalledWith("YT_EVENT");

		dispose();
		document.dispatchEvent(new Event("yt-navigate-finish"));
		expect(received).toHaveLength(3);
		tagSpy.mockRestore();
	});

	test("YouTube event attacher dedupes repeated fixture keys to one listener each", () => {
		// YT_EVENTS lists yt-navigate-start twice; a single dispatch must still
		// produce exactly one diagnostic record.
		expect(YT_EVENTS.filter((key) => key === "yt-navigate-start")).toHaveLength(
			2,
		);
		const received: string[] = [];
		const tagSpy = vi
			.spyOn(logger, "withTag")
			.mockReturnValue({ log: (key: string) => received.push(key) } as never);

		const dispose = attachYtEventsDiagnostics();
		document.dispatchEvent(new Event("yt-navigate-start"));
		expect(received).toEqual(["yt-navigate-start"]);

		dispose();
		tagSpy.mockRestore();
	});

	test("valtio subscriptions log one snapshot per mutation while attached", async () => {
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const state = proxy<{ count: number }>({ count: 0 });
		const unsubscribe = subscribe(state, (op) => {
			logger.debug("probe state is mutated", snapshot(state), op);
		});

		state.count = 1;
		await vi.waitFor(() => expect(debugSpy).toHaveBeenCalledTimes(1));

		unsubscribe();
		state.count = 2;
		await Promise.resolve();
		expect(debugSpy).toHaveBeenCalledTimes(1);
		debugSpy.mockRestore();
	});

	test("attachStateLogDiagnostics logs each enabled store mutation once", async () => {
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const dispose = attachStateLogDiagnostics();
		behaviorState.positionPlayerBar = "inside";

		behaviorState.positionPlayerBar = "outside";
		await vi.waitFor(() => expect(debugSpy).toHaveBeenCalledTimes(1));
		expect(debugSpy.mock.calls[0]?.[0]).toBe("behaviorState is mutated");

		dispose();
		behaviorState.positionPlayerBar = "inside";
		await Promise.resolve();
		expect(debugSpy).toHaveBeenCalledTimes(1);
		debugSpy.mockRestore();
	});
});
