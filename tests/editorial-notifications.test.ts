import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { canReceive, processEvents } from "../apps/api/src/events.ts";
import {
  editorialNoticeContext,
  recordEditorialChange,
} from "../apps/api/src/editorial-notifications.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { mobileNotificationRoute } from "@pitchside/contracts/notification-route";
import { isMobileDestination } from "@pitchside/contracts/navigation";
import { policyDefaults } from "@pitchside/contracts/policy-pages";
import { editorialEventTypes } from "@pitchside/contracts/editorial";
let f: RefundFixture, site: any, policy: any, article: any, first: any;
const id = randomUUID(),
  slug = "editorial-" + id,
  privateMarker = "Private editorial note should never appear in notifications";
const articleDoc = {
  title: privateMarker,
  summary: "Private summary",
  category: "Private category",
  cover: "",
  cover_alt: "",
  sections: [{ heading: "Private section", body: "Private body content" }],
};
async function call(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json(), headers: r.headers };
}
async function capture(
  surface: string,
  action: string,
  revision: number,
  subject: string,
) {
  const e = await one(
    pool,
    "select o.* from private.outbox o join private.editorial_changes c on c.id=o.resource_id where c.surface=$1 and c.action=$2 and c.revision=$3 and c.subject_key=$4",
    [surface, action, revision, subject],
  );
  expect(e).toBeTruthy();
  const c = await waitForNotificationCapture(e.id, f.people.admin.id);
  expect(c.delivery.email_provider).toBe("mailpit");
  expect(c.delivery.body).not.toContain(privateMarker);
  expect(c.delivery.body).not.toContain("Private summary");
  expect(c.delivery.body).not.toContain(slug);
  expect(c.delivery.href).toBe(
    "/admin?tab=content_changes&change=" + e.resource_id,
  );
  expect(mobileNotificationRoute(c.delivery.href)).toBe(
    "/admin/content-changes?change=" + e.resource_id,
  );
  expect(isMobileDestination(mobileNotificationRoute(c.delivery.href))).toBe(
    true,
  );
  expect(
    (await call("notifications/" + c.delivery.notification_id)).status,
  ).toBe(200);
  return { e, c };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  site = await one(pool, "select * from private.site_content where id");
  policy = await one(
    pool,
    "select * from private.policy_pages where slug='terms'",
  );
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.requester.id,
    ]);
    await pool.query(
      "delete from private.article_history where article_id=$1",
      [id],
    );
    await pool.query("delete from private.articles where id=$1", [id]);
    await pool.query(
      "delete from private.policy_page_history where actor_id=$1",
      [f.people.admin.id],
    );
    if (policy)
      await pool.query(
        "update private.policy_pages set revision=$2,draft=$3,published=$4,published_revision=$5,published_at=$6,updated_at=$7 where slug=$1",
        [
          policy.slug,
          policy.revision,
          policy.draft,
          policy.published,
          policy.published_revision,
          policy.published_at,
          policy.updated_at,
        ],
      );
    else
      await pool.query("delete from private.policy_pages where slug='terms'");
    await pool.query(
      "delete from private.site_content_history where actor_id=$1",
      [f.people.admin.id],
    );
    await pool.query(
      "update private.site_content set revision=$1,draft=$2,published=$3,published_at=$4,updated_at=$5 where id",
      [
        site.revision,
        site.draft,
        site.published,
        site.published_at,
        site.updated_at,
      ],
    );
    await cleanupRefundFixture(f, { resources: [id] });
  }
  await pool.end();
}, 30000);
it("sends one local email/inbox receipt for each CMS draft, publication and restoration", async () => {
  const draft = await call("admin/content", {
    revision: site.revision,
    values: site.draft,
    action: "draft",
    reason: privateMarker,
  });
  expect(draft.status).toBe(200);
  first = await capture("content", "draft", draft.data.revision, "site");
  const pub = await call("admin/content", {
    revision: draft.data.revision,
    values: site.draft,
    action: "publish",
    reason: privateMarker,
  });
  expect(pub.status).toBe(200);
  await capture("content", "publish", pub.data.revision, "site");
  const h = await one(
    pool,
    "select id from private.site_content_history where revision=$1",
    [pub.data.revision],
  );
  expect(
    (
      await call("admin/content/restore", {
        revision: pub.data.revision,
        history_id: h.id,
        reason: privateMarker,
      })
    ).status,
  ).toBe(200);
  await capture("content", "restore", pub.data.revision + 1, "site");
  expect(
    (await call("notifications/" + first.c.delivery.notification_id)).status,
  ).toBe(200);
}, 45000);
it("sends every policy lifecycle event while keeping the document and reason private", async () => {
  let revision = policy?.revision || 0;
  for (const action of ["draft", "publish"]) {
    const r = await call("admin/policy-pages/terms/" + action, {
      revision,
      reason: privateMarker,
      document: { ...policyDefaults.terms, title: privateMarker },
    });
    expect(r.status).toBe(200);
    revision = r.data.revision;
    await capture("policy", action, revision, "terms");
  }
  const h = await one(
    pool,
    "select id from private.policy_page_history where slug='terms' and revision=$1",
    [revision],
  );
  const r = await call("admin/policy-pages/terms/restore", {
    revision,
    reason: privateMarker,
    history_id: h.id,
  });
  expect(r.status).toBe(200);
  await capture("policy", "restore", r.data.revision, "terms");
}, 45000);
it("captures article draft/publish/restore/unpublish and preserves historical wording", async () => {
  article = (
    await call(`admin/articles/${id}/draft`, {
      revision: 0,
      reason: privateMarker,
      slug,
      document: articleDoc,
    })
  ).data;
  expect(article.revision).toBe(1);
  await capture("article", "draft", 1, id);
  article = (
    await call(`admin/articles/${id}/publish`, {
      revision: 1,
      reason: privateMarker,
    })
  ).data;
  const published = await capture("article", "publish", 2, id);
  const h = await one(
    pool,
    "select id from private.article_history where article_id=$1 and revision=1",
    [id],
  );
  article = (
    await call(`admin/articles/${id}/restore`, {
      revision: 2,
      reason: privateMarker,
      history_id: h.id,
    })
  ).data;
  await capture("article", "restore", 3, id);
  article = (
    await call(`admin/articles/${id}/unpublish`, {
      revision: 3,
      reason: privateMarker,
    })
  ).data;
  await capture("article", "unpublish", 4, id);
  expect(
    (await call("notifications/" + published.c.delivery.notification_id))
      .status,
  ).toBe(200);
  expect(
    (await editorialNoticeContext(pool, published.e, f.people.admin.id))?.body,
  ).toContain("records a completed change");
  const detail = await call("admin/content-changes/" + published.e.resource_id);
  expect(detail.data.current).toMatchObject({
    revision: 4,
    is_published: false,
  });
  expect(detail.data.editor_href).toBe("/admin?tab=articles&article=" + id);
  expect(JSON.stringify(detail.data)).not.toContain(privateMarker);
  expect(detail.headers.get("cache-control")).toBe("no-store");
}, 60000);
it("rejects stale mutation retries and deduplicates receipt replay without extra deliveries", async () => {
  expect(
    (
      await call(`admin/articles/${id}/publish`, {
        revision: 1,
        reason: privateMarker,
      })
    ).status,
  ).toBe(409);
  const receipt = await one(
    pool,
    "select * from private.editorial_changes where surface='article' and subject_key=$1 and revision=4",
    [id],
  );
  expect(
    await transaction((db) =>
      recordEditorialChange(
        db,
        "article",
        id,
        4,
        "unpublish",
        f.people.admin.id,
        receipt.history_id,
      ),
    ),
  ).toBe(false);
  await processEvents();
  await processEvents();
  const events = await rows(
    pool,
    "select o.id,o.event_type from private.outbox o where actor_id=$1 and event_type like 'editorial.%'",
    [f.people.admin.id],
  );
  expect(events).toHaveLength(10);
  expect(new Set(events.map((e) => e.event_type))).toEqual(
    new Set(editorialEventTypes),
  );
  const duplicates = await rows(
    pool,
    "select event_id,user_id from public.notifications where event_id=any($1::uuid[]) group by event_id,user_id having count(*)>1",
    [events.map((e) => e.id)],
  );
  expect(duplicates).toHaveLength(0);
});
it("requires current MFA for activity reads and denies historical notifications to new or revoked admins", async () => {
  for (const who of ["", "practitioner", "password"])
    for (const path of [
      "admin/content-changes",
      "admin/content-changes/" + first.e.resource_id,
    ])
      expect((await call(path, undefined, who)).status).toBe(who ? 403 : 401);
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.requester.id,
  ]);
  expect(
    await editorialNoticeContext(pool, first.e, f.people.requester.id),
  ).toBeNull();
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  expect(
    await editorialNoticeContext(pool, first.e, f.people.admin.id),
  ).toBeNull();
  expect(
    await canReceive(pool, {
      ...first.c.delivery,
      event_id: first.e.id,
      user_id: f.people.admin.id,
      email: f.people.admin.email,
    }),
  ).toBe(false);
  expect(
    (await call("notifications/" + first.c.delivery.notification_id)).status,
  ).toBe(404);
  expect(
    await rows(
      pool,
      `select n.id from public.notifications n where n.id=$1 and ${notificationVisibility}`,
      [first.c.delivery.notification_id],
    ),
  ).toHaveLength(0);
  await transaction(async (db) => {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [
      f.people.admin.id,
    ]);
    expect(
      (
        await one(db, "select public.can_read_notification($1) allowed", [
          first.c.delivery.notification_id,
        ])
      ).allowed,
    ).toBe(false);
  });
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.admin.id,
  ]);
});
it("rejects forged envelopes and bounds list filters and history projections", async () => {
  const original = await one(pool, "select * from private.outbox where id=$1", [
    first.e.id,
  ]);
  for (const [column, value] of [
    ["metadata", { private: "injected" }],
    ["recipient_ids", [f.people.requester.id]],
    ["event_type", "editorial.article_publish"],
    ["resource_type", "job"],
  ] as [string, unknown][]) {
    await pool.query(`update private.outbox set ${column}=$2 where id=$1`, [
      first.e.id,
      value,
    ]);
    expect(
      await editorialNoticeContext(pool, first.e, f.people.admin.id),
    ).toBeNull();
    await pool.query(`update private.outbox set ${column}=$2 where id=$1`, [
      first.e.id,
      original[column],
    ]);
  }
  const list = await call("admin/content-changes?surface=article");
  expect(list.data.items.filter((r: any) => r.subject_key === id)).toHaveLength(
    4,
  );
  expect(
    list.data.items.every(
      (r: any) =>
        !Object.hasOwn(r, "recipient_ids") && !Object.hasOwn(r, "document"),
    ),
  ).toBe(true);
  for (const suffix of [
    "?page=0",
    "?page=1.5",
    "?page=10001",
    "?surface=unknown",
    "?extra=true",
  ])
    expect((await call("admin/content-changes" + suffix)).status).toBe(400);
  expect((await call("admin/content-changes/" + randomUUID())).status).toBe(
    404,
  );
  expect(
    (
      await one(
        pool,
        "select has_table_privilege('authenticated','private.editorial_changes','select') allowed",
      )
    ).allowed,
  ).toBe(false);
  expect(
    mobileNotificationRoute("/admin?tab=content_changes&change=invalid"),
  ).toBe("/profile");
});

