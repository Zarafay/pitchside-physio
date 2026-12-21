import { beforeAll, afterAll, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  authEmailKeyDirectory,
  prepareAuthEmailKey,
  loadAuthEmailPrivateKey,
} from "../apps/api/src/auth-email-keys.ts";
import {
  activateAuthEmailKey,
  authEmailKeyInventory,
} from "../apps/api/src/auth-email-key-operations.ts";
import {
  decryptAuthEmail,
  dispatchAuthEmail,
} from "../apps/api/src/auth-email.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
const runtime = runtimePool(),
  keys: string[] = [],
  users: string[] = [],
  captures = new Set<string>();
const directory = authEmailKeyDirectory(),
  temp = path.resolve(".local/auth-key-test-" + randomUUID());
let original: string, winner: string;
beforeAll(async () => {
  original = (
    await one(
      pool,
      "select key_id from private.auth_email_settings where singleton",
    )
  ).key_id;
  await fs.mkdir(temp, { mode: 0o700 });
  for (let i = 0; i < 2; i++) keys.push((await prepareAuthEmailKey()).keyId);
}, 30000);
afterAll(async () => {
  await transaction(async (db) => {
    const current = await one(
      db,
      "select key_id from private.auth_email_settings where singleton for update",
    );
    if (current.key_id !== original && !keys.includes(current.key_id))
      throw Error("Refusing to overwrite an unrelated key activation");
    await db.query(
      "update private.auth_email_settings set key_id=$1 where singleton",
      [original],
    );
    await db.query(
      "delete from private.auth_email_jobs where user_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from auth.users where id=any($1::uuid[])", [users]);
    await db.query(
      "delete from private.auth_email_key_rotations where new_key_id=any($1::uuid[])",
      [keys],
    );
    await db.query(
      "delete from private.auth_email_keys where id=any($1::uuid[])",
      [keys],
    );
  });
  for (const id of keys) await fs.unlink(path.join(directory, id + ".asc"));
  await fs.rm(temp, { recursive: true, force: true });
  await deleteLocalCaptures(captures);
  await runtime.end();
  await pool.end();
}, 30000);
const current = async () =>
  (
    await one(
      pool,
      "select key_id from private.auth_email_settings where singleton",
    )
  ).key_id;
async function enqueue(db: any) {
  const uid = randomUUID(),
    hash = createHash("sha256").update(uid).digest("hex");
  users.push(uid);
  const e = {
    user: { id: uid, email: "key-rotation-" + uid + "@example.test" },
    email_data: {
      email_action_type: "signup",
      token: "123456",
      token_hash: hash,
    },
  };
  await db.query(
    "insert into auth.users(id,email,aud,role) values($1,$2,'authenticated','authenticated')",
    [uid, e.user.email],
  );
  await db.query("select private.enqueue_auth_email($1)", [e]);
  await db.query("update auth.users set confirmation_token=$2 where id=$1", [
    uid,
    hash,
  ]);
  return await one(
    db,
    "update private.auth_email_jobs set provider_scope='key-rotation-offline' where user_id=$1 returning *",
    [uid],
  );
}
const claim = async (db: any, j: any) =>
  (
    await one(db, "select private.claim_auth_email($1,$2,$3) c", [
      j.provider,
      j.provider_scope,
      j.id,
    ])
  ).c;
