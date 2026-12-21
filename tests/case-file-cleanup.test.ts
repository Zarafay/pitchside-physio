import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import {
  recoverCaseCleanupLeases,
  claimCaseCleanupIn,
  processCaseCleanupClaim,
} from "../apps/api/src/case-file-workers.ts";
import { cleanupContext } from "../apps/api/src/case-file-cleanup.ts";
import { type CaseFileStore } from "../apps/api/src/case-file-storage.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
let f: RefundFixture;
const ids: string[] = [],
  paths: string[] = [];
const store: CaseFileStore = {
  put: async () => {},
  get: async () => Buffer.from(""),
  remove: async () => {},
};
const failing: CaseFileStore = {
  ...store,
  remove: async () => {
    throw Error("Synthetic unavailable storage");
  },
};
async function fixture(
  options: { attempts?: number; expired?: boolean; path?: string } = {},
) {
  const path = options.path || `${randomUUID()}/${randomUUID()}`;
  const r = await one(
    pool,
    "insert into private.case_file_cleanup(storage_path,status,attempts,claim_token,lease_expires_at,next_attempt_at) values($1,'removing',$2,$3,clock_timestamp()+($4*interval '1 second'),clock_timestamp()+interval '1 day') returning *",
    [path, options.attempts || 1, randomUUID(), options.expired ? -1 : 60],
  );
  ids.push(r.id);
  paths.push(path);
  return r;
}
async function call(
  path: string,
  who = "admin",
  method = "GET",
  body?: unknown,
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: "Bearer " + f.people[who].token } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 12, mfa: 3 });
  f = await createRefundFixture();
}, 65000);
afterAll(async () => {
  // Make all synthetic records ineligible for further claims before removing their
  // events, deliveries and accounts through the shared ordered cleanup helper.
  await pool.query(
    "update private.case_file_cleanup set status='failed',claim_token=null,lease_expires_at=null where id=any($1::uuid[])",
    [ids],
  );
  if (f) await cleanupRefundFixture(f, { resources: ids });
  await pool.query(
    "delete from private.case_file_cleanup where storage_path=any($1::text[])",
    [paths],
  );
  await pool.end();
}, 30000);
it("requires current MFA, a valid reason and the reviewed revision for cleanup retries", async () => {
  const r = await fixture({ attempts: 6 });
  await processCaseCleanupClaim(r, failing);
  let row = await one(
    pool,
    "select * from private.case_file_cleanup where id=$1",
    [r.id],
  );
  const endpoint = `/admin/file-cleanup/${r.id}/retry`,
    body = {
      revision: row.revision,
      reason: "Storage recovery verified for this synthetic record",
    };
  for (const who of ["", "requester", "practitioner", "password"])
    expect((await call(endpoint, who, "POST", body)).status).toBe(
      who ? 403 : 401,
    );
  expect(
    (await call(endpoint, "admin", "POST", { ...body, reason: "short" }))
      .status,
  ).toBe(400);
  expect(
    (
      await call(endpoint, "admin", "POST", {
        ...body,
        revision: row.revision - 1,
      })
    ).status,
  ).toBe(409);
  expect((await call(endpoint, "admin", "POST", body)).status).toBe(200);
  expect((await call(endpoint, "admin", "POST", body)).status).toBe(409);
  row = await one(pool, "select * from private.case_file_cleanup where id=$1", [
    r.id,
  ]);
  expect(row.cycle).toBe(2);
  expect(row.revision).toBeGreaterThan(body.revision);
  expect(
    await one(
      pool,
      "select 1 from private.audit where resource_id=$1 and event='case.file_cleanup_retried'",
      [r.id],
    ),
  ).toBeTruthy();
});
it("emits exactly one failure and recovery per claimed transition and captures all three event emails", async () => {
  const r = await fixture({ attempts: 6 });
  await processCaseCleanupClaim(r, failing);
  await processCaseCleanupClaim(r, failing);
  const failed = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='ops.media_cleanup_failed'",
    [r.id],
  );
  expect(
    (
      await rows(pool, "select id from private.outbox where resource_id=$1", [
        r.id,
      ])
    ).length,
  ).toBe(1);
  const notice = await waitForNotificationCapture(failed.id, f.people.admin.id);
  expect(notice.delivery.href).toBe("/admin?tab=file_cleanup");
  expect(notice.delivery.body).not.toContain(r.storage_path);
  expect(await cleanupContext(pool, failed, f.people.requester.id)).toBeNull();
  const row = await one(
    pool,
    "select * from private.case_file_cleanup where id=$1",
    [r.id],
  );
  expect(
    (
      await call(`/admin/file-cleanup/${r.id}/retry`, "admin", "POST", {
        revision: row.revision,
        reason: "Synthetic storage outage resolved and retry verified",
      })
    ).status,
  ).toBe(200);
  await expect
    .poll(
      async () =>
        (
          await one(
            pool,
            "select status from private.case_file_cleanup where id=$1",
            [r.id],
          )
        ).status,
      { timeout: 15000 },
    )
    .toBe("removed");
  for (const type of [
    "ops.media_cleanup_retried",
    "ops.media_cleanup_recovered",
  ]) {
    const e = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type=$2",
      [r.id, type],
    );
    expect(e).toBeTruthy();
    const n = await waitForNotificationCapture(e.id, f.people.admin.id);
    expect(n.delivery.body).not.toContain(r.storage_path);
    expect(await cleanupContext(pool, e, f.people.admin.id)).toBeTruthy();
  }
  expect(await cleanupContext(pool, failed, f.people.admin.id)).toBeNull();
}, 40000);
it("retains accepted evidence even when its scan failed and refuses administrator deletion retry", async () => {
  const { b } = await paidRefundBooking(f);
  const c = await one(
    pool,
    "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','Synthetic retained evidence') returning *",
    [b.id, f.people.requester.id],
  );
  const id = randomUUID(),
    path = `${c.id}/${id}`;
  await pool.query(
    "insert into private.case_files(id,case_id,owner_id,upload_key,label,storage_path,sha256,size_bytes,mime,status,uploaded_at) values($1,$2,$3,$4,'Retained failed scan',$5,$6,20,'application/pdf','failed',clock_timestamp())",
    [id, c.id, f.people.requester.id, randomUUID(), path, "a".repeat(64)],
  );
  const r = await fixture({ attempts: 6, path });
  let removed = false;
  const changed = await processCaseCleanupClaim(r, {
    ...store,
    remove: async () => {
      removed = true;
    },
  });
  expect(removed).toBe(false);
  expect(changed.error_code).toBe("object_still_owned");
  expect(
    (
      await call(`/admin/file-cleanup/${r.id}/retry`, "admin", "POST", {
        revision: changed.revision,
        reason: "Synthetic attempt must preserve retained evidence",
      })
    ).status,
  ).toBe(409);
});
it("ignores expired workers before IO and fences a worker that loses its lease during IO", async () => {
  const expired = await fixture({ expired: true });
  let count = 0;
  await processCaseCleanupClaim(expired, {
    ...store,
    remove: async () => {
      count++;
    },
  });
  expect(count).toBe(0);
  const live = await fixture();
  const result = await processCaseCleanupClaim(live, {
    ...store,
    remove: async () => {
      await pool.query(
        "update private.case_file_cleanup set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
        [live.id],
      );
      await recoverCaseCleanupLeases();
    },
  });
  expect(result).toBeUndefined();
  expect(
    (
      await one(
        pool,
        "select status from private.case_file_cleanup where id=$1",
        [live.id],
      )
    ).status,
  ).toBe("queued");
});
it("recovers at most forty expired leases and skips locks held by another worker", async () => {
  const batch: any[] = [];
  for (let n = 0; n < 45; n++) batch.push(await fixture({ expired: true }));
  await transaction(async (db) => {
    await db.query(
      "select id from private.case_file_cleanup where id=$1 for update",
      [batch[0].id],
    );
    const count = await recoverCaseCleanupLeases();
    expect(count).toBeLessThanOrEqual(40);
    expect(
      (
        await one(
          db,
          "select status from private.case_file_cleanup where id=$1",
          [batch[0].id],
        )
      ).status,
    ).toBe("removing");
  });
  await recoverCaseCleanupLeases();
  expect(
    (
      await one(
        pool,
        "select count(*)::int count from private.case_file_cleanup where id=any($1::uuid[]) and status='removing'",
        [batch.map((x) => x.id)],
      )
    ).count,
  ).toBe(0);
});
it("claims concurrent due work without duplicate ownership and retains a resweep schedule", async () => {
  const a = await fixture(),
    b = await fixture();
  const claims = await Promise.all(
    [a, b].map((row) =>
      transaction(async (db) => {
        await db.query(
          "update private.case_file_cleanup set status='queued',claim_token=null,lease_expires_at=null,next_attempt_at='2000-01-01' where id=$1",
          [row.id],
        );
        return claimCaseCleanupIn(db);
      }),
    ),
  );
  expect(claims.every(Boolean)).toBe(true);
  expect(new Set(claims.map((x) => x.id)).size).toBe(2);
  for (const claim of claims) {
    const done = await processCaseCleanupClaim(claim, store);
    expect(done.status).toBe("removed");
    expect(
      new Date(done.next_attempt_at).getTime() - Date.now(),
    ).toBeGreaterThan(3500000);
  }
});
it("returns only safe cleanup metadata and revokes operational notice access for a suspended admin", async () => {
  const r = await fixture({ attempts: 6 });
  await processCaseCleanupClaim(r, failing);
  const queue = await call(`/admin/queues/file_cleanup?q=${r.id}`);
  expect(queue.status).toBe(200);
  expect(queue.data.total).toBe(1);
  expect(queue.data.items[0].id).toBe(r.id);
  expect(JSON.stringify(queue.data)).not.toContain(r.storage_path);
  expect(queue.data.items[0].claim_token).toBeUndefined();
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1",
    [r.id],
  );
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.admin.id],
  );
  try {
    expect(await cleanupContext(pool, e, f.people.admin.id)).toBeNull();
    expect((await call("/admin/queues/file_cleanup")).status).toBe(403);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.admin.id],
    );
  }
});