it("paginates content change history beyond the first 25 records", async () => {
  const before = (await call("admin/content-changes?surface=article")).data
    .total;
  await pool.query(
    "insert into private.articles(id,slug,revision,draft) values($1,$2,100,$3) on conflict(id) do update set revision=100",
    [id, slug, articleDoc],
  );
  const seeded: string[] = [];
  for (let revision = 5; revision <= 30; revision++) {
    const h = await one(
      pool,
      "insert into private.article_history(article_id,revision,action,document,reason,actor_id) values($1,$2,'draft',$3,$4,$5) returning id",
      [id, revision, articleDoc, privateMarker, f.people.admin.id],
    );
    const c = await one(
      pool,
      "insert into private.editorial_changes(surface,subject_key,revision,action,history_id,actor_id,recipient_ids) values('article',$1,$2,'draft',$3,$4,$5) returning id",
      [id, revision, h.id, f.people.admin.id, [f.people.admin.id]],
    );
    seeded.push(c.id);
  }
  const first = (await call("admin/content-changes?surface=article")).data,
    second = (await call("admin/content-changes?surface=article&page=2")).data,
    last = (await call("admin/content-changes?surface=article&page=999")).data;
  expect(first.total).toBe(before + 26);
  expect(first.items).toHaveLength(25);
  expect(
    new Set(
      [...first.items, ...second.items]
        .filter((r: any) => seeded.includes(r.id))
        .map((r: any) => r.id),
    ).size,
  ).toBe(26);
  expect(last.page).toBe(Math.ceil(first.total / 25));
  expect(last.items.length).toBe(((first.total - 1) % 25) + 1);
});
