// systemd unit 健康探测：巡检 collect 阶段调用，结果交给规则层判断 failed。

import type { SystemdSignal } from "../rules/external.js";
import type { ServiceController } from "../tools/services.js";

export type SystemdScanResult = {
	signals: SystemdSignal[];
	observedUnits: string[];
	errorsFromScan: string[];
};

export class SystemdScanner {
	#controller: ServiceController;
	#units: readonly string[];

	constructor(controller: ServiceController, units: readonly string[]) {
		this.#controller = controller;
		this.#units = units;
	}

	async scan(): Promise<SystemdScanResult> {
		const signals: SystemdSignal[] = [];
		const observedUnits: string[] = [];
		const errorsFromScan: string[] = [];
		for (const unit of this.#units) {
			let inspection;
			try {
				inspection = await this.#controller.inspect({ unit, scope: "system" });
			} catch (cause) {
				errorsFromScan.push(`${unit}: ${cause instanceof Error ? cause.message : String(cause)}`);
				continue;
			}
			if (inspection.state === "unknown") {
				errorsFromScan.push(`${unit}: ${inspection.result || "unknown"}`);
				continue;
			}
			observedUnits.push(unit);
			signals.push({
				unit,
				state: inspection.state,
				subState: inspection.subState,
				result: inspection.result,
			});
		}
		return { signals, observedUnits, errorsFromScan };
	}
}
