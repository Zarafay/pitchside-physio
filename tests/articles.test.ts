import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { isMobileDestination } from "../packages/contracts/src/navigation.ts";
let f: RefundFixture, media: string;
const id = randomUUID(),
  ids = [id],
  slug = "article-qa-" + id,
  reason = "Synthetic article publication verification";
const doc = {
  title: "Synthetic club planning guide",
  summary: "Private draft summary for local verification.",
  category: "Club guides",
  cover: "",
  cover_alt: "",
  sections: [
    {
      heading: "Arrange your cover",
      body: "A fixture checklist.\n\nConfirm the venue with your practitioner.",
    },
  ],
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
const save = (action: string, revision: number, extra: any = {}) =>
  call(`admin/articles/${id}/${action}`, { revision, reason, ...extra });
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 140, auth: 4, mfa: 3 });
  f = await createRefundFixture();
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.article_history where article_id=any($1::uuid[])",
      [ids],
    );
    await pool.query("delete from private.articles where id=any($1::uuid[])", [
      ids,
    ]);
    if (media)
      await pool.query("delete from private.content_media where id=$1", [
        media,
      ]);
    await cleanupRefundFixture(f, { resources: ids });
  }
  await pool.end();
}, 30000);
it("requires MFA administrator for editor, revisions and every mutation", async () => {
  for (const who of ["", "practitioner", "password"]) {
    for (const path of [
      "admin/articles",
      `admin/articles/${id}`,
      `admin/articles/${id}/history`,
      `admin/articles/${id}/history/${randomUUID()}`,
    ])
      expect((await call(path, undefined, who)).status).toBe(who ? 403 : 401);
    for (const action of ["draft", "publish", "unpublish", "restore"])
      expect(
        (await call(`admin/articles/${id}/${action}`, {}, who)).status,
      ).toBe(who ? 403 : 401);
  }
});
it("isolates private drafts and projects only the saved published version", async () => {
  const draft = await save("draft", 0, { slug, document: doc });
  expect(draft.status).toBe(200);
  expect(draft.data.revision).toBe(1);
  expect((await call("articles/" + slug, undefined, "")).status).toBe(404);
  expect((await call("articles?q=" + slug, undefined, "")).data.total).toBe(0);
  expect((await save("publish", 1, { document: doc })).status).toBe(400);
  expect((await save("publish", 1)).status).toBe(200);
  const published = await call("articles/" + slug, undefined, "");
  expect(published.data.document).toEqual(doc);
  expect(published.headers.get("cache-control")).toBe("no-store");
  expect(Object.keys(published.data).sort()).toEqual([
    "document",
    "published_at",
    "revision",
    "slug",
  ]);
  expect(
    (
      await save("draft", 2, {
        slug,
        document: { ...doc, title: "New private title" },
      })
    ).status,
  ).toBe(200);
  expect(
    (await call("articles/" + slug, undefined, "")).data.document.title,
  ).toBe(doc.title);
  expect(
    (await call("articles?q=New%20private%20title", undefined, "")).data.total,
  ).toBe(0);
  const card = (
    await call("articles?q=Synthetic%20club%20planning", undefined, "")
  ).data.items.find((x: any) => x.slug === slug);
  expect(card.title).toBe(doc.title);
  expect(card).not.toHaveProperty("draft");
  expect(card).not.toHaveProperty("reason");
});
it("rejects stale edits and protects stable slugs and article-scoped revisions", async () => {
  expect((await save("publish", 2)).status).toBe(409);
  expect(
    (await save("draft", 3, { slug: slug + "-changed", document: doc })).status,
  ).toBe(409);
  const duplicate = randomUUID();
  ids.push(duplicate);
  expect(
    (
      await call(`admin/articles/${duplicate}/draft`, {
        revision: 0,
        reason,
        slug,
        document: doc,
      })
    ).status,
  ).toBe(409);
  const history = (await call(`admin/articles/${id}/history`)).data;
  expect(history.total).toBe(3);
  const oldest = history.items[2];
  expect(
    (await call(`admin/articles/${id}/history/${oldest.id}`)).data.document,
  ).toEqual(doc);
  expect(
    (await call(`admin/articles/${randomUUID()}/history/${oldest.id}`)).status,
  ).toBe(404);
  expect((await save("restore", 3, { history_id: randomUUID() })).status).toBe(
    404,
  );
  expect(
    (await save("restore", 3, { history_id: oldest.id })).data.draft,
  ).toEqual(doc);
  const both = await Promise.all([
    save("draft", 4, { slug, document: { ...doc, title: "Concurrent one" } }),
    save("draft", 4, { slug, document: { ...doc, title: "Concurrent two" } }),
  ]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
});
it("makes unpublished articles unavailable without removing private revision history", async () => {
  expect((await save("unpublish", 5)).status).toBe(200);
  expect((await call("articles/" + slug, undefined, "")).status).toBe(404);
  expect((await save("unpublish", 6)).status).toBe(409);
  expect((await call(`admin/articles/${id}/history`)).data.total).toBe(6);
  expect(
    (await call("admin/articles?status=draft&q=Concurrent")).data.items.some(
      (r: any) => r.id === id,
    ),
  ).toBe(true);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.audit where resource_id=$1 and event like 'article.%'",
        [id],
      )
    ).n,
  ).toBe(6);
});
it("validates bounded content, safe image origins, alt text and list inputs", async () => {
  for (const document of [
    { ...doc, title: "" },
    { ...doc, sections: [] },
    { ...doc, cover: "javascript:alert(1)" },
    { ...doc, cover: "https://evil.example/image.jpg" },
    { ...doc, cover: "media:" + randomUUID() },
    {
      ...doc,
      cover: "https://res.cloudinary.com/demo/image/upload/sample.jpg",
    },
    { ...doc, extra: true },
    { ...doc, sections: Array(31).fill(doc.sections[0]) },
  ])
    expect((await save("draft", 6, { slug, document })).status).toBe(400);
  for (const suffix of [
    "?page=0",
    "?page=1.5",
    "?page=10001",
    "?q=" + "a".repeat(121),
    "?status=all",
  ])
    expect((await call("articles" + suffix, undefined, "")).status).toBe(400);
  expect((await call("admin/articles?status=invalid")).status).toBe(400);
  expect(
    (
      await save("draft", 6, {
        slug,
        document: {
          ...doc,
          cover: "media:" + randomUUID(),
          cover_alt: "Missing media",
        },
      })
    ).status,
  ).toBe(400);
  expect(isMobileDestination("/articles")).toBe(true);
  expect(isMobileDestination("/articles/club-guide?q=test")).toBe(true);
  expect(isMobileDestination("/articles/../admin")).toBe(false);
});
it("publishes local cover media only while referenced by a published article", async () => {
  const sharp = (await import("sharp")).default;
  const bytes = await sharp({
    create: { width: 900, height: 600, channels: 3, background: "#284e3d" },
  })
    .png()
    .toBuffer();
  const upload = await call("admin/content/media", {
    label: "Article QA image",
    mime: "image/png",
    content: bytes.toString("base64"),
  });
  expect(upload.status).toBe(201);
  media = upload.data.id;
  const image = () =>
    fetch("http://127.0.0.1:4100/api/v1/content/media/" + media);
  expect(
    (
      await save("draft", 6, {
        slug,
        document: {
          ...doc,
          cover: "media:" + media,
          cover_alt: "Synthetic green field",
        },
      })
    ).status,
  ).toBe(200);
  expect((await image()).status).toBe(404);
  expect((await save("publish", 7)).status).toBe(200);
  const visible = await image();
  expect(visible.status).toBe(200);
  expect(visible.headers.get("cross-origin-resource-policy")).toBe(
    "cross-origin",
  );
  expect((await save("draft", 8, { slug, document: doc })).status).toBe(200);
  expect((await image()).status).toBe(200);
  expect((await save("unpublish", 9)).status).toBe(200);
  expect((await image()).status).toBe(404);
});
it("paginates articles and revision history without leaking private document bodies", async () => {
  for (let i = 0; i < 13; i++) {
    const next = randomUUID();
    ids.push(next);
    await pool.query(
      "insert into private.articles(id,slug,revision,draft,published,published_revision,published_at) values($1,$2,1,$3,$3,1,now())",
      [next, "qa-" + next, { ...doc, title: "Pagination " + f.tag + " " + i }],
    );
  }
  const query = "?q=" + encodeURIComponent("Pagination " + f.tag),
    first = (await call("articles" + query, undefined, "")).data,
    last = (await call("articles" + query + "&page=999", undefined, "")).data;
  expect(first.total).toBe(13);
  expect(first.items.length).toBe(12);
  expect(last.page).toBe(2);
  expect(last.items.length).toBe(1);
  expect(new Set([...first.items, ...last.items].map((r) => r.id)).size).toBe(
    13,
  );
  for (let n = 10; n < 22; n++)
    expect((await save("draft", n, { slug, document: doc })).status).toBe(200);
  const h1 = (await call(`admin/articles/${id}/history`)).data,
    h2 = (await call(`admin/articles/${id}/history?page=999`)).data;
  expect(h1.total).toBe(22);
  expect(h1.items).toHaveLength(20);
  expect(h2.items).toHaveLength(2);
  expect(h2.page).toBe(2);
  expect(h1.items[0]).not.toHaveProperty("document");
  const permissions = await rows(
    pool,
    "select has_table_privilege('authenticated','private.articles','select') direct_articles,has_table_privilege('anon','private.article_history','select') direct_history",
  );
  expect(permissions[0]).toEqual({
    direct_articles: false,
    direct_history: false,
  });
});
