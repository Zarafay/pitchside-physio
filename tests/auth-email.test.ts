import { afterAll, expect, it, vi } from "vitest";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import {
  decryptAuthEmail,
  dispatchAuthEmail,
} from "../apps/api/src/auth-email.ts";
import { EmailTransportError } from "../apps/api/src/email-transport.ts";

const users: string[] = [],
  accounts: string[] = [];
afterAll(async () => {
  await pool.query(
    "delete from private.auth_email_jobs where user_id=any($1::uuid[])",
    [users],
  );
  await pool.query(
    "delete from private.email_capacity_admissions where account_id=any($1::text[])",
    [accounts],
  );
  await pool.query(
    "delete from private.email_capacity_limits where account_id=any($1::text[])",
    [accounts],
  );
  await pool.query("delete from auth.users where id=any($1::uuid[])", [users]);
  await pool.end();
});
function event(action = "signup", user = randomUUID()) {
  users.push(user);
  return {
    user: {
      id: user,
      email: `auth-old-${user}@example.test`,
      new_email: `auth-new-${user}@example.test`,
    },
    email_data: {
      email_action_type: action,
      site_url: "http://localhost:3008",
      redirect_to: "http://localhost:3008/auth/callback",
      token: "123456",
      token_new: "654321",
      token_hash: createHash("sha256")
        .update(user + "current")
        .digest("hex"),
      token_hash_new: createHash("sha256")
        .update(user + "other")
        .digest("hex"),
    },
  };
}
async function enqueue(e = event()) {
  await transaction(async (db) => {
    await db.query(
      "insert into auth.users(id,email,aud,role) values($1,$2,'authenticated','authenticated') on conflict(id) do nothing",
      [e.user.id, e.user.email],
    );
    await db.query("select private.enqueue_auth_email($1)", [e]);
    await db.query(
      `update auth.users set confirmation_token=$2,recovery_token=$2,reauthentication_token=$3,email_change=$4,email_change_token_current=$5,email_change_token_new=$2 where id=$1`,
      [
        e.user.id,
        e.email_data.token_hash || "",
        e.email_data.token_hash ||
          createHash("sha224")
            .update(e.user.email + e.email_data.token)
            .digest("hex"),
        e.user.new_email,
        e.email_data.token_hash_new,
      ],
    );
    await db.query(
      "update private.auth_email_jobs set provider_scope='auth-offline-test' where user_id=$1",
      [e.user.id],
    );
  });
  return (await one(
    pool,
    "select * from private.auth_email_jobs where user_id=$1 order by created_at desc limit 1",
    [e.user.id],
  ))!;
}
const state = async (id: string) =>
  (
    await pool.query(
      "select * from private.auth_email_deliveries where job_id=$1 order by ordinal",
      [id],
    )
  ).rows;
const claim = async (j: any) =>
  (await one(pool, "select private.claim_auth_email($1,$2,$3) c", [
    j.provider,
    j.provider_scope,
    j.id,
  ]))!.c;
const start = async (c: any) =>
  (await one(pool, "select private.start_auth_email($1,$2) r", [
    c.id,
    c.claim_token,
  ]))!.r;
const due = (id: string) =>
  pool.query(
    "update private.auth_email_jobs set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",
    [id],
  );
async function ses(action = "signup", capacity = 10) {
  const j = await enqueue(event(action)),
    account = String(randomInt(100000000000, 999999999999));
  accounts.push(account);
  await pool.query(
    `insert into private.email_capacity_limits(account_id,region,enabled,max_per_second,max_per_day,auth_reserved_second,essential_reserved_second,auth_reserved_day,essential_reserved_day,observed_max_second,observed_max_day,observed_sent_day,observed_at,valid_until)
    values($1,'eu-west-1',true,1000,$2,0,0,0,0,1000,$2,0,clock_timestamp(),clock_timestamp()+interval '10 minutes')`,
    [account, capacity],
  );
  const scope = JSON.stringify([
    "eu-west-1",
    account,
    "auth-offline",
    "pitchsidephysio.ie",
  ]);
  await pool.query(
    "update private.auth_email_jobs set provider='ses',provider_scope=$2 where id=$1",
    [j.id, scope],
  );
  return { ...j, provider: "ses", provider_scope: scope, account };
}
const charges = async (account: string) =>
  Number(
    (await one(
      pool,
      "select count(*) n from private.email_capacity_admissions where account_id=$1",
      [account],
    ))!.n,
  );

