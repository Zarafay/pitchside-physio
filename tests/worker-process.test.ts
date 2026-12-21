import { it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
});
function launch(hung = false) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "tests/helpers/worker-process.ts",
      ...(hung ? ["--hung"] : []),
    ],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  children.push(child);
  const messages: string[] = [];
  child.on("message", (m) => messages.push(String(m)));
  const started = new Promise<void>((resolve, reject) => {
    child.on("message", (m) => {
      if (m === "started") resolve();
    });
    child.on("error", reject);
    child.on("exit", () => {
      if (!messages.includes("started")) reject(Error("Child did not start"));
    });
  });
  const exited = new Promise<number | null>((r) =>
    child.on("exit", (code) => r(code)),
  );
  return { child, messages, started, exited };
}
it("real SIGTERM drains a running delivery before resource close and process exit", async () => {
  const p = launch();
  await p.started;
  p.child.kill("SIGTERM");
  await new Promise<void>((r) =>
    p.child.on("message", (m) => {
      if (m === "ingress-closed") r();
    }),
  );
  expect(p.messages).not.toContain("resources-closed");
  p.child.send("release");
  expect(await p.exited).toBe(0);
  expect(p.messages).toEqual([
    "started",
    "ingress-closed",
    "finished",
    "resources-closed",
  ]);
});
it("a stuck process exits nonzero after its deadline without claiming cancellation or successful cleanup", async () => {
  const p = launch(true);
  await p.started;
  p.child.kill("SIGTERM");
  expect(await p.exited).toBe(1);
  expect(p.messages).toEqual(["started", "ingress-closed", "deadline"]);
});
