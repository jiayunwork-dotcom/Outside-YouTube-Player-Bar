import { beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBrowser } from "wxt/testing";
import { getDebugModeOption } from "@/core/presenters/storagePresenter/options.presenter.js";
import { debugMode } from "@/core/repositories/options.repository.js";
import { DevelopmentDiagnostics } from "@/core/services/developmentDiagnostics/index.js";
import {
	initializeDebugMode,
	switchDebugMode,
} from "./extensionMetaOptions.service.js";

describe("extension meta debug mode", () => {
	beforeEach(async () => {
		fakeBrowser.reset();
		await debugMode.removeValue({ removeMeta: true });
		vi.restoreAllMocks();
	});

	test("initializeDebugMode binds the development diagnostics to Debug Mode", async () => {
		const setDebugModeSpy = vi.spyOn(
			DevelopmentDiagnostics.prototype,
			"setDebugModeEnabled",
		);

		// In tests the build is development and the option defaults to enabled.
		const registration = await initializeDebugMode();
		expect(setDebugModeSpy).toHaveBeenCalledWith(true);

		await switchDebugMode(false);
		expect(await getDebugModeOption()).toBe(false);
		expect(setDebugModeSpy).toHaveBeenLastCalledWith(false);

		await switchDebugMode(true);
		expect(await getDebugModeOption()).toBe(true);
		expect(setDebugModeSpy).toHaveBeenLastCalledWith(true);

		registration.dispose();
		registration.unwatch();
	});

	test("ordinary logger toggling still follows the Debug Mode option", async () => {
		const recreateSpy = vi.spyOn(
			await import("@/utils/logger.js"),
			"reCreateLoggerInstance",
		);

		const registration = await initializeDebugMode();
		expect(recreateSpy).toHaveBeenCalledWith({ isDebug: true });

		await switchDebugMode(false);
		expect(recreateSpy).toHaveBeenLastCalledWith({ isDebug: false });

		await switchDebugMode(true);
		expect(recreateSpy).toHaveBeenLastCalledWith({ isDebug: true });

		registration.dispose();
		registration.unwatch();
	});

	test("dispose detaches the development diagnostics without touching storage", async () => {
		const disposeSpy = vi.spyOn(DevelopmentDiagnostics.prototype, "dispose");
		const registration = await initializeDebugMode();

		registration.dispose();
		expect(disposeSpy).toHaveBeenCalledTimes(1);
		// The storage option itself is untouched by diagnostics disposal.
		expect(await getDebugModeOption()).toBe(true);

		registration.unwatch();
	});
});