it("limits enqueue to Auth, and denies raw writes and browser dispatch", async () => {
  for (const role of ["pitchside_api", "anon", "authenticated"]) {
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("select private.enqueue_auth_email($1)", [event()]);
      }),
    ).rejects.toMatchObject({ code: "42501" });
  }
  for (const role of ["pitchside_api", "anon", "authenticated"]) {
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("delete from private.auth_email_jobs where false");
      }),
    ).rejects.toMatchObject({ code: "42501" });
  }
  for (const role of ["supabase_auth_admin", "anon", "authenticated"]) {
    expect(
      (await one(
        pool,
        "select has_function_privilege($1,'private.claim_auth_email(text,text,uuid)','EXECUTE') allowed",
        [role],
      ))!.allowed,
    ).toBe(false);
  }
  expect(
    (await one(
      pool,
      "select has_function_privilege('supabase_auth_admin','private.enqueue_auth_email(jsonb)','EXECUTE') allowed",
    ))!.allowed,
  ).toBe(true);
  expect(
    (await one(
      pool,
      "select has_table_privilege('supabase_auth_admin','private.auth_email_jobs','INSERT,UPDATE,DELETE') allowed",
    ))!.allowed,
  ).toBe(false);
});
it("rolls the handoff back with its Auth transaction", async () => {
  const e = event();
  await expect(
    transaction(async (db) => {
      await db.query("select private.enqueue_auth_email($1)", [e]);
      throw Error("synthetic rollback");
    }),
  ).rejects.toThrow("synthetic rollback");
  expect(
    (await one(
      pool,
      "select count(*) n from private.auth_email_jobs where user_id=$1",
      [e.user.id],
    ))!.n,
  ).toBe("0");
});
it("encrypts recipient and code, decrypts bound payload and rejects changed metadata", async () => {
  const j = await enqueue(),
    c = await claim(j),
    d = (await state(j.id))[0];
  expect(d.ciphertext.includes(Buffer.from("123456"))).toBe(false);
  expect(
    d.ciphertext.includes(Buffer.from(`auth-old-${j.user_id}@example.test`)),
  ).toBe(false);
  const mail = await decryptAuthEmail(c, c.deliveries[0]);
  expect(mail.to).toBe(`auth-old-${j.user_id}@example.test`);
  expect(mail.html).toContain("data-verification-code>123456");
  await expect(
    decryptAuthEmail({ ...c, user_id: randomUUID() }, c.deliveries[0]),
  ).rejects.toThrow("binding mismatch");
});
it("deduplicates exact replay and supersedes only unsent older codes", async () => {
  const e = event(),
    a = await enqueue(e);
  await enqueue(e);
  expect(
    (await one(
      pool,
      "select count(*) n from private.auth_email_jobs where user_id=$1",
      [e.user.id],
    ))!.n,
  ).toBe("1");
  const c = await claim(a);
  e.email_data.token = "234567";
  await enqueue(e);
  expect((await state(a.id))[0]).toMatchObject({
    status: "superseded",
    ciphertext: null,
  });
  expect(await start(c)).toEqual({ outcome: "invalid" });
});
it("keeps secure email-change codes bound to the correct two addresses", async () => {
  const j = await enqueue(event("email_change")),
    c = await claim(j);
  const mails = await Promise.all(
    c.deliveries.map((d: any) => decryptAuthEmail(c, d)),
  );
  expect(mails.map((m) => m.to)).toEqual([
    `auth-old-${j.user_id}@example.test`,
    `auth-new-${j.user_id}@example.test`,
  ]);
  expect(mails[0].html).toContain("data-email-change-code>123456");
  expect(mails[1].html).toContain("data-email-change-code>654321");
});
it("supports token-only reauthentication and rejects unsupported actions", async () => {
  const e = event("reauthentication");
  delete (e.email_data as any).token_hash;
  const j = await enqueue(e),
    c = await claim(j);
  expect((await decryptAuthEmail(c, c.deliveries[0])).subject).toContain(
    "identity",
  );
  await expect(enqueue(event("password_changed_notification"))).rejects.toThrow(
    "Invalid Auth email handoff",
  );
});
it("rolls back the first quota charge if the second recipient cannot fit", async () => {
  const j = await ses("email_change", 1),
    send = vi.fn(async () => ({ messageId: "offline-auth" }));
  expect(
    await dispatchAuthEmail(
      { kind: "ses", scope: j.provider_scope, send },
      j.id,
    ),
  ).toBe("deferred");
  expect(send).not.toHaveBeenCalled();
  expect(await charges(j.account)).toBe(0);
  expect(
    (await state(j.id)).map((d) => ({
      status: d.status,
      attempts: d.attempts,
      started: d.send_started_at,
    })),
  ).toEqual([
    { status: "queued", attempts: 0, started: null },
    { status: "queued", attempts: 0, started: null },
  ]);
});
it("commits both Auth charges before either provider call and dispatches once", async () => {
  const j = await ses("email_change");
  const send = vi.fn(async () => {
    expect(await charges(j.account)).toBe(2);
    expect((await state(j.id)).every((d) => d.send_started_at)).toBe(true);
    return { messageId: `offline-auth-${randomUUID()}` };
  });
  await Promise.all([
    dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id),
    dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id),
  ]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(
    (await state(j.id)).every(
      (d) => d.status === "accepted" && d.ciphertext === null,
    ),
  ).toBe(true);
});
it("retries only the explicitly rejected member, preserving the accepted member", async () => {
  const j = await ses("email_change");
  let reject = true;
  const send = vi.fn(async (mail: any) => {
    if (mail.to === `auth-new-${j.user_id}@example.test` && reject)
      throw new EmailTransportError("retryable");
    return { messageId: `offline-member-${randomUUID()}` };
  });
  await dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id);
  expect((await state(j.id)).map((d) => d.status)).toEqual([
    "accepted",
    "queued",
  ]);
  reject = false;
  await due(j.id);
  await dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id);
  expect(send.mock.calls.map((c) => c[0].to)).toEqual([
    `auth-old-${j.user_id}@example.test`,
    `auth-new-${j.user_id}@example.test`,
    `auth-new-${j.user_id}@example.test`,
  ]);
  expect(await charges(j.account)).toBe(3);
});
it("never automatically resends after uncertain acceptance", async () => {
  const j = await ses(),
    send = vi.fn(async () => {
      throw new Error("synthetic network uncertainty");
    });
  await dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id);
  await due(j.id);
  expect(
    await dispatchAuthEmail(
      { kind: "ses", scope: j.provider_scope, send },
      j.id,
    ),
  ).toBe("idle");
  expect((await state(j.id))[0]).toMatchObject({
    status: "ambiguous",
    ciphertext: null,
    error_code: "acceptance_uncertain",
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(await charges(j.account)).toBe(1);
});
it("recovers abandoned pre-send leases but holds abandoned started sends", async () => {
  const j = await ses(),
    c = await claim(j);
  await pool.query(
    "update private.auth_email_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [j.id],
  );
  await pool.query("select private.maintain_auth_email()");
  expect((await state(j.id))[0].status).toBe("queued");
  await due(j.id);
  const next = await claim(j);
  expect(next.claim_token).not.toBe(c.claim_token);
  expect(await start(c)).toEqual({ outcome: "invalid" });
  await start(next);
  await pool.query(
    "update private.auth_email_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [j.id],
  );
  await pool.query("select private.maintain_auth_email()");
  expect((await state(j.id))[0]).toMatchObject({
    status: "ambiguous",
    ciphertext: null,
  });
});
it("purges expired OTP ciphertext without sending", async () => {
  const j = await enqueue();
  await pool.query(
    "update private.auth_email_jobs set created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' where id=$1",
    [j.id],
  );
  await pool.query("select private.maintain_auth_email()");
  expect((await state(j.id))[0]).toMatchObject({
    status: "expired",
    ciphertext: null,
  });
  expect(await claim(j)).toBeNull();
});
it("does not charge for provider preflight failures", async () => {
  const j = await ses(),
    send = vi.fn(async () => ({ messageId: "unused" }));
  expect(
    await dispatchAuthEmail(
      {
        kind: "ses",
        scope: j.provider_scope,
        send,
        prepare: async () => {
          throw Error("synthetic credentials unavailable");
        },
      },
      j.id,
    ),
  ).toBe("retry");
  expect(send).not.toHaveBeenCalled();
  expect(await charges(j.account)).toBe(0);
  expect((await state(j.id))[0]).toMatchObject({
    status: "queued",
    error_code: "preflight",
  });
});

it("surfaces missing key as an operational failure and preserves retryable ciphertext", async () => {
  const j = await ses(),
    send = vi.fn(async () => ({ messageId: "unused" }));
  const previous = process.env.AUTH_EMAIL_KEY_DIR;
  process.env.AUTH_EMAIL_KEY_DIR = `.local/missing-auth-key-${randomUUID()}`;
  try {
    await expect(
      dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id),
    ).rejects.toThrow("Auth email decryption key unavailable");
    expect((await state(j.id))[0]).toMatchObject({
      status: "queued",
      error_code: "preflight",
    });
    expect((await state(j.id))[0].ciphertext).not.toBeNull();
    expect(await charges(j.account)).toBe(0);
    expect(send).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env.AUTH_EMAIL_KEY_DIR;
    else process.env.AUTH_EMAIL_KEY_DIR = previous;
  }
  await due(j.id);
  await dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id);
  expect(send).toHaveBeenCalledTimes(1);
});

