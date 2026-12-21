import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { scanDocument } from "../apps/api/src/document-scanner.ts";

// This command can only reach the dedicated local VM, never a Docker cloud context.
process.env.DOCKER_HOST = `unix://${homedir()}/.colima/pitchside-local/docker.sock`;
process.env.APP_ENV = "local";
const name = "pitchside-document-scanner";
const label = "ie.pitchsidephysio.project";
const files = ["Dockerfile", "clamd.conf", "freshclam.conf", "entrypoint.sh"];
const hash = createHash("sha256");
for (const file of files)
  hash.update(readFileSync(`infra/local-scanner/${file}`));
const image = `pitchside-local-scanner:${hash.digest("hex").slice(0, 16)}`;
function docker(...args: string[]) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function inspect(target: string) {
  try {
    return JSON.parse(docker("inspect", target))[0];
  } catch {
    return undefined;
  }
}
const existing = inspect(name);
if (existing && existing.Config.Labels?.[label] !== "pitchside-local")
  throw new Error(
    "Scanner name is occupied by an unowned container; no changes made.",
  );
if (!inspect(image))
  execFileSync(
    "docker",
    [
      "build",
      "--label",
      `${label}=pitchside-local`,
      "-t",
      image,
      "infra/local-scanner",
    ],
    { stdio: "inherit" },
  );
if (existing && existing.Config.Image !== image) docker("rm", "-f", name);
if (!inspect(name)) {
  docker(
    "run",
    "-d",
    "--name",
    name,
    "--label",
    `${label}=pitchside-local`,
    "--memory=3g",
    "--cpus=2",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,noexec,size=128m",
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges",
    "--publish",
    "127.0.0.1:55426:3310",
    "--mount",
    "type=volume,source=pitchside-clamav-data,target=/var/lib/clamav",
    "--env",
    "TZ=UTC",
    image,
  );
} else if (!inspect(name).State.Running) docker("start", name);
const deadline = Date.now() + 180000;
while (true) {
  try {
    const result = await scanDocument(
      Buffer.from("Synthetic local scanner readiness check."),
    );
    if (result.status !== "clean")
      throw new Error("Unexpected readiness scan result");
    console.log(`Local document scanner ready: ${result.engine}`);
    break;
  } catch {
    if (Date.now() >= deadline || !inspect(name)?.State.Running)
      throw new Error(
        "Local scanner unavailable. Uploads remain quarantined; inspect the dedicated container logs.",
      );
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
