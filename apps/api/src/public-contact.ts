import { requestAddress } from "./runtime-config.ts";
import type { Express } from "express";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  contactTopics,
  contactConsentVersion,
} from "@pitchside/contracts/contact";
import { pool, one, transaction, ensure, AppError, type DB } from "./db.ts";
import { admins, emit } from "./events.ts";
import { consumeRateLimit, rateLimitKey } from "./rate-limit.ts";
import { provisionalPolicy } from "@pitchside/contracts/policies";
import { createContactCase } from "./support-cases.ts";

export const contactInput = z
  .object({
    request_id: z.uuid(),
    name: z.string().trim().min(2).max(100),
    email: z
      .email()
      .max(254)
      .transform((x) => x.toLowerCase()),
    topic: z.enum(contactTopics),
    message: z.string().trim().min(10).max(4000),
    consent: z.literal(true),
    website: z.string().max(200).default(""),
  })
  .strict();

export async function submitContact(input: unknown, ip: string) {
  const v = contactInput.parse(input);
  ensure(!v.website, 400, "Please check the form and try again.");
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        v.name,
        v.email,
        v.topic,
        v.message,
        contactConsentVersion,
      ]),
    )
    .digest("hex");
  return transaction(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `contact:${v.request_id}`,
    ]);
    const prior = await one(
      db,
      "select id,request_hash from private.support_contacts where request_id=$1",
      [v.request_id],
    );
    if (prior) {
      ensure(
        prior.request_hash === hash,
        409,
        "This submission changed. Start a new enquiry.",
      );
      return { reference: prior.id, status: "received" };
    }
    // Budgets commit independently: an intake/event failure must not reset abuse protection.
    for (const [scope, subject, capacity, seconds] of [
      ["contact:ip:v1", ip, provisionalPolicy.contactIpPerMinute, 60],
      [
        "contact:email:v1",
        v.email,
        provisionalPolicy.contactEmailPerHour,
        3600,
      ],
    ] as const) {
      const budget = await consumeRateLimit(
        pool,
        rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, subject),
        capacity,
        seconds,
      );
      if (!budget.allowed)
        throw new AppError(429, "Too many enquiries. Please try again later.");
    }
    const id = randomUUID();
    await emit(
      db,
      "support.contact_received",
      "support_contact",
      id,
      null,
      await admins(db, "support"),
    );
    const event = await one(
      db,
      "select id from private.outbox where resource_type='support_contact' and resource_id=$1 and event_type='support.contact_received'",
      [id],
    );
    await db.query(
      "insert into private.support_contacts(id,request_id,request_hash,event_id,name,email,topic,message,consent_version) values($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        id,
        v.request_id,
        hash,
        event.id,
        v.name,
        v.email,
        v.topic,
        v.message,
        contactConsentVersion,
      ],
    );
    await createContactCase(db, id);
    return { reference: id, status: "received" };
  });
}

export async function contactNoticeContext(db: DB, e: any, uid: string) {
  if (
    e.event_type !== "support.contact_received" ||
    e.resource_type !== "support_contact" ||
    e.actor_id !== null ||
    !e.recipient_ids?.includes(uid)
  )
    return null;
  const row = await one(
    db,
    `select 1 from private.support_contacts c join public.profiles p on p.id=$3
    where c.id=$1 and c.event_id=$2 and private.has_staff_permission(p.id,'support') and p.account_state='active' and p.verification_status<>'suspended'`,
    [e.resource_id, e.id, uid],
  );
  return row
    ? {
        href: `/support-cases?id=${e.resource_id}`,
        body: "A new contact enquiry is ready for review. Open the support workspace to read it securely. Check the submitted address and mailbox verification status in the secure case.",
      }
    : null;
}
export function publicContactRoutes(app: Express) {
  app.post("/api/v1/contact", async (req, res) => {
    res
      .status(201)
      .json(
        await submitContact(
          req.body,
          requestAddress(req),
        ),
      );
  });
}
