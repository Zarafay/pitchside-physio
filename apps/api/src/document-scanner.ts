import net from "node:net";

export type ScanResult = { status: "clean" | "blocked"; engine: string };
export class ScanError extends Error {
  constructor(public code: string) {
    super(code);
  }
}
// Clamd TCP is unauthenticated: this adapter is deliberately fixed to the
// project-local loopback listener, never a URL supplied by an uploaded file.
async function command(command: "VERSION" | "INSTREAM", bytes?: Buffer) {
  return new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: 55426 });
    let result = Buffer.alloc(0),
      settled = false;
    const finish = (error?: ScanError, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(
      () => finish(new ScanError("scanner_timeout")),
      20000,
    );
    socket.on("error", () => finish(new ScanError("scanner_unavailable")));
    socket.on("end", () => {
      if (!settled) finish(new ScanError("scanner_incomplete_reply"));
    });
    socket.on("data", (chunk) => {
      result = Buffer.concat([result, chunk]);
      if (result.length > 2048)
        return finish(new ScanError("scanner_invalid_reply"));
      const end = result.indexOf(0);
      if (end >= 0) finish(undefined, result.subarray(0, end).toString("utf8"));
    });
    socket.on("connect", () => {
      socket.write(`z${command}\0`);
      if (bytes) {
        // Bounded by the 10 MiB upload limit. No path-based scanner command.
        const length = Buffer.alloc(4);
        length.writeUInt32BE(bytes.length);
        socket.write(length);
        socket.write(bytes);
        socket.write(Buffer.alloc(4));
      }
    });
  });
}
export function validateEngine(engine: string, now = Date.now()) {
  const match = engine.match(
    /^ClamAV ([0-9]+\.[0-9]+\.[0-9]+)\/([0-9]+)\/(.+)$/,
  );
  if (!match) throw new ScanError("scanner_invalid_version");
  // The isolated daemon runs in UTC. Unknown/stale signatures fail closed.
  const date = Date.parse(`${match[3]} UTC`);
  if (
    !Number.isFinite(date) ||
    date > now + 3600000 ||
    now - date > 72 * 3600000
  )
    throw new ScanError("scanner_signatures_stale");
  return engine;
}
export async function scanDocument(bytes: Buffer): Promise<ScanResult> {
  if (process.env.APP_ENV !== "local")
    throw new ScanError("scanner_environment_disabled");
  if (!bytes.length || bytes.length > 10485760)
    throw new ScanError("document_size_invalid");
  const engine = validateEngine(await command("VERSION"));
  const reply = await command("INSTREAM", bytes);
  if (reply === "stream: OK") return { status: "clean", engine };
  if (/^stream: [^\r\n]+ FOUND$/.test(reply))
    return { status: "blocked", engine };
  throw new ScanError("scanner_rejected_stream");
}