it("prepares durable private files without registering or activating them", async () => {
  expect(await current()).toBe(original);
  for (const id of keys) {
    const stat = await fs.stat(path.join(directory, id + ".asc"));
    expect(stat.mode & 0o777).toBe(0o600);
    expect((await loadAuthEmailPrivateKey(id)).getAlgorithmInfo().bits).toBe(
      3072,
    );
    expect(
      await one(pool, "select id from private.auth_email_keys where id=$1", [
        id,
      ]),
    ).toBeUndefined();
  }
});
it("rejects path traversal, missing files, symlinks, hard links and public file permissions", async () => {
  await expect(loadAuthEmailPrivateKey("../../outside", temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  const id = randomUUID(),
    file = path.join(temp, id + ".asc"),
    target = path.join(directory, keys[0] + ".asc");
  await expect(loadAuthEmailPrivateKey(id, temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  await fs.symlink(target, file);
  await expect(loadAuthEmailPrivateKey(id, temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  await fs.unlink(file);
  // Link two disposable copies, never change the production key's inode/link count.
  const copy = path.join(temp, "copy.asc");
  await fs.copyFile(target, copy);
  await fs.chmod(copy, 0o600);
  await fs.link(copy, file);
  await expect(loadAuthEmailPrivateKey(id, temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  await fs.unlink(file);
  await fs.unlink(copy);
  await fs.copyFile(target, file);
  await fs.chmod(file, 0o644);
  await expect(loadAuthEmailPrivateKey(id, temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  await fs.unlink(file);
});
it("rejects oversized, corrupted and unsafe-directory key material with a fixed error", async () => {
  const id = randomUUID(),
    file = path.join(temp, id + ".asc");
  await fs.writeFile(file, Buffer.alloc(32769), { mode: 0o600 });
  await expect(loadAuthEmailPrivateKey(id, temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  await fs.writeFile(file, "PRIVATE CORRUPT MATERIAL");
  await expect(loadAuthEmailPrivateKey(id, temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  await fs.unlink(file);
  await fs.chmod(temp, 0o755);
  await expect(prepareAuthEmailKey(temp)).rejects.toThrow(
    "Auth email decryption key unavailable",
  );
  await fs.chmod(temp, 0o700);
  const link = temp + "-link";
  await fs.symlink(temp, link);
  try {
    await expect(prepareAuthEmailKey(link)).rejects.toThrow(
      "Auth email decryption key unavailable",
    );
  } finally {
    await fs.unlink(link);
  }
});
it("rolls settings, public registration and receipt back together while retaining the prepared file", async () => {
  await expect(
    transaction(async (db) => {
      await activateAuthEmailKey(db, {
        keyId: keys[0],
        expectedKeyId: original,
      });
      throw Error("Synthetic transaction rollback");
    }),
  ).rejects.toThrow("Synthetic transaction rollback");
  expect(await current()).toBe(original);
  expect(
    await one(
      pool,
      "select new_key_id from private.auth_email_key_rotations where new_key_id=$1",
      [keys[0]],
    ),
  ).toBeUndefined();
  expect(
    await one(pool, "select id from private.auth_email_keys where id=$1", [
      keys[0],
    ]),
  ).toBeUndefined();
  expect(await loadAuthEmailPrivateKey(keys[0])).toBeTruthy();
});
it("preserves old pending ciphertext across a rotation and binds new handoffs to the new key", async () => {
  const db = await pool.connect();
  await db.query("begin");
  try {
    const before = await enqueue(db);
    expect(before.key_id).toBe(original);
    await activateAuthEmailKey(db, { keyId: keys[0], expectedKeyId: original });
    const after = await enqueue(db);
    expect(after.key_id).toBe(keys[0]);
    for (const j of [before, after]) {
      const c = await claim(db, j);
      const mail = await decryptAuthEmail(c, c.deliveries[0]);
      expect(mail.subject).toContain("Verify");
      expect(mail.to).toContain(j.user_id);
    }
    const inventory = await authEmailKeyInventory(db);
    expect(inventory.find((x) => x.id === original)).toMatchObject({
      active: false,
      encrypted_deliveries: 1,
    });
    expect(inventory.find((x) => x.id === keys[0])).toMatchObject({
      active: true,
      encrypted_deliveries: 1,
    });
  } finally {
    await db.query("rollback");
    db.release();
  }
});
it("denies runtime/browser/Auth reads and activation and does not expose private bytes in inventory", async () => {
  await expect(
    activateAuthEmailKey(runtime, { keyId: keys[0], expectedKeyId: original }),
  ).rejects.toMatchObject({ code: "42501" });
  const grants = await rows(
    pool,
    "select r,has_table_privilege(r,'private.auth_email_key_rotations','SELECT') r,has_table_privilege(r,'private.auth_email_key_rotations','INSERT') w from unnest(array['anon','authenticated','supabase_auth_admin','pitchside_api']) r",
  );
  expect(grants.every((x) => !x.r && !x.w)).toBe(true);
  const inv = JSON.stringify(await authEmailKeyInventory(pool));
  expect(inv).not.toMatch(/BEGIN PGP|public_key|privateKey|ciphertext|token/);
});
it("two concurrent activations from one expected key produce exactly one winner", async () => {
  const old = await transaction((db) => enqueue(db));
  const results = await Promise.allSettled(
    keys.map((keyId) =>
      transaction((db) =>
        activateAuthEmailKey(db, { keyId, expectedKeyId: original }),
      ),
    ),
  );
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((x) => x.status === "rejected")).toHaveLength(1);
  winner = await current();
  expect(keys).toContain(winner);
  expect(
    await rows(
      pool,
      "select * from private.auth_email_key_rotations where new_key_id=any($1::uuid[])",
      [keys],
    ),
  ).toHaveLength(1);
  const fresh = await transaction((db) => enqueue(db));
  expect(fresh.key_id).toBe(winner);
  expect(old.key_id).toBe(original);
  const calls: string[] = [];
  for (const j of [old, fresh]) {
    expect(
      await dispatchAuthEmail(
        {
          kind: "mailpit",
          scope: "key-rotation-offline",
          send: async (mail) => {
            calls.push(String(mail.to));
            return { messageId: "local-key-" + j.id };
          },
        },
        j.id,
      ),
    ).toBe("processed");
    const state = await one(
      pool,
      "select status,ciphertext from private.auth_email_deliveries where job_id=$1",
      [j.id],
    );
    expect(state).toMatchObject({ status: "accepted", ciphertext: null });
  }
  expect(calls).toHaveLength(2);
});
it("replays the winning activation without another receipt and rejects stale retry or reactivation", async () => {
  expect(
    await transaction((db) =>
      activateAuthEmailKey(db, { keyId: winner, expectedKeyId: original }),
    ),
  ).toMatchObject({ replayed: true, keyId: winner });
  const loser = keys.find((x) => x !== winner)!;
  await expect(
    transaction((db) =>
      activateAuthEmailKey(db, { keyId: loser, expectedKeyId: original }),
    ),
  ).rejects.toThrow("key changed");
  await expect(
    transaction((db) =>
      activateAuthEmailKey(db, { keyId: original, expectedKeyId: winner }),
    ),
  ).rejects.toThrow("already registered");
  expect(await current()).toBe(winner);
  await expect(
    pool.query(
      "update private.auth_email_key_rotations set created_at=clock_timestamp() where new_key_id=$1",
      [winner],
    ),
  ).rejects.toThrow("cannot be rewritten");
});
it("delivers and verifies an actual Supabase signup using the newly active key and restricted worker", async () => {
  const tag = randomUUID(),
    email = "key-live-" + tag + "@example.test",
    client = createAuthClient();
  const result = await client.auth.signUp({
    email,
    password: "KeyRotationLocal!2026",
  });
  expect(result.error).toBeNull();
  const uid = result.data.user!.id;
  users.push(uid);
  let full: any;
  await expect
    .poll(
      async () => {
        const data = await fetch(
          "http://127.0.0.1:55424/api/v1/search?" +
            new URLSearchParams({ query: tag, limit: "100" }),
        ).then((r) => r.json());
        for (const m of data.messages) {
          captures.add(m.ID);
          if (m.To.some((r: any) => r.Address === email))
            full = await fetch(
              "http://127.0.0.1:55424/api/v1/message/" + m.ID,
            ).then((r) => r.json());
        }
        return !!full;
      },
      { timeout: 15000, interval: 100 },
    )
    .toBe(true);
  const code = full.HTML.match(
    /data-verification-code[^>]*>\s*(\d{6})\s*</,
  )?.[1];
  expect(code).toBeTruthy();
  expect(
    (await client.auth.verifyOtp({ email, token: code, type: "signup" })).error,
  ).toBeNull();
  const j = await one(
    pool,
    "select j.key_id,d.status,d.ciphertext from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id where j.user_id=$1",
    [uid],
  );
  expect(j).toMatchObject({
    key_id: winner,
    status: "accepted",
    ciphertext: null,
  });
}, 20000);

it("rotation changes only the key and leaves a disabled handoff disabled", async () => {
  const pending = keys.find((x) => x !== winner)!;
  const db = await pool.connect();
  await db.query("begin");
  try {
    await db.query(
      "update private.auth_email_settings set enabled=false,ttl_seconds=60 where singleton",
    );
    const before = await one(
      db,
      "select * from private.auth_email_settings where singleton",
    );
    await activateAuthEmailKey(db, { keyId: pending, expectedKeyId: winner });
    const after = await one(
      db,
      "select * from private.auth_email_settings where singleton",
    );
    expect(after).toEqual({ ...before, key_id: pending });
  } finally {
    await db.query("rollback");
    db.release();
  }
});
it("a prepared key does not activate when the current private key is unavailable", async () => {
  const pending = keys.find((x) => x !== winner)!;
  await fs.copyFile(
    path.join(directory, pending + ".asc"),
    path.join(temp, pending + ".asc"),
  );
  await fs.chmod(path.join(temp, pending + ".asc"), 0o600);
  await expect(
    transaction((db) =>
      activateAuthEmailKey(db, { keyId: pending, expectedKeyId: winner }, temp),
    ),
  ).rejects.toThrow("Auth email decryption key unavailable");
  expect(await current()).toBe(winner);
  expect(
    await one(pool, "select id from private.auth_email_keys where id=$1", [
      pending,
    ]),
  ).toBeUndefined();
});

it("a wrong valid private key is retryable and cannot erase the queued ciphertext", async () => {
  const j = await transaction((db) => enqueue(db));
  await fs.copyFile(
    path.join(directory, original + ".asc"),
    path.join(temp, winner + ".asc"),
  );
  await fs.chmod(path.join(temp, winner + ".asc"), 0o600);
  const prior = process.env.AUTH_EMAIL_KEY_DIR;
  process.env.AUTH_EMAIL_KEY_DIR = temp;
  let sends = 0;
  const transport = {
    kind: "mailpit" as const,
    scope: "key-rotation-offline",
    send: async () => {
      sends++;
      return { messageId: "key-binding-offline" };
    },
  };
  try {
    await expect(dispatchAuthEmail(transport, j.id)).rejects.toThrow(
      "Auth email decryption key unavailable",
    );
  } finally {
    if (prior === undefined) delete process.env.AUTH_EMAIL_KEY_DIR;
    else process.env.AUTH_EMAIL_KEY_DIR = prior;
  }
  const state = await one(
    pool,
    "select status,error_code,ciphertext,send_started_at from private.auth_email_deliveries where job_id=$1",
    [j.id],
  );
  expect(sends).toBe(0);
  expect(state).toMatchObject({
    status: "queued",
    error_code: "preflight",
    send_started_at: null,
  });
  expect(state.ciphertext).toBeTruthy();
  await pool.query(
    "update private.auth_email_jobs set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",
    [j.id],
  );
  expect(await dispatchAuthEmail(transport, j.id)).toBe("processed");
  expect(sends).toBe(1);
});