it("rejects corrupted ciphertext before provider IO or quota charging", async () => {
  const j = await ses(),
    send = vi.fn(async () => ({ messageId: "unused" }));
  await pool.query(
    "update private.auth_email_deliveries set ciphertext=$2 where job_id=$1",
    [j.id, Buffer.alloc(150)],
  );
  expect(
    await dispatchAuthEmail(
      { kind: "ses", scope: j.provider_scope, send },
      j.id,
    ),
  ).toBe("held");
  expect((await state(j.id))[0]).toMatchObject({
    status: "failed",
    ciphertext: null,
    error_code: "invalid_payload",
  });
  expect(await charges(j.account)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("supersedes queued retries even when the rejected attempt already had a send boundary", async () => {
  const e = event(),
    j = await enqueue(e);
  await dispatchAuthEmail(
    {
      kind: "mailpit",
      scope: j.provider_scope,
      send: async () => {
        throw new EmailTransportError("retryable");
      },
    },
    j.id,
  );
  expect((await state(j.id))[0]).toMatchObject({ status: "queued" });
  expect((await state(j.id))[0].send_started_at).not.toBeNull();
  e.email_data.token = "345678";
  await enqueue(e);
  expect((await state(j.id))[0]).toMatchObject({
    status: "superseded",
    ciphertext: null,
  });
});

it("ignores unused provider site metadata and rejects an external recovery redirect before sending", async () => {
  const e = event("recovery");
  e.email_data.site_url = "https://provider-metadata.example.test";
  e.email_data.redirect_to = "https://untrusted.example.test/reset";
  const j = await enqueue(e),
    send = vi.fn(async () => ({ messageId: "unused" }));
  expect(
    await dispatchAuthEmail(
      { kind: "mailpit", scope: j.provider_scope, send },
      j.id,
    ),
  ).toBe("held");
  expect(send).not.toHaveBeenCalled();
  expect((await state(j.id))[0].error_code).toBe("invalid_payload");
});

it("dispatches SES-bound Auth mail from the actual restricted database process", async () => {
  const j = await ses();
  const env = { ...process.env, PITCHSIDE_DB_CONTEXT: "runtime" };
  delete (env as NodeJS.ProcessEnv).DATABASE_URL;
  const script = `
    import {pool,one} from './apps/api/src/db.ts';
    import {dispatchAuthEmail} from './apps/api/src/auth-email.ts';
    try {
      const role=(await one(pool,'select current_user name')).name;
      let calls=0;
      const result=await dispatchAuthEmail({kind:'ses',scope:process.argv[2],send:async()=>{calls++;return {messageId:'offline-restricted-auth'};}},process.argv[1]);
      console.log(JSON.stringify({role,result,calls}));
    } finally {await pool.end();}
  `;
  const child = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      script,
      j.id,
      j.provider_scope,
    ],
    { env, timeout: 10000 },
  );
  expect(JSON.parse(child.stdout.trim())).toEqual({
    role: "pitchside_api",
    result: "processed",
    calls: 1,
  });
  expect((await state(j.id))[0]).toMatchObject({
    status: "accepted",
    ciphertext: null,
  });
  expect(await charges(j.account)).toBe(1);
});

it.each(["ban", "soft-delete", "delete"] as const)(
  "suppresses pending mail when Auth account changes: %s",
  async (kind) => {
    const j = await ses(),
      send = vi.fn(async () => ({ messageId: "unused" }));
    const sql =
      kind === "ban"
        ? "update auth.users set banned_until=clock_timestamp()+interval '1 day' where id=$1"
        : kind === "soft-delete"
          ? "update auth.users set deleted_at=clock_timestamp() where id=$1"
          : "delete from auth.users where id=$1";
    await pool.query(sql, [j.user_id]);
    expect((await state(j.id))[0]).toMatchObject({
      status: "suppressed",
      ciphertext: null,
      binding_digest: null,
      invalidated_reason: "account_unavailable",
    });
    expect(
      await dispatchAuthEmail(
        { kind: "ses", scope: j.provider_scope, send },
        j.id,
      ),
    ).toBe("idle");
    expect(send).not.toHaveBeenCalled();
    expect(await charges(j.account)).toBe(0);
  },
);

it.each(["suspended", "closing", "closed"] as const)(
  "suppresses mail when profile access changes: %s",
  async (kind) => {
    const j = await ses();
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Synthetic Auth fencing','Club organiser')",
      [j.user_id, `auth-old-${j.user_id}@example.test`],
    );
    await pool.query(
      kind === "suspended"
        ? "update public.profiles set verification_status='suspended' where id=$1"
        : "update public.profiles set account_state=$2 where id=$1",
      kind === "suspended" ? [j.user_id] : [j.user_id, kind],
    );
    expect((await state(j.id))[0]).toMatchObject({
      status: "suppressed",
      ciphertext: null,
      invalidated_reason: "account_unavailable",
    });
  },
);

