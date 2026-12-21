import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture;
let original: any;
let badge: string;
let flag: string;
async function call(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  original = await one(pool, "select * from private.site_content where id");
}, 65000);
afterAll(async () => {
  if (original)
    await pool.query(
      "update private.site_content set draft=$1,published=$2,published_at=$3,revision=$4,updated_at=$5 where id",
      [
        original.draft,
        original.published,
        original.published_at,
        original.revision,
        original.updated_at,
      ],
    );
  if (f) {
    await pool.query(
      "delete from private.site_content_history where actor_id=$1",
      [f.people.admin.id],
    );
    await pool.query("delete from private.moderation_flags where actor_id=$1", [
      f.people.admin.id,
    ]);
    await pool.query("delete from private.badge_awards where actor_id=$1", [
      f.people.admin.id,
    ]);
    if (badge)
      await pool.query("delete from private.marketplace_badges where id=$1", [
        badge,
      ]);
    await pool.query("delete from private.content_media where actor_id=$1", [
      f.people.admin.id,
    ]);
    await cleanupRefundFixture(f);
  }
  await pool.end();
}, 30000);
it("requires admin MFA for every management surface and write", async () => {
  for (const who of ["", "practitioner", "password"])
    for (const path of ["admin/content", "admin/flags", "admin/badges"])
      expect((await call(path, undefined, who)).status).toBe(who ? 403 : 401);
  for (const path of ["admin/content", "admin/flags", "admin/badges"])
    expect((await call(path, {}, "practitioner")).status).toBe(403);
});
it("keeps drafts private, rejects stale saves and invalid keys, publishes and restores", async () => {
  let d = (await call("admin/content")).data;
  const before = (await call("content", undefined, "")).data;
  const values = { ...d.draft, "home.cover.title": "Local content QA title" };
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values,
        action: "draft",
        reason: "Testing private draft visibility",
      })
    ).status,
  ).toBe(200);
  expect((await call("content", undefined, "")).data).toEqual(before);
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values,
        action: "publish",
        reason: "Testing stale revision conflict",
      })
    ).status,
  ).toBe(409);
  d = (await call("admin/content")).data;
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values: { unknown: "x" },
        action: "draft",
        reason: "Rejecting unknown content keys",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values: { "mobile.hero.image": "javascript:alert(1)" },
        action: "draft",
        reason: "Rejecting unsafe image source",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values,
        action: "publish",
        reason: "Testing published content projection",
      })
    ).status,
  ).toBe(200);
  expect(
    (await call("content", undefined, "")).data.values["home.cover.title"],
  ).toBe("Local content QA title");
  d = (await call("admin/content")).data;
  expect(
    (
      await call("admin/content/restore", {
        revision: d.revision,
        history_id: d.history[0].id,
        reason: "Testing revision restore to draft",
      })
    ).status,
  ).toBe(200);
});
it("creates and resolves private flags without changing account access", async () => {
  const r = await call("admin/flags", {
    kind: "user",
    target: f.people.practitioner.id,
    severity: "high",
    reason: "Synthetic account moderation check",
  });
  expect(r.status).toBe(201);
  flag = r.data.id;
  expect((await call("admin/flags")).data.some((v: any) => v.id === flag)).toBe(
    true,
  );
  expect(
    (
      await call(`admin/flags/${flag}/resolve`, {
        reason: "Reviewed synthetic evidence and resolved",
        version: r.data.version,
      })
    ).status,
  ).toBe(200);
  expect((await call("admin/flags")).data.some((v: any) => v.id === flag)).toBe(
    false,
  );
  expect(
    (
      await one(pool, "select account_state from public.profiles where id=$1", [
        f.people.practitioner.id,
      ])
    ).account_state,
  ).toBe("active");
});
it("awards recognition badges once, enforces audience, and removes revoked awards", async () => {
  expect(
    (
      await call("admin/badges", {
        name: "Verified clinician",
        description: "Synthetic prohibited verification badge",
        audience: "all",
      })
    ).status,
  ).toBe(400);
  const r = await call("admin/badges", {
    name: "QA Community " + f.tag.slice(0, 8),
    description: "Synthetic community recognition",
    audience: "practitioner",
  });
  expect(r.status).toBe(201);
  badge = r.data.id;
  expect(
    (
      await call(`admin/badges/${badge}/award`, {
        user_id: f.people.requester.id,
        reason: "Testing incorrect badge audience",
      })
    ).status,
  ).toBe(400);
  const award = await call(`admin/badges/${badge}/award`, {
    user_id: f.people.practitioner.id,
    reason: "Synthetic award for verified local testing",
  });
  expect(award.status).toBe(200);
  expect(
    (
      await call(`admin/badges/${badge}/award`, {
        user_id: f.people.practitioner.id,
        reason: "Testing duplicate badge protection",
      })
    ).status,
  ).toBe(409);
  expect(
    (await call("me/badges", undefined, "practitioner")).data,
  ).toHaveLength(1);
  expect(
    (
      await call(`admin/badge-awards/${award.data.id}/revoke`, {
        reason: "Synthetic recognition test completed",
      })
    ).status,
  ).toBe(200);
  expect(
    (await call("me/badges", undefined, "practitioner")).data,
  ).toHaveLength(0);
});
it("separates users from clubs in the directory", async () => {
  const r = await call("admin/directory?kind=user");
  expect(r.status).toBe(200);
  expect(r.data.items.every((x: any) => x.kind !== "organisation")).toBe(true);
});

