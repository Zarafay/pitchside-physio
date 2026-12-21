import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import nodemailer from "nodemailer";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin } from "../apps/api/src/auth.ts";
import {
  claimLockedEmail,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import type { EmailTransport } from "../apps/api/src/email-transport.ts";

const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(() => capacityPolicy.setup());
const accounts: { id: string; tag: string; email: string; next: string }[] = [];
const captures = new Set<string>();
async function fixture() {
  const tag = randomUUID(),
    email = `destination-${tag}@example.test`,
    next = `destination-next-${tag}@example.test`;
  const a = await authAdmin.auth.admin.createUser({
    email,
    password: "DestinationSynthetic!2026",
    email_confirm: true,
  });
  expect(a.error).toBeNull();
  const id = a.data.user!.id;
  accounts.push({ id, tag, email, next });
  return transaction(async (db) => {
    await db.query(
      "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Synthetic destination','Club organiser')",
      [id, email],
    );
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('auth.password_changed','profile',$1,$2,now()) returning id",
      [id, [id]],
    );
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic private account notice','Open your account to view the update.','/profile','SECURITY') returning id",
      [e.id, id],
    );
    const d = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,next_attempt_at) values($1,$2,'email',now()+interval '1 hour') returning id",
      [n.id, id],
    );
    return {
      id,
      tag,
      email,
      next,
      eventId: e.id,
      claim: await claimLockedEmail(db, d.id),
    };
  });
}
const state = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
function afterProfileSnapshot(deliveryId: string, action: () => Promise<void>) {
  const original = pool.query.bind(pool);
  let intercepted = false;
  const spy = vi.spyOn(pool, "query").mockImplementation((async (
    sql: any,
    args: any,
  ) => {
    const result = await original(sql, args);
    if (
      !intercepted &&
      typeof sql === "string" &&
      sql.startsWith("select d.*,coalesce(n.event_id") &&
      args?.[0] === deliveryId
    ) {
      intercepted = true;
      await action();
    }
    return result;
  }) as any);
  return { restore: () => spy.mockRestore(), intercepted: () => intercepted };
}
async function change(f: Awaited<ReturnType<typeof fixture>>) {
  const r = await authAdmin.auth.admin.updateUserById(f.id, {
    email: f.next,
    email_confirm: true,
  });
  expect(r.error).toBeNull();
}
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.query(
    "delete from private.email_provider_health where source_key=$1",
    [createHash("sha256").update(JSON.stringify(["eu-west-1","123456789012","offline-destination-boundary","pitchsidephysio.ie"])).digest("hex")],
  );
  for (const a of accounts) {
    await transaction(async (db) => {
      // Match the profile -> delivery send-boundary lock order before deleting
      // fixture evidence. Otherwise the active local worker can deadlock with
      // teardown after it takes its profile SHARE lock.
      await db.query(
        "select id from public.profiles where id=$1 for no key update",
        [a.id],
      );
      // Former-mailbox sending/purge locks the receipt before its delivery.
      // Lock it before deleting deliveries or cascading from the outbox too.
      await db.query(
        "select event_id from private.email_change_notices where user_id=$1 order by event_id for update",
        [a.id],
      );
      await db.query(
        "select id from private.outbox where resource_id=$1 for update",
        [a.id],
      );
      await db.query("delete from private.deliveries where user_id=$1", [a.id]);
      await db.query("delete from public.notifications where user_id=$1", [
        a.id,
      ]);
      await db.query("delete from private.outbox where resource_id=$1", [a.id]);
      await db.query("delete from private.audit where resource_id=$1", [a.id]);
      await db.query(
        "delete from private.email_suppressions where email=any($1::text[])",
        [[a.email, a.next]],
      );
      await db.query("delete from public.profiles where id=$1", [a.id]);
    });
    expect((await authAdmin.auth.admin.deleteUser(a.id)).error).toBeNull();
    const mail = await fetch(
      "http://127.0.0.1:55424/api/v1/search?" +
        new URLSearchParams({ query: a.tag, limit: "100" }),
    ).then((r) => r.json());
    for (const m of mail.messages)
      if (
        (m.To ?? []).some((to: { Address: string }) =>
          [a.email, a.next].includes(to.Address),
        )
      )
        captures.add(m.ID);
  }
  await deleteLocalCaptures(captures);
  await capacityPolicy.cleanup();
  await pool.end();
});