it("fences a token replacement after decryption and provider preparation", async () => {
  const j = await ses("recovery"),
    send = vi.fn(async () => ({ messageId: "unused" }));
  await dispatchAuthEmail(
    {
      kind: "ses",
      scope: j.provider_scope,
      send,
      prepare: async () => {
        await pool.query(
          "update auth.users set recovery_token='' where id=$1",
          [j.user_id],
        );
      },
    },
    j.id,
  );
  expect(send).not.toHaveBeenCalled();
  expect(await charges(j.account)).toBe(0);
  expect((await state(j.id))[0]).toMatchObject({
    status: "suppressed",
    invalidated_reason: "credential_changed",
    ciphertext: null,
  });
});

it("rechecks shared recovery/magic-link token state across different actions", async () => {
  const first = event("recovery"),
    a = await enqueue(first),
    next = event("magiclink", first.user.id);
  next.email_data.token_hash = createHash("sha256")
    .update(randomUUID())
    .digest("hex");
  const b = await enqueue(next);
  expect((await state(a.id))[0]).toMatchObject({
    status: "suppressed",
    ciphertext: null,
    invalidated_reason: "credential_changed",
  });
  const send = vi.fn(async () => ({ messageId: "offline-current-credential" }));
  await dispatchAuthEmail(
    { kind: "mailpit", scope: b.provider_scope, send },
    b.id,
  );
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([0, 1])(
  "does not send a member consumed during preparation (ordinal %s)",
  async (ordinal) => {
    const j = await ses("email_change"),
      send = vi.fn(async (_mail: any) => ({ messageId: "offline-remaining" }));
    let changed = false;
    await dispatchAuthEmail(
      {
        kind: "ses",
        scope: j.provider_scope,
        send,
        prepare: async () => {
          if (changed) return;
          changed = true;
          await pool.query(
            ordinal === 0
              ? "update auth.users set email_change_token_current='' where id=$1"
              : "update auth.users set email_change_token_new='' where id=$1",
            [j.user_id],
          );
        },
      },
      j.id,
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].to).toBe(
      `auth-${ordinal === 0 ? "new" : "old"}-${j.user_id}@example.test`,
    );
    expect((await state(j.id)).map((d) => d.status)).toEqual(
      ordinal === 0 ? ["suppressed", "accepted"] : ["accepted", "suppressed"],
    );
    expect(await charges(j.account)).toBe(1);
  },
);

it.each(["accepted", "retryable", "ambiguous"] as const)(
  "records %s after a started send is invalidated without requeueing it",
  async (outcome) => {
    const j = await ses(),
      send = vi.fn(async () => {
        await pool.query(
          "update auth.users set banned_until=clock_timestamp()+interval '1 day' where id=$1",
          [j.user_id],
        );
        const d = (await state(j.id))[0];
        expect(d).toMatchObject({
          status: "sending",
          ciphertext: null,
          invalidated_reason: "account_unavailable",
        });
        if (outcome !== "accepted") throw new EmailTransportError(outcome);
        return { messageId: "offline-accepted-before-closure" };
      });
    await dispatchAuthEmail(
      { kind: "ses", scope: j.provider_scope, send },
      j.id,
    );
    await due(j.id);
    expect((await state(j.id))[0]).toMatchObject({
      status: outcome === "retryable" ? "suppressed" : outcome,
      invalidated_reason: "account_unavailable",
      ciphertext: null,
    });
    expect(
      await dispatchAuthEmail(
        { kind: "ses", scope: j.provider_scope, send },
        j.id,
      ),
    ).toBe("idle");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await charges(j.account)).toBe(1);
  },
);