it("uploads a sanitised local image, keeps drafts private, publishes and unpublishes it", async () => {
  const sharp = (await import("sharp")).default;
  const input = await sharp({
    create: { width: 1200, height: 600, channels: 3, background: "#216b4f" },
  })
    .png()
    .withExif({ IFD0: { Artist: "Private upload metadata" } })
    .toBuffer();
  const body = {
    label: "Synthetic local banner QA",
    mime: "image/png",
    content: input.toString("base64"),
  };
  expect((await call("admin/content/media", body, "practitioner")).status).toBe(
    403,
  );
  const upload = await call("admin/content/media", body);
  expect(upload.status).toBe(201);
  const image = upload.data.id;
  const read = (privateRead = false, who = "") =>
    fetch(
      `http://127.0.0.1:4100/api/v1/${privateRead ? "admin/" : ""}content/media/${image}`,
      {
        headers: who ? { Authorization: `Bearer ${f.people[who].token}` } : {},
      },
    );
  expect((await read()).status).toBe(404);
  expect((await read(true, "practitioner")).status).toBe(403);
  const privateImage = await read(true, "admin");
  expect(privateImage.status).toBe(200);
  expect(privateImage.headers.get("cache-control")).toContain("no-store");
  expect(privateImage.headers.get("cross-origin-resource-policy")).toBe(
    "same-origin",
  );
  const bytes = Buffer.from(await privateImage.arrayBuffer());
  const meta = await sharp(bytes).metadata();
  expect(meta.format).toBe("jpeg");
  expect([meta.width, meta.height]).toEqual([1200, 600]);
  expect(meta.exif).toBeUndefined();
  let d = (await call("admin/content")).data;
  const values = { ...d.draft, "home.story.image": "media:" + image };
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values,
        action: "draft",
        reason: "Image draft visibility test",
      })
    ).status,
  ).toBe(200);
  expect((await read()).status).toBe(404);
  d = (await call("admin/content")).data;
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values,
        action: "publish",
        reason: "Image publication visibility test",
      })
    ).status,
  ).toBe(200);
  const publishedImage = await read();
  expect(publishedImage.status).toBe(200);
  expect(publishedImage.headers.get("cross-origin-resource-policy")).toBe(
    "cross-origin",
  );
  d = (await call("admin/content")).data;
  expect(
    (
      await call("admin/content", {
        revision: d.revision,
        values: { ...d.draft, "home.story.image": "" },
        action: "publish",
        reason: "Unpublish the synthetic image",
      })
    ).status,
  ).toBe(200);
  expect((await read()).status).toBe(404);
  expect(
    (await call("admin/content/media", { ...body, content: "not base64" }))
      .status,
  ).toBe(400);
});
