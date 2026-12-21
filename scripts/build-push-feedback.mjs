import { build } from "esbuild";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

// Local artifact only: no cloud CLI, upload, deployment or live invocation.
const output = path.resolve(".local/push-feedback-lambda");
fs.mkdirSync(output, { recursive: true });
const result = await build({
  entryPoints: ["apps/api/src/push-feedback-lambda.ts"],
  outfile: path.join(output, "index.js"),
  bundle: true, platform: "node", target: "node24", format: "cjs",
  metafile: true, sourcemap: false, legalComments: "none",
});
const inputs = Object.keys(result.metafile.inputs);
if (inputs.some(name => /(?:^|\/)db\.ts$|\/pg\/|\/pg-pool\/|dotenv/.test(name)))
  throw Error("Log forwarder must not include database or local credential loaders.");
fs.writeFileSync(path.join(output, "package.json"), '{"type":"commonjs"}\n');
const archive = path.resolve(".local/push-feedback-lambda.zip");
if (fs.existsSync(archive)) fs.unlinkSync(archive);
execFileSync("zip", ["-q", "-X", archive, "index.js", "package.json"], { cwd: output });
const report = { artifact: archive, bytes: fs.statSync(archive).size,
  sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
  database_imports: false, SDK_bundled: true, uploaded: false };
fs.writeFileSync(path.join(output, "build.json"), JSON.stringify(report, null, 2)+"\n");
console.log(JSON.stringify(report));
