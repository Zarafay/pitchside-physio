import {
  workerStages,
  type WorkerStage,
  type WorkerFailureCategory,
} from "@pitchside/contracts/worker-health";
export {
  workerStages,
  type WorkerStage,
  type WorkerFailureCategory,
} from "@pitchside/contracts/worker-health";
export type WorkerFailure = {
  at: number;
  category: WorkerFailureCategory;
  stage: WorkerStage | null;
};
class WorkerStageFailure extends Error {
  constructor(
    readonly stage: WorkerStage,
    cause: unknown,
  ) {
    super("Worker stage failed", { cause });
  }
}
// Adds bounded provenance, without retrying work or changing transaction boundaries.
export async function withWorkerStage<T>(
  stage: WorkerStage,
  work: () => Promise<T>,
): Promise<T> {
  if (!workerStages.includes(stage)) throw Error("Unknown worker stage");
  try {
    return await work();
  } catch (error) {
    // Keep the innermost operation when a transaction wrapper also catches it.
    let alreadyWrapped = false;
    try {
      alreadyWrapped = error instanceof WorkerStageFailure;
    } catch {
      /* Hostile prototype getter. */
    }
    if (alreadyWrapped) throw error;
    throw new WorkerStageFailure(stage, error);
  }
}
const databaseCodes: Record<string, WorkerFailureCategory> = {
  "40P01": "database_deadlock",
  "40001": "database_serialization",
  "55P03": "database_lock_unavailable",
  "57014": "database_cancelled",
  "08000": "database_connection",
  "08001": "database_connection",
  "08003": "database_connection",
  "08004": "database_connection",
  "08006": "database_connection",
  "08007": "database_connection",
  "08P01": "database_connection",
  "57P01": "database_unavailable",
  "57P02": "database_unavailable",
  "57P03": "database_unavailable",
  "53300": "database_unavailable",
  "53400": "database_unavailable",
  "23502": "database_constraint",
  "23503": "database_constraint",
  "23505": "database_constraint",
  "23514": "database_constraint",
  "23P01": "database_constraint",
  "42501": "database_permission",
  "42P01": "database_schema",
  "42703": "database_schema",
  "42883": "database_schema",
};
function category(error: unknown): WorkerFailureCategory {
  // External errors can have throwing getters/proxies. Diagnostics must not
  // interfere with the worker's completion/failure bookkeeping.
  try {
    if (!error || typeof error !== "object") return "unknown";
    const e = error as {
      code?: unknown;
      name?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    };
    const code = e.code;
    if (typeof code === "string" && Object.hasOwn(databaseCodes, code))
      return databaseCodes[code];
    if (code === "ETIMEDOUT" || e.name === "TimeoutError")
      return "transport_timeout";
    if (
      typeof code === "string" &&
      [
        "ECONNECTION",
        "ECONNRESET",
        "ECONNREFUSED",
        "ENOTFOUND",
        "EAI_AGAIN",
        "EPIPE",
      ].includes(code)
    )
      return "transport_unavailable";
    if (e.name === "AbortError") return "operation_cancelled";
    const status = e.$metadata?.httpStatusCode;
    if (typeof status === "number" && Number.isInteger(status)) {
      if (status === 429 || (status >= 500 && status <= 599))
        return "provider_unavailable";
      if (status >= 400 && status <= 499) return "provider_rejected";
    }
  } catch {
    /* Never inspect message, stack, detail, arbitrary cause, or payload. */
  }
  return "unknown";
}
export function describeWorkerFailure(error: unknown): WorkerFailure {
  let stage: WorkerStage | null = null;
  try {
    if (error instanceof WorkerStageFailure) {
      stage = workerStages.includes(error.stage) ? error.stage : null;
      error = error.cause;
    }
  } catch {
    /* A hostile proxy still produces a bounded unknown diagnostic. */
  }
  return { at: Date.now(), category: category(error), stage };
}
