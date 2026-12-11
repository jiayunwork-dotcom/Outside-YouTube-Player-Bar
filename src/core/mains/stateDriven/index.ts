import { reflectFunctionality } from "./__reflectFunctionality__.js";
import { behaviorDriven } from "./behaviorStateDriven.js";
import { oypbEnableDriven } from "./operationStateDriven.js";
import {
	navigationDriven,
	videoPlayerModeDriven,
} from "./siteMetaStateDriven.js";

export class StateDriven {
	public async setup() {
		logger.debug("Start StateDriven setup.");
		this.start();
		logger.debug("Done StateDriven setup.", {
			cleanupFunctions: this.#cleanupFunctions,
		});
	}

	private subscriveDrivens(drivens: (() => () => void)[]) {
		for (const driven of drivens) {
			this.#cleanupFunctions.push(driven());
		}
	}

	private start() {
		const drivens = [
			behaviorDriven,
			videoPlayerModeDriven,
			navigationDriven,
			oypbEnableDriven,
			reflectFunctionality,
		];

		this.subscriveDrivens(drivens);
	}

	#cleanupFunctions: (() => void)[] = [];

	public unsubscribeDrivens() {
		for (const cleanup of this.#cleanupFunctions) {
			cleanup();
		}
	}
}
