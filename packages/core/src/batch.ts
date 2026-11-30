import type { ActionResult, AppRef, PlatformAdapter, Target } from "./types.js";
import { AppNotFoundError, ComputerUseError } from "./errors.js";

export interface BatchActionStep {
  name: string;
  action: "click" | "setValue" | "typeText" | "pressKey" | "wait";
  target?: Target;
  value?: string;
  key?: string;
  modifiers?: string[];
  delayMs?: number;
  appRef?: AppRef;
}

export interface BatchExecutionOptions {
  throttleMs?: number;
  appRef?: AppRef;
}

export interface BatchExecutionReport {
  overall_success: boolean;
  total_steps: number;
  completed_steps: number;
  failed_step_index?: number;
  failed_action?: string;
  error?: string;
  error_code?: string;
  step_results: ActionResult[];
}

/**
 * Executes a sequential batch of actions with fail-fast guarantee, optional inter-step throttling,
 * and target PID liveness verification between steps.
 */
export async function executeSequentialBatch(
  adapter: PlatformAdapter,
  steps: BatchActionStep[],
  options?: BatchExecutionOptions
): Promise<BatchExecutionReport> {
  const stepResults: ActionResult[] = [];
  const throttleMs = options?.throttleMs ?? 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const effectiveAppRef = step.appRef ?? options?.appRef;

    try {
      if (effectiveAppRef?.pid && typeof adapter.listApps === "function") {
        const running = await adapter.listApps();
        if (!running.some((a) => a.pid === effectiveAppRef.pid)) {
          throw new AppNotFoundError(
            `Target application process (pid=${effectiveAppRef.pid}) exited mid-batch before step ${i}`
          );
        }
      }

      if (i > 0 && throttleMs > 0 && step.action !== "wait") {
        await new Promise((r) => setTimeout(r, throttleMs));
      }

      let result: ActionResult;

      switch (step.action) {
        case "click":
          if (!step.target) throw new ComputerUseError("Target required for click step", "invalid_argument");
          result = await adapter.click(step.target, effectiveAppRef ? { appRef: effectiveAppRef } : undefined);
          break;

        case "setValue":
          if (!step.target) throw new ComputerUseError("Target required for setValue step", "invalid_argument");
          result = await adapter.setValue(step.target, step.value ?? "");
          break;

        case "typeText":
          result = await adapter.typeText(
            step.value ?? "",
            effectiveAppRef ? { appRef: effectiveAppRef } : undefined,
            step.target
          );
          break;

        case "pressKey":
          if (!step.key) throw new ComputerUseError("Key required for pressKey step", "invalid_argument");
          result = await adapter.pressKey(
            step.key,
            step.modifiers,
            effectiveAppRef ? { appRef: effectiveAppRef } : undefined
          );
          break;

        case "wait":
          await new Promise((r) => setTimeout(r, step.delayMs ?? 500));
          result = {
            ok: true,
            action: "wait",
            action_sent: true,
            receipt: `Waited ${step.delayMs ?? 500}ms`,
          };
          break;

        default:
          throw new ComputerUseError(`Unknown batch action type: ${(step as any).action}`, "invalid_argument");
      }

      stepResults.push(result);

      if (!result.ok) {
        return {
          overall_success: false,
          total_steps: steps.length,
          completed_steps: i,
          failed_step_index: i,
          failed_action: step.name || step.action,
          error: result.error || "Step returned failed status",
          error_code: result.error_code,
          step_results: stepResults,
        };
      }
    } catch (err: any) {
      return {
        overall_success: false,
        total_steps: steps.length,
        completed_steps: i,
        failed_step_index: i,
        failed_action: step.name || step.action,
        error: err?.message || String(err),
        error_code: err instanceof ComputerUseError ? err.code : "operation_failed",
        step_results: stepResults,
      };
    }
  }

  return {
    overall_success: true,
    total_steps: steps.length,
    completed_steps: steps.length,
    step_results: stepResults,
  };
}
