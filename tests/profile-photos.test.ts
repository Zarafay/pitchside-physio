import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { cleanupRefundFixture } from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  preparePhoto,
  photoHash,
  readPhoto,
  savePhoto,
} from "../apps/api/src/profile-photos.ts";
import * as scanner from "../apps/api/src/document-scanner.ts";
import { profileSummary } from "../apps/api/src/domain.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
const people: Record<string, any> = {},
  users: string[] = [],
  jobs: string[] = [];
let org: string, bookingId: string, application: string, image: Buffer;
async function call(
  path: string,
  who = "practitioner",
  method = "GET",
  body?: any,
) {
  const r = await fetch(`http://127.0.0.1:4100/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${people[who]?.token || ""}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: r.status,
    data: await r.json(),
    cache: r.headers.get("cache-control"),
  };
}
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  image = await sharp({
    create: { width: 1200, height: 900, channels: 3, background: "#23865d" },
  })
    .jpeg()
    .withExif({
      IFD0: { Artist: "Private test identity", Copyright: "Not public" },
    })
    .toBuffer();
  for (const role of [
    "owner",
    "manager",
    "finance",
    "practitioner",
    "outsider",
    "admin",
  ]) {
    const email = `photo-${role}-${randomUUID()}@example.test`,
      password = localDemoPassword();
    const a = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_practitioner,is_admin) values($1,$2,$3,$4,$5)",
      [
        id,
        email,
        `Photo QA ${role}`,
        role === "practitioner",
        role === "admin",
      ],
    );
    const login = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(login.error).toBeNull();
    people[role] = { id, email, token: login.data.session!.access_token };
  }
  org = (await one(
    pool,
    "insert into public.organisations(name,county) values('Photo QA club','Dublin') returning id",
  ))!.id;
  for (const role of ["owner", "manager", "finance"])
    await pool.query("insert into public.memberships values($1,$2,$3)", [
      org,
      people[role].id,
      role,
    ]);
  for (const type of ["fixture", "seasonal"]) {
    jobs.push(
      (await one(
        pool,
        `insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,cover_type)
      values($1,$2,$3,'Photo QA opportunity','Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '60 days 2 hours',now()+interval '60 days',$4) returning id`,
        [people.owner.id, people.finance.id, org, type],
      ))!.id,
    );
  }
  const q = await one(
    pool,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,12000,'Practitioner 1',1) returning id",
    [jobs[0], people.practitioner.id],
  );
  bookingId = (await one(
    pool,
    `insert into public.bookings(job_id,quote_id,requester_id,payer_id,practitioner_id,fee,starts_at,ends_at)
    select j.id,$2,$3,$4,$5,12000,j.starts_at,j.ends_at from public.jobs j where j.id=$1 returning id`,
    [
      jobs[0],
      q!.id,
      people.owner.id,
      people.finance.id,
      people.practitioner.id,
    ],
  ))!.id;
  application = (await one(
    pool,
    "insert into public.applications(job_id,practitioner_id,rates,availability) values($1,$2,'Agreed privately','Weekends') returning id",
    [jobs[1], people.practitioner.id],
  ))!.id;
}, 30000);
afterAll(async () => {
  await cleanupRefundFixture(
    {
      tag: "profile-photo-fixture",
      people: {
        requester: people.owner,
        practitioner: people.practitioner,
        admin: people.admin,
      },
      jobs,
      bookings: [bookingId],
      events: [],
      slot: 0,
    },
    { users, organisations: [org] },
  );
  await pool.end();
});
describe("Private profile photos", () => {
  it("scans and normalises an upload, strips identity metadata and stores no original/public URL", async () => {
    const result = await call("/me/photo", "practitioner", "POST", {
      content: image.toString("base64"),
      mime: "image/jpeg",
    });
    expect(result.status, result.data.error).toBe(200);
    const r = await call("/me/photo");
    expect(r.status).toBe(200);
    expect(r.cache).toBe("no-store");
    expect(Object.keys(r.data.photo).sort()).toEqual([
      "content",
      "mime",
      "revision",
    ]);
    const stored = Buffer.from(r.data.photo.content, "base64"),
      meta = await sharp(stored).metadata();
    expect(meta.width).toBe(512);
    expect(meta.height).toBe(512);
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(stored.equals(image)).toBe(false);
    expect(meta.format).toBe("jpeg");
    expect(
      (await one(
        pool,
        "select content_hash from private.profile_photos where user_id=$1",
        [people.practitioner.id],
      ))!.content_hash,
    ).toBe(photoHash(stored));
  });
  it("deduplicates identical concurrent retries without duplicate notifications", async () => {
    const replies = await Promise.all(
      [1, 2].map(() =>
        call("/me/photo", "practitioner", "POST", {
          content: image.toString("base64"),
          mime: "image/jpeg",
        }),
      ),
    );
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    expect(replies.every((r) => r.data.unchanged)).toBe(true);
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='profile.photo_updated'",
        [people.practitioner.id],
      ),
    ).toHaveLength(1);
  });
  it("rejects spoofed formats, active content, excess pixels, malware and unavailable scanning", async () => {
    await expect(
      preparePhoto(image.toString("base64"), "image/png"),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      preparePhoto(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
        ).toString("base64"),
        "image/png",
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      preparePhoto(
        Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64"),
        "image/jpeg",
      ),
    ).rejects.toMatchObject({ status: 413 });
    const oversized = await sharp({
      create: { width: 4100, height: 4100, channels: 3, background: "red" },
    })
      .jpeg()
      .toBuffer();
    await expect(
      preparePhoto(oversized.toString("base64"), "image/jpeg"),
    ).rejects.toMatchObject({ status: 400 });
    const eicar = Buffer.from(
      "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
    );
    expect((await scanner.scanDocument(eicar)).status).toBe("blocked");
    await expect(
      preparePhoto(eicar.toString("base64"), "image/jpeg"),
    ).rejects.toMatchObject({ status: 400 });
    const spy = vi
      .spyOn(scanner, "scanDocument")
      .mockRejectedValueOnce(new Error("private scanner detail"));
    try {
      await expect(
        preparePhoto(image.toString("base64"), "image/jpeg"),
      ).rejects.toMatchObject({
        status: 503,
        message: "Photo safety checks are unavailable. Please try again.",
      });
    } finally {
      spy.mockRestore();
    }
    expect((await call("/me/photo")).data.photo).toBeTruthy();
  });
  it("denies anonymous, suspended, MFA-incomplete and direct database access", async () => {
    expect((await call("/me/photo", "anonymous")).status).toBe(401);
    expect((await call("/me/photo", "admin")).status).toBe(403);
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [people.outsider.id],
    );
    expect((await call("/me/photo", "outsider")).status).toBe(403);
    await pool.query(
      "update public.profiles set verification_status='pending' where id=$1",
      [people.outsider.id],
    );
    await expect(
      transaction(async (db) => {
        await db.query("set local role authenticated");
        return db.query("select * from private.profile_photos");
      }),
    ).rejects.toMatchObject({ code: "42501" });
    const anonymous = await profileSummary(pool, people.practitioner.id);
    expect(anonymous).not.toHaveProperty("name");
    expect(anonymous).not.toHaveProperty("photo");
  });
  it("unlocks only the selected booking photo after payment and revokes removed manager access", async () => {
    const path = `/bookings/${bookingId}/practitioner-photo`;
    for (const role of [
      "owner",
      "manager",
      "finance",
      "practitioner",
      "outsider",
      "admin",
    ])
      expect((await call(path, role)).status).toBe(403);
    await pool.query(
      "update public.bookings set identity_revealed_at=now(),payment_status='paid',status='confirmed' where id=$1",
      [bookingId],
    );
    for (const role of ["owner", "manager", "finance", "practitioner"])
      expect((await call(path, role)).data.photo).toBeTruthy();
    expect((await call(path, "outsider")).status).toBe(403);
    await pool.query(
      "delete from public.memberships where organisation_id=$1 and user_id=$2",
      [org, people.manager.id],
    );
    expect((await call(path, "manager")).status).toBe(403);
    await pool.query("insert into public.memberships values($1,$2,'manager')", [
      org,
      people.manager.id,
    ]);
  });
  it("limits applicant photos to current advertiser management and the matching application", async () => {
    const path = `/jobs/${jobs[1]}/applications/${application}/photo`;
    for (const role of ["owner", "manager"])
      expect((await call(path, role)).data.photo).toBeTruthy();
    for (const role of ["finance", "outsider", "practitioner", "admin"])
      expect((await call(path, role)).status).toBe(403);
    expect(
      (
        await call(
          `/jobs/${jobs[1]}/applications/${randomUUID()}/photo`,
          "owner",
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          `/jobs/${jobs[0]}/applications/${application}/photo`,
          "owner",
        )
      ).status,
    ).toBe(403);
    await pool.query(
      "delete from public.memberships where organisation_id=$1 and user_id=$2",
      [org, people.manager.id],
    );
    expect((await call(path, "manager")).status).toBe(403);
    await pool.query("insert into public.memberships values($1,$2,'manager')", [
      org,
      people.manager.id,
    ]);
  });
  it("fails closed on stored-byte tampering and atomically rolls back a failed mutation", async () => {
    await transaction(async (db) => {
      await db.query(
        "update private.profile_photos set content_hash=repeat('0',64) where user_id=$1",
        [people.practitioner.id],
      );
      await expect(readPhoto(db, people.practitioner.id)).rejects.toMatchObject(
        { status: 503 },
      );
      await db.query(
        "update private.profile_photos set content_hash=encode(digest(content,'sha256'),'hex') where user_id=$1",
        [people.practitioner.id],
      );
    });
    const original = (await call("/me/photo")).data.photo;
    const alternate = await preparePhoto(
      (
        await sharp({
          create: { width: 100, height: 100, channels: 3, background: "blue" },
        })
          .jpeg()
          .toBuffer()
      ).toString("base64"),
      "image/jpeg",
    );
    await expect(
      transaction(async (db) => {
        await db.query("set local lock_timeout='2s'");
        // Transaction-local constraint rejects only this synthetic actor's new
        // outbox write. The real save operation must roll back photo and audit.
        await db.query(
          `alter table private.outbox add constraint qa_photo_event_failure check(actor_id is distinct from '${people.practitioner.id}'::uuid) not valid`,
        );
        await savePhoto(db, people.practitioner.id, alternate);
      }),
    ).rejects.toMatchObject({ code: "23514" });
    expect((await call("/me/photo")).data.photo).toEqual(original);
  });
  it("removes once, immediately clears every context and captures update/removal emails without image data", async () => {
    const r = await Promise.all(
      [1, 2].map(() => call("/me/photo/remove", "practitioner", "POST", {})),
    );
    expect(r.map((x) => x.status)).toEqual([200, 200]);
    expect((await call("/me/photo")).data.photo).toBeNull();
    expect(
      (await call(`/bookings/${bookingId}/practitioner-photo`, "owner")).data
        .photo,
    ).toBeNull();
    const es = await rows(
      pool,
      "select id,event_type from private.outbox where resource_id=$1 and event_type like 'profile.photo_%'",
      [people.practitioner.id],
    );
    expect(es).toHaveLength(2);
    for (const event of es)
      await waitForNotificationCapture(event.id, people.practitioner.id);
    const ds = await rows(
      pool,
      "select d.*,n.href,n.body from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) and d.channel='email'",
      [es.map((e) => e.id)],
    );
    expect(ds).toHaveLength(2);
    for (const d of ds) {
      expect(d.status).toBe("accepted");
      expect(d.href).toBe("/profile");
      expect(d.body).not.toContain("base64");
      expect(d.body).not.toContain("Private test identity");
      expect((await findLocalCapture(d)).outcome).toBe("matched");
    }
  });
});
