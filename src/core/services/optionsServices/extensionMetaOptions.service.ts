import { getDebugModeOption } from "@/core/presenters/storagePresenter/options.presenter.js";
import * as repo from "@/core/repositories/options.repository.js";
import {
	createContentScriptDiagnostics,
	type DevelopmentDiagnostics,
} from "@/core/services/developmentDiagnostics/index.js";
import * as usecases from "@/core/usecases/options.usecase.js";
import { reCreateLoggerInstance } from "@/utils/logger.js";

export interface DebugModeRegistration {
	/** Stop reacting to Debug Mode option changes. */
	unwatch: () => void;
	/** Detach every development diagnostic listener. No-op in store builds. */
	dispose: () => void;
}

export const initializeDebugMode = async (): Promise<DebugModeRegistration> => {
	const isEnabledDebugByOption = await getDebugModeOption();
	if (isEnabledDebugByOption) {
		reCreateLoggerInstance({ isDebug: true });
	}

	// Local-only development diagnostics. `null` in production store builds,
	// where the Debug Mode switch keeps controlling ordinary logs only.
	const diagnostics: DevelopmentDiagnostics | null =
		createContentScriptDiagnostics();
	diagnostics?.setDebugModeEnabled(isEnabledDebugByOption);

	// Support change option reacted.
	const unwatch = repo.debugMode.watch((current, prev) => {
		if (current !== prev) {
			reCreateLoggerInstance({ isDebug: current });
			diagnostics?.setDebugModeEnabled(current);
		}
	});
	return {
		unwatch,
		dispose: () => diagnostics?.dispose(),
	};
};

export const switchDebugMode = async (changeTo: boolean) => {
	await usecases.setDebugModeOption(changeTo);
};
