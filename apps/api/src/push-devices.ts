import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ensure, one, rows, transaction, type DB } from "./db.ts";
import { audit } from "./events.ts";
export const deviceInput = z
  .object({
    installation_id: z.uuid(),
    installation_secret: z.string().regex(/^[a-f0-9]{64}$/),
    platform: z.enum(["ios", "android"]),
    token: z.string().min(20).max(4096),
    permission: z.literal("granted"),
    intent: z.enum(["enable", "refresh"]),
    revision: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.platform === "ios"
        ? /^[a-fA-F0-9]{32,512}$/.test(v.token)
        : /^[A-Za-z0-9_:.-]+$/.test(v.token),
    "Invalid native device token",
  );
type DeviceInput = z.infer<typeof deviceInput>;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export async function registerDevice(
  userId: string,
  sessionId: string,
  input: DeviceInput,
) {
  const v = deviceInput.parse(input),
    token = v.platform === "ios" ? v.token.toLowerCase() : v.token;
  return transaction(async (db) => {
    // Same profile -> session -> device order as closure, preventing stale writes.
    const profile = await one(
      db,
      "select account_state,verification_status,is_admin from public.profiles where id=$1 for update",
      [userId],
    );
    ensure(
      profile?.account_state === "active" &&
        profile.verification_status !== "suspended",
      403,
      "Account is unavailable.",
    );
    ensure(
      (
        await one(db, "select private.lock_device_session($1,$2) active", [
          sessionId,
          userId,
        ])
      ).active,
      401,
      "Sign in again to register this device.",
    );
    if (profile.is_admin) {
      const proof = await one(
        db,
        "select * from private.active_auth_session($1,$2)",
        [sessionId, userId],
      );
      ensure(
        proof?.aal === "aal2" && proof.factor_status === "verified",
        403,
        "Complete authenticator verification.",
      );
    }
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `installation:${v.installation_id}`,
    ]);
    const existing = await one(
      db,
      "select * from private.device_tokens where installation_id=$1 for update",
      [v.installation_id],
    );
    if (existing)
      ensure(
        existing.platform === v.platform &&
          timingSafeEqual(
            Buffer.from(existing.installation_hash, "hex"),
            Buffer.from(hash(v.installation_secret), "hex"),
          ),
        409,
        "Device registration could not be verified.",
      );
    if (v.intent === "refresh")
      ensure(
        existing?.enabled &&
          existing.user_id === userId &&
          existing.session_id === sessionId &&
          existing.revision === v.revision,
        409,
        "Device registration changed. Enable it again from notification settings.",
      );
    // Serialize competing tokens without allowing conflict-upsert ownership theft.
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `push:${token}`,
    ]);
    const conflict = await one(
      db,
      "select id from private.device_tokens where token=$1",
      [token],
    );
    ensure(
      !conflict || conflict.id === existing?.id,
      409,
      "Device registration could not be verified.",
    );
    if (!existing || !existing.enabled || existing.user_id !== userId) {
      const count = await one(
        db,
        "select count(*)::int n from private.device_tokens where user_id=$1 and enabled",
        [userId],
      );
      ensure(
        count.n < 20,
        409,
        "Turn off an existing device before adding another.",
      );
    }
    const d = existing
      ? await one(
          db,
          "update private.device_tokens set user_id=$2,token=$3,session_id=$4,enabled=true,permission='granted',revision=revision+1,updated_at=clock_timestamp(),expires_at=clock_timestamp()+interval '30 days' where id=$1 returning id,revision",
          [existing.id, userId, token, sessionId],
        )
      : await one(
          db,
          "insert into private.device_tokens(user_id,platform,token,installation_id,installation_hash,session_id,enabled,permission,expires_at) values($1,$2,$3,$4,$5,$6,true,'granted',clock_timestamp()+interval '30 days') returning id,revision",
          [
            userId,
            v.platform,
            token,
            v.installation_id,
            hash(v.installation_secret),
            sessionId,
          ],
        );
    if (
      !existing ||
      existing.user_id !== userId ||
      existing.token !== token ||
      !existing.enabled
    )
      await audit(db, userId, "device.registered", d.id);
    return { ...d, enabled: true, delivery_configured: false };
  });
}
export async function listDevices(db: DB, userId: string, sessionId: string) {
  return rows(
    db,
    `select id,platform,enabled,permission,revision,created_at,updated_at,expires_at,
 session_id=$2::uuid current_session,expires_at<=clock_timestamp() expired
 from private.device_tokens where user_id=$1 order by enabled desc,updated_at desc,id limit 100`,
    [userId, sessionId],
  );
}
export async function disableDevice(
  userId: string,
  id: string,
  revision: number,
) {
  return transaction(async (db) => {
    await db.query("select id from public.profiles where id=$1 for share", [
      userId,
    ]);
    const d = await one(
      db,
      "select * from private.device_tokens where id=$1 and user_id=$2 for update",
      [id, userId],
    );
    ensure(d, 404, "Device not found.");
    ensure(
      d.revision === revision,
      409,
      "This device changed. Refresh and try again.",
    );
    if (d.enabled) {
      await db.query(
        "update private.device_tokens set enabled=false,session_id=null,revision=revision+1,updated_at=clock_timestamp() where id=$1",
        [id],
      );
      await audit(db, userId, "device.disabled", id);
    }
    return { ok: true };
  });
}
