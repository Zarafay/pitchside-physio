import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import {
  policyDefaults,
  policyPageSlugs,
} from "../packages/contracts/src/policy-pages.ts";
import { isMobileDestination } from "../packages/contracts/src/navigation.ts";
let f: RefundFixture,
  original: any[] = [];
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
const read = (slug = "terms") => call(`admin/policy-pages/${slug}`);
const save = async (
  action: string,
  doc: any,
  revision: number,
  slug = "terms",
) =>
  call(`admin/policy-pages/${slug}/${action}`, {
    revision,
    document: doc,
    reason: "Synthetic policy editor verification",
  });
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 140, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  original = await rows(pool, "select * from private.policy_pages");
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.policy_page_history where actor_id=$1",
      [f.people.admin.id],
    );
    for (const slug of policyPageSlugs) {
      const row = original.find((r) => r.slug === slug);
      if (row)
        await pool.query(
          "update private.policy_pages set revision=$2,draft=$3,published=$4,published_revision=$5,published_at=$6,updated_at=$7 where slug=$1",
          [
            slug,
            row.revision,
            row.draft,
            row.published,
            row.published_revision,
            row.published_at,
            row.updated_at,
          ],
        );
      else
        await pool.query("delete from private.policy_pages where slug=$1", [
          slug,
        ]);
    }
    await cleanupRefundFixture(f);
  }
  await pool.end();
}, 30000);
it("requires current MFA admin for drafts, private history and mutations", async () => {
  for (const who of ["", "practitioner", "password"]) {
    for (const path of [
      "admin/policy-pages/terms",
      "admin/policy-pages/terms/history",
      "admin/policy-pages/terms/history/00000000-0000-4000-8000-000000000000",
    ])
      expect((await call(path, undefined, who)).status).toBe(who ? 403 : 401);
    for (const action of ["draft", "publish", "restore"])
      expect(
        (await call(`admin/policy-pages/terms/${action}`, {}, who)).status,
      ).toBe(who ? 403 : 401);
  }
});
it("keeps drafts private and publishes only the selected page, with stale-save conflicts", async () => {
  const before = (await call("policy-pages/terms", undefined, "")).data,
    privacy = (await call("policy-pages/privacy", undefined, "")).data;
  const current = (await read()).data,
    doc = { ...policyDefaults.terms, title: "Synthetic private draft title" };
  const drafted = await save("draft", doc, current.revision);
  expect(drafted.status).toBe(200);
  expect((await call("policy-pages/terms", undefined, "")).data).toEqual(
    before,
  );
  expect((await save("publish", doc, current.revision)).status).toBe(409);
  const published = await save("publish", doc, drafted.data.revision);
  expect(published.status).toBe(200);
  const publicRead = await call("policy-pages/terms", undefined, "");
  expect(publicRead.headers.get("cache-control")).toBe("no-store");
  expect(publicRead.data.document).toEqual(doc);
  expect(Object.keys(publicRead.data).sort()).toEqual([
    "document",
    "published_at",
    "revision",
    "slug",
  ]);
  expect((await call("policy-pages/privacy", undefined, "")).data).toEqual(
    privacy,
  );
  expect((await read()).headers.get("cache-control")).toBe("no-store");
});
it("rejects malformed documents, unknown pages, blank sections and oversized content", async () => {
  const current = (await read()).data;
  for (const doc of [
    { ...policyDefaults.terms, title: " " },
    { ...policyDefaults.terms, sections: [] },
    {
      ...policyDefaults.terms,
      sections: Array.from({ length: 31 }, () => ({ heading: "h", body: "b" })),
    },
    {
      ...policyDefaults.terms,
      sections: [{ heading: "h", body: "x".repeat(12001) }],
    },
    {
      ...policyDefaults.terms,
      sections: Array.from({ length: 10 }, () => ({
        heading: "h",
        body: "x".repeat(11000),
      })),
    },
    { ...policyDefaults.terms, html: "<script>bad</script>" },
  ])
    expect((await save("draft", doc, current.revision)).status).toBe(400);
  expect((await call("policy-pages/unknown", undefined, "")).status).toBe(400);
  expect((await read()).data.revision).toBe(current.revision);
});
it("records section order and all revisions, previews/restores only matching-page history", async () => {
  const current = (await read()).data;
  const first = await save(
    "draft",
    {
      ...policyDefaults.terms,
      sections: [...policyDefaults.terms.sections].reverse(),
    },
    current.revision,
  );
  expect(first.status).toBe(200);
  const history = await call("admin/policy-pages/terms/history");
  const entry = history.data.items.find(
    (h: any) => h.revision === first.data.revision,
  );
  expect(entry.action).toBe("draft");
  expect(entry.reason).toBe("Synthetic policy editor verification");
  expect(entry.document).toBeUndefined();
  const detail = await call(`admin/policy-pages/terms/history/${entry.id}`);
  expect(detail.data.document.sections[0]).toEqual(
    policyDefaults.terms.sections[1],
  );
  expect(
    (await call(`admin/policy-pages/privacy/history/${entry.id}`)).status,
  ).toBe(404);
  const privacy = (await read("privacy")).data;
  expect(
    (
      await call("admin/policy-pages/privacy/restore", {
        revision: privacy.revision,
        reason: "Cross-page restore must be rejected",
        history_id: entry.id,
      })
    ).status,
  ).toBe(404);
  const publicBefore = (await call("policy-pages/terms", undefined, "")).data;
  const restored = await call("admin/policy-pages/terms/restore", {
    revision: first.data.revision,
    reason: "Restore prior draft without publication",
    history_id: entry.id,
  });
  expect(restored.status).toBe(200);
  expect(restored.data.draft).toEqual(detail.data.document);
  expect((await call("policy-pages/terms", undefined, "")).data).toEqual(
    publicBefore,
  );
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.audit where actor_id=$1 and event like 'policy_page.%'",
        [f.people.admin.id],
      )
    ).n,
  ).toBeGreaterThanOrEqual(4);
});
it("paginates history beyond twenty revisions and preserves concurrent edit protection", async () => {
  let current = (await read()).data;
  for (let i = 0; i < 21; i++) {
    const saved = await save(
      "draft",
      { ...policyDefaults.terms, title: `Synthetic policy revision ${i}` },
      current.revision,
    );
    expect(saved.status).toBe(200);
    current = saved.data;
  }
  const first = (await call("admin/policy-pages/terms/history")).data,
    second = (await call("admin/policy-pages/terms/history?page=2")).data;
  expect(first.items).toHaveLength(20);
  expect(second.items.length).toBeGreaterThan(0);
  expect(
    first.items.some((a: any) => second.items.some((b: any) => b.id === a.id)),
  ).toBe(false);
  const results = await Promise.all([
    save("draft", policyDefaults.terms, current.revision),
    save("draft", policyDefaults.terms, current.revision),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
});
it("denies revoked admins and direct client access to private documents", async () => {
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect((await read()).status).toBe(403);
    expect((await save("publish", policyDefaults.terms, 0)).status).toBe(403);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  for (const role of ["anon", "authenticated", "service_role"])
    for (const table of ["policy_pages", "policy_page_history"])
      expect(
        (
          await one(
            pool,
            "select has_table_privilege($1,$2,'SELECT') allowed",
            [role, `private.${table}`],
          )
        ).allowed,
      ).toBe(false);
});
it("supports every public policy destination without opening arbitrary routes", () => {
  for (const slug of policyPageSlugs)
    expect(isMobileDestination(`/policies/${slug}`)).toBe(true);
  expect(isMobileDestination("/policies")).toBe(true);
  expect(isMobileDestination("/policies/unknown")).toBe(false);
  expect(isMobileDestination("//policies/terms")).toBe(false);
});