it("uses the newly committed Auth identity when it changes after the initial recipient read, with exact local SMTP capture", async () => {
  const f = await fixture(),
    gate = afterProfileSnapshot(f.claim.id, () => change(f));
  const smtp = nodemailer.createTransport({
    host: "127.0.0.1",
    port: 55425,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await deliverClaimedEmail(f.claim, (mail) => smtp.sendMail(mail));
  } finally {
    gate.restore();
    smtp.close();
  }
  expect(gate.intercepted()).toBe(true);
  const d = await state(f.claim.id);
  expect(d.status).toBe("accepted");
  expect(d.smtp_recipient).toBe(f.next);
  const capture = await findLocalCapture(d);
  expect(capture.outcome).toBe("matched");
  if (capture.outcome === "matched") captures.add(capture.capture_id);
});
it("applies suppression at the replacement mailbox before any SMTP attempt", async () => {
  const f = await fixture();
  await pool.query(
    "insert into private.email_suppressions(email,reason) values($1,'synthetic_bounce')",
    [f.next],
  );
  const gate = afterProfileSnapshot(f.claim.id, () => change(f));
  const send = vi.fn(async () => ({ messageId: "must-not-send" }));
  try {
    await deliverClaimedEmail(f.claim, send);
  } finally {
    gate.restore();
  }
  expect(gate.intercepted()).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(await state(f.claim.id)).toMatchObject({
    status: "suppressed",
    smtp_recipient: null,
    smtp_started_at: null,
  });
});
it("binds the SES attempt and send request to the same fresh destination", async () => {
  const f = await fixture(),
    gate = afterProfileSnapshot(f.claim.id, () => change(f));
  const t: EmailTransport = {
    kind: "ses",
    scope: JSON.stringify(["eu-west-1","123456789012","offline-destination-boundary","pitchsidephysio.ie"]),
    send: vi.fn(async () => ({ messageId: "offline-new-address" })),
  };
  try {
    await deliverClaimedEmail(f.claim, t);
  } finally {
    gate.restore();
  }
  expect(gate.intercepted()).toBe(true);
  expect((t.send as any).mock.calls[0][0].to).toBe(f.next);
  expect((await state(f.claim.id)).smtp_recipient).toBe(f.next);
  expect(
    (
      await one(
        pool,
        "select recipient from private.email_provider_attempts where delivery_id=$1",
        [f.claim.id],
      )
    ).recipient,
  ).toBe(f.next);
});

for (const expireLease of [false, true])
  it(`waits for an in-flight identity change at the send boundary${expireLease ? " and honours an expired claim" : ""}`, async () => {
    const f = await fixture(),
      db = await pool.connect();
    let staged = false;
    const gate = afterProfileSnapshot(f.claim.id, async () => {
      await db.query("begin");
      await db.query("update auth.users set email=$2 where id=$1", [
        f.id,
        f.next,
      ]);
      staged = true;
    });
    const send = vi.fn(async () => ({ messageId: "locked-fresh-destination" }));
    const running = deliverClaimedEmail(f.claim, send);
    try {
      await expect
        .poll(() => staged, { timeout: 2000, interval: 25 })
        .toBe(true);
      await expect
        .poll(
          async () =>
            Number(
              (
                await one(
                  pool,
                  "select count(*) n from pg_stat_activity where state='active' and wait_event_type='Lock' and query like $1",
                  [
                    "select email,notifications,is_admin,verification_status,account_state from public.profiles%for share",
                  ],
                )
              )?.n,
            ),
          { timeout: 2000, interval: 25 },
        )
        .toBeGreaterThan(0);
      expect(send).not.toHaveBeenCalled();
      if (expireLease)
        await pool.query(
          "update private.deliveries set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
          [f.claim.id],
        );
    } finally {
      await db.query("commit");
      db.release();
      await running;
      gate.restore();
    }
    if (expireLease) {
      expect(send).not.toHaveBeenCalled();
      expect(await state(f.claim.id)).toMatchObject({
        smtp_started_at: null,
        smtp_recipient: null,
      });
    } else {
      expect(send).toHaveBeenCalledTimes(1);
      expect((send as any).mock.calls[0][0].to).toBe(f.next);
      expect((await state(f.claim.id)).smtp_recipient).toBe(f.next);
    }
  });
it("keeps an already-started attempt immutable when identity changes during provider IO, without resending", async () => {
  const f = await fixture();
  const send = vi.fn(async () => {
    expect((await state(f.claim.id)).smtp_recipient).toBe(f.email);
    await change(f);
    return { messageId: "already-started-destination" };
  });
  await deliverClaimedEmail(f.claim, send);
  await deliverClaimedEmail(f.claim, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await state(f.claim.id)).toMatchObject({
    status: "accepted",
    smtp_recipient: f.email,
  });
  expect(
    (await one(pool, "select email from public.profiles where id=$1", [f.id]))
      .email,
  ).toBe(f.next);
});
