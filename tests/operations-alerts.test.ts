import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  canReceive,
  deliverClaimedEmail,
  fanoutEventBatch,
} from "../apps/api/src/events.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
let f: RefundFixture;
const resources: string[] = [];
beforeAll(async () => {
  f = await createRefundFixture();
});
afterEach(async () => {
  await pool.query(
    "update public.profiles set is_admin=true,account_state='active',verification_status='verified' where id=$1",
    [f.people.admin.id],
  );
});
afterAll(async () => {
  await cleanupRefundFixture(f, { resources });
  await pool.end();
});
async function event(type = "ops.provider_outage", recipients?: string[]) {
  const id = randomUUID();
  resources.push(id);
  return one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,queue_scope) values($1,'operations',$2,$3,$4) returning *",
    [type, id, recipients ?? [f.people.admin.id], `test:${f.tag}`],
  );
}
async function notice(e: any, userId = f.people.admin.id) {
  return one(
    pool,
    "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic operations alert','Safe summary','/admin','URGENT') returning *",
    [e.id, userId],
  );
}
async function delivery(n: any) {
  const d = await one(
    pool,
    "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',6,gen_random_uuid(),now(),now()+interval '60 seconds') returning *",
    [n.id, n.user_id],
  );
  resources.push(d.id);
  return d;
}
async function directRead(n: any, actor = f.people.admin) {
  return transaction(async (db) => {
    await db.query("set local role authenticated");
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      Buffer.from(actor.token.split(".")[1], "base64url").toString(),
    ]);
    return rows(db, "select id from public.notifications where id=$1", [n.id]);
  });
}
async function api(path: string, method = "GET") {
  const r = await fetch(`http://127.0.0.1:4100/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${f.people.admin.token}`,
      "content-type": "application/json",
    },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  return { status: r.status, body: await r.json() };
}
it("fanout excludes revoked administrators and ordinary users in a stale audience", async () => {
  const e = await event(undefined, [f.people.admin.id, f.people.requester.id]);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  await transaction((db) => fanoutEventBatch(db, [e]));
  expect(
    await rows(pool, "select id from public.notifications where event_id=$1", [
      e.id,
    ]),
  ).toHaveLength(0);
  expect(
    (
      await one(pool, "select processed_at from private.outbox where id=$1", [
        e.id,
      ])
    ).processed_at,
  ).not.toBeNull();
});
it("fanout delivers only to a current administrator", async () => {
  const e = await event(undefined, [f.people.admin.id, f.people.requester.id]);
  await transaction(async (db) => {
    await fanoutEventBatch(db, [e]);
    // Keep live local workers out of this synthetic fixture.
    await db.query(
      "update private.deliveries set next_attempt_at=now()+interval '1 day' where notification_id in(select id from public.notifications where event_id=$1)",
      [e.id],
    );
  });
  expect(
    (
      await rows(
        pool,
        "select user_id from public.notifications where event_id=$1",
        [e.id],
      )
    ).map((x) => x.user_id),
  ).toEqual([f.people.admin.id]);
});
it.each(["revoked", "suspended", "closing"])(
  "revalidates %s authority for both channels, ignoring stale caller flags",
  async (state) => {
    const e = await event();
    const stale = {
      event_id: e.id,
      user_id: f.people.admin.id,
      is_admin: true,
      account_state: "active",
      email: f.people.admin.email,
    };
    for (const channel of ["email", "push"] as const)
      expect(await canReceive(pool, stale, channel)).toBe(true);
    await pool.query(
      "update public.profiles set is_admin=$2,verification_status=$3,account_state=$4 where id=$1",
      [
        f.people.admin.id,
        state !== "revoked",
        state === "suspended" ? "suspended" : "verified",
        state === "closing" ? "closing" : "active",
      ],
    );
    for (const channel of ["email", "push"] as const)
      expect(await canReceive(pool, stale, channel)).toBe(false);
  },
);
it("does not permit an administrator outside the original audience", async () => {
  const e = await event(undefined, [f.people.requester.id]);
  expect(
    await canReceive(
      pool,
      { event_id: e.id, user_id: f.people.admin.id, is_admin: true },
      "push",
    ),
  ).toBe(false);
});
it("suppresses SMTP after revocation between provider preparation and send", async () => {
  const d = await delivery(await notice(await event()));
  const send = vi.fn(async () => ({ messageId: "must-not-send" }));
  await deliverClaimedEmail(d, {
    kind: "mailpit",
    scope: "local",
    prepare: async () => {
      await pool.query(
        "update public.profiles set is_admin=false where id=$1",
        [f.people.admin.id],
      );
    },
    send,
  });
  expect(send).not.toHaveBeenCalled();
  expect(
    (
      await one(pool, "select status from private.deliveries where id=$1", [
        d.id,
      ])
    ).status,
  ).toBe("suppressed");
});
it("revocation hides existing operations notices in inbox, deep links, read actions and direct RLS reads", async () => {
  const n = await notice(await event());
  const personal = await notice(await event("preferences.changed"));
  expect(await directRead(n)).toHaveLength(1);
  expect(await directRead(n, f.people.requester)).toHaveLength(0);
  expect((await api(`/notifications/${n.id}`)).status).toBe(200);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  expect(await directRead(n)).toHaveLength(0);
  expect(await directRead(personal)).toHaveLength(1);
  const archive = JSON.parse(
    (await buildAccountExport(pool, f.people.admin.id)).payload,
  );
  expect(
    archive.sections.notification_receipts.some((x: any) => x.id === n.id),
  ).toBe(false);
  expect(
    archive.sections.notification_receipts.some(
      (x: any) => x.id === personal.id,
    ),
  ).toBe(true);
  const list = await api("/notifications");
  expect(list.status).toBe(200);
  expect(list.body.some((x: any) => x.id === n.id)).toBe(false);
  expect(list.body.some((x: any) => x.id === personal.id)).toBe(true);
  expect((await api(`/notifications/${n.id}`)).status).toBe(404);
  expect((await api("/notifications/read", "POST")).status).toBe(200);
  expect(
    (
      await one(pool, "select read_at from public.notifications where id=$1", [
        n.id,
      ])
    ).read_at,
  ).toBeNull();
  expect(
    (
      await one(pool, "select read_at from public.notifications where id=$1", [
        personal.id,
      ])
    ).read_at,
  ).not.toBeNull();
});
it.each([
  "ops.provider_outage",
  "ops.email_blocked",
  "ops.queue_lag",
  "ops.incident_recovered",
  "ops.urgent_notice_unacknowledged",
  "ops.backup_restore_failed",
  "ops.security_incident",
  "ops.delivery_dead_letter",
])(
  "retains failed %s delivery without generating another failure alert",
  async (type) => {
    const d = await delivery(await notice(await event(type)));
    const send = vi.fn(async () => {
      throw Object.assign(new Error("Synthetic permanent rejection"), {
        responseCode: 550,
      });
    });
    await deliverClaimedEmail(d, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          d.id,
        ])
      ).status,
    ).toBe("failed");
    expect(
      await rows(pool, "select id from private.outbox where resource_id=$1", [
        d.id,
      ]),
    ).toHaveLength(0);
  },
);
