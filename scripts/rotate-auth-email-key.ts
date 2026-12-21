import { pool, transaction } from "../apps/api/src/db.ts";
import { prepareAuthEmailKey } from "../apps/api/src/auth-email-keys.ts";
import {
  activateAuthEmailKey,
  authEmailKeyInventory,
} from "../apps/api/src/auth-email-key-operations.ts";
const report = (value: unknown) => console.log(JSON.stringify(value));
try {
  if (process.env.PITCHSIDE_DB_CONTEXT !== "admin")
    throw Error("Administrative context required");
  const [action, keyId, expectedKeyId, ...extra] = process.argv.slice(2);
  if (
    extra.length ||
    !["prepare", "activate", "inspect"].includes(action) ||
    (action !== "activate" && (keyId || expectedKeyId)) ||
    (action === "activate" && (!keyId || !expectedKeyId))
  )
    throw Error("Invalid command");
  if (action === "prepare")
    report({
      ...(await prepareAuthEmailKey()),
      state: "prepared_not_active",
      next: "activate <prepared-key-id> <expected-current-key-id>",
    });
  else if (action === "inspect") report(await authEmailKeyInventory(pool));
  else
    report(
      await transaction(async (db) => {
        await db.query("set local lock_timeout='2s'");
        await db.query("set local statement_timeout='5s'");
        return activateAuthEmailKey(db, { keyId, expectedKeyId });
      }),
    );
} catch {
  console.error(
    "Auth email key operation failed. Inspect the local configuration; prepared and previous keys were retained. No key material is printed.",
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