it("does not invalidate mail for a rolled-back account change", async () => {
  const j = await ses();
  await expect(
    transaction(async (db) => {
      await db.query(
        "update auth.users set banned_until=clock_timestamp()+interval '1 day' where id=$1",
        [j.user_id],
      );
      await db.query("set constraints all immediate");
      expect(
        (await one(
          db,
          "select status from private.auth_email_deliveries where job_id=$1",
          [j.id],
        ))!.status,
      ).toBe("suppressed");
      throw Error("synthetic rollback");
    }),
  ).rejects.toThrow("synthetic rollback");
  const send = vi.fn(async () => ({ messageId: "offline-after-rollback" }));
  await dispatchAuthEmail({ kind: "ses", scope: j.provider_scope, send }, j.id);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([null, "synthetic-prior-password-hash"])(
  "invalidates pending mail on password change from %s",
  async (prior) => {
    const e = event("magiclink");
    await pool.query(
      "insert into auth.users(id,email,aud,role,encrypted_password) values($1,$2,'authenticated','authenticated',$3)",
      [e.user.id, e.user.email, prior],
    );
    const j = await enqueue(e);
    await pool.query(
      "update auth.users set encrypted_password='synthetic-replacement-password-hash' where id=$1",
      [j.user_id],
    );
    expect((await state(j.id))[0]).toMatchObject({
      status: "suppressed",
      ciphertext: null,
      binding_digest: null,
      invalidated_reason: "credential_changed",
    });
  },
);

it("keeps credential lookup and invalidation helpers unavailable to application, Auth and browser callers", async () => {
  for (const role of [
    "pitchside_api",
    "supabase_auth_admin",
    "anon",
    "authenticated",
  ]) {
    for (const fn of [
      "private.auth_email_block_reason(private.auth_email_jobs,private.auth_email_deliveries)",
      "private.reconcile_auth_email_job(uuid,text)",
      "private.invalidate_auth_email_subject()",
    ]) {
      expect(
        (await one(
          pool,
          "select has_function_privilege($1,$2,'EXECUTE') allowed",
          [role, fn],
        ))!.allowed,
      ).toBe(false);
    }
  }
});

async function waitBlocked(waiter: number, blocker: number) {
  for (let i = 0; i < 100; i++) {
    if (
      (await one(pool, "select $2=any(pg_blocking_pids($1)) blocked", [
        waiter,
        blocker,
      ]))!.blocked
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error("Expected Auth fencing database wait was not observed");
}
it("an account-change transaction that owns the queue lock fences a waiting sender", async () => {
  const j = await ses(),
    c = await claim(j),
    closer = await pool.connect(),
    sender = await pool.connect();
  let pending: Promise<any> | undefined;
  try {
    const a = (await closer.query("select pg_backend_pid() pid")).rows[0].pid,
      b = (await sender.query("select pg_backend_pid() pid")).rows[0].pid;
    await closer.query("begin");
    await closer.query(
      "update auth.users set banned_until=clock_timestamp()+interval '1 day' where id=$1",
      [j.user_id],
    );
    await closer.query("set constraints all immediate");
    pending = sender.query("select private.start_auth_email($1,$2) r", [
      c.id,
      c.claim_token,
    ]);
    await waitBlocked(b, a);
    await closer.query("commit");
    expect((await pending).rows[0].r.outcome).toBe("invalid");
    expect(await charges(j.account)).toBe(0);
  } finally {
    await closer.query("rollback");
    await pending?.catch(() => {});
    closer.release();
    sender.release();
  }
});
it.each(["commit", "rollback"] as const)(
  "serializes a send-boundary %s against deferred account invalidation",
  async (end) => {
    const j = await ses(),
      c = await claim(j),
      sender = await pool.connect(),
      closer = await pool.connect();
    let pending: Promise<any> | undefined;
    try {
      const a = (await sender.query("select pg_backend_pid() pid")).rows[0].pid,
        b = (await closer.query("select pg_backend_pid() pid")).rows[0].pid;
      await sender.query("begin");
      expect(
        (
          await sender.query("select private.start_auth_email($1,$2) r", [
            c.id,
            c.claim_token,
          ])
        ).rows[0].r.outcome,
      ).toBe("started");
      await closer.query("begin");
      await closer.query(
        "update auth.users set banned_until=clock_timestamp()+interval '1 day' where id=$1",
        [j.user_id],
      );
      pending = closer.query("commit");
      await waitBlocked(b, a);
      await sender.query(end);
      await pending;
      expect((await state(j.id))[0]).toMatchObject({
        status: end === "commit" ? "sending" : "suppressed",
        ciphertext: null,
        invalidated_reason: "account_unavailable",
      });
      expect(await charges(j.account)).toBe(end === "commit" ? 1 : 0);
      if (end === "commit")
        expect(
          (await one(
            pool,
            "select private.finish_auth_email($1,$2,$3,$4,'accepted','offline-boundary') applied",
            [
              c.id,
              c.claim_token,
              c.deliveries[0].id,
              c.deliveries[0].attempt_token,
            ],
          ))!.applied,
        ).toBe(true);
    } finally {
      await sender.query("rollback");
      await pending?.catch(() => {});
      await closer.query("rollback");
      sender.release();
      closer.release();
    }
  },
);
