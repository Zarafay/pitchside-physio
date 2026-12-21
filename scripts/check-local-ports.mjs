import fs from "node:fs";
import net from "node:net";
const c = JSON.parse(fs.readFileSync("supabase/config.jsonc", "utf8"));
for (const port of [
  c.api.port,
  c.db.port,
  c.db.shadow_port,
  c.studio.port,
  c.local_smtp.port,
  c.local_smtp.smtp_port,
]) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", () =>
      reject(
        new Error(
          `Local port ${port} is already occupied. Choose an unused Pitchside port before starting this stack.`,
        ),
      ),
    );
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
      server.close(resolve),
    );
  });
}
console.log("Pitchside local service ports are available.");
