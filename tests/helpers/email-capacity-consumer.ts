import { pool, requireRuntimeDatabaseContext } from "../../apps/api/src/db.ts";
import { reserveNotificationEmailCapacity } from "../../apps/api/src/email-capacity.ts";
requireRuntimeDatabaseContext();
try {
  const attempts = JSON.parse(process.argv[2]);
  const hold = process.argv[3];
  if (hold === "uncommitted") {
    const db = await pool.connect();
    await db.query("begin");
    const result = await reserveNotificationEmailCapacity(db, attempts[0]);
    process.stdout.write(JSON.stringify([result]));
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  const results = [];
  for (const attempt of attempts)
    results.push(await reserveNotificationEmailCapacity(pool, attempt));
  process.stdout.write(JSON.stringify(results));
  if (hold === "committed") {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
} finally {
  await pool.end();
}
