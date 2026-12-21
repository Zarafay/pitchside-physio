/** Stop accepting work, drain current work and HTTP requests, then close shared
 * resources. Deadline expiry never claims that an in-flight send was cancelled. */
export function createRuntimeShutdown(options: {
  stopWorkers(): Promise<unknown>;
  closeIngress(): Promise<unknown>;
  closeResources(): Promise<unknown>;
  deadlineMs?: number;
  report?(reason: "deadline" | "drain" | "resources"): void;
}) {
  const deadline = options.deadlineMs ?? 30000;
  if (!Number.isInteger(deadline) || deadline < 10 || deadline > 300000)
    throw Error("Invalid shutdown deadline");
  let pending: Promise<boolean> | undefined;
  return () => {
    if (pending) return pending;
    pending = new Promise<boolean>((resolve) => {
      let expired = false;
      const report = (reason: "deadline" | "drain" | "resources") => {
        try {
          options.report?.(reason);
        } catch {
          /* Preserve shutdown. */
        }
      };
      const timer = setTimeout(() => {
        expired = true;
        report("deadline");
        resolve(false);
      }, deadline);
      void (async () => {
        let stage: "drain" | "resources" = "drain";
        try {
          // Both operations start even if one throws synchronously.
          await Promise.all([
            Promise.resolve().then(options.stopWorkers),
            Promise.resolve().then(options.closeIngress),
          ]);
          if (expired) return;
          stage = "resources";
          await options.closeResources();
          if (!expired) resolve(true);
        } catch {
          if (!expired) {
            report(stage);
            resolve(false);
          }
        } finally {
          clearTimeout(timer);
        }
      })();
    });
    return pending;
  };
}
