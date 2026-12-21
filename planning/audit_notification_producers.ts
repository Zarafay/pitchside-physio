/** Structural producer inventory. Does not certify event execution, complete
 * audiences, current access checks, UI links or real provider delivery. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";
import { pool, rows } from "../apps/api/src/db.ts";

const catalog = JSON.parse(
  fs.readFileSync("output/planning/notification-event-catalog.v2.json", "utf8"),
);
const literalInventory = JSON.parse(
  fs.readFileSync(
    "output/implementation/notification-source-inventory.json",
    "utf8",
  ),
);
type Evidence = {
  kind: string;
  file?: string;
  line?: number;
  expression?: string;
  via?: string;
  sha256?: string;
  function?: string;
  triggers?: unknown;
  review?: string;
};
const found = new Map<string, Evidence[]>(),
  unresolved: any[] = [],
  forwarding: any[] = [];
const add = (event: string, evidence: Evidence) =>
  found.set(event, [...(found.get(event) ?? []), evidence]);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function files(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((d) =>
      d.isDirectory()
        ? files(path.join(dir, d.name))
        : d.name.endsWith(".ts")
          ? [path.join(dir, d.name)]
          : [],
    );
}
// Manually traced finite expressions. These are source-review facts, not test
// coverage claims. The audit fails if the source contract markers disappear.
const dynamic: Record<
  string,
  {
    events: string[];
    markers: string[];
    guardFiles?: Record<string, string[]>;
    review: string;
  }
> = {
  'apps/api/src/student-profiles.ts|"student_profile." + action': {
    events: ['student_profile.submitted','student_profile.reviewed','student_profile.more_information'],
    markers: ['action: "submitted" | "reviewed" | "more_information"', 'insert into private.student_profile_history', 'await recordChange(db, record, id, "submitted")', 'v.status === "reviewed" ? "reviewed" : "more_information"'],
    review: 'Five-field student submission and two permitted review outcomes append revision history and outbox atomically. Delivery authorization rechecks current student revision and verifier permissions; browser and runtime evidence is recorded separately.'
  },
  "apps/api/src/account-status.ts|type": {
    events: ["account.suspended", "account.restored"],
    markers: [
      'const type = suspended ? "account.suspended" : "account.restored"',
      "insert into private.account_status_changes",
      "await emit(db, type,",
    ],
    review:
      "Locked account status transition records a receipt before the two-state notification. Source presence does not certify all suspension/restoration outcomes.",
  },
  "apps/api/src/flag-notifications.ts|eventType": {
    events: [
      "assigned",
      "unassigned",
      "review_updated",
      "resolved",
      "overdue",
    ].map((x) => `moderation.flag_${x}`),
    markers: [
      "if (!flagEvents.has(eventType))",
      "insert into private.moderation_flag_notices",
      '"moderation.flag_overdue"',
    ],
    guardFiles: {
      "apps/api/src/admin-flags.ts": [
        '"moderation.flag_assigned"',
        '"moderation.flag_unassigned"',
        '"moderation.flag_review_updated"',
        '"moderation.flag_resolved"',
        "await recordFlagNotice(",
      ],
    },
    review:
      "Five permitted notice types have actual assignment/review/resolution and overdue scheduler call sites. Current audience and immutable receipt checks are tested separately.",
  },
  "apps/api/src/editorial-notifications.ts|`editorial.${surface}_${action}`": {
    events: ["content", "policy", "article"].flatMap((surface) =>
      [
        "draft",
        "publish",
        "restore",
        ...(surface === "article" ? ["unpublish"] : []),
      ].map((action) => `editorial.${surface}_${action}`),
    ),
    markers: [
      "surface: EditorialSurface",
      "action: EditorialAction",
      "insert into private.editorial_changes",
    ],
    guardFiles: {
      "apps/api/src/admin-content-trust.ts": [
        "await recordEditorialChange(",
        '"content"',
      ],
      "apps/api/src/policy-pages.ts": [
        "await recordEditorialChange(",
        '"policy"',
      ],
      "apps/api/src/articles.ts": [
        "await recordEditorialChange(",
        '"article"',
        '"unpublish"',
      ],
      "packages/contracts/src/editorial.ts": [
        'action !== "unpublish" || surface === "article"',
      ],
    },
    review:
      "Ten finite CMS/policy/article lifecycle combinations are traced from editor commands to immutable receipts. Article alone supports unpublish; code presence is not delivery certification.",
  },
  "apps/api/src/auth-email-operations.ts|incident:kind": {
    events: ["ops.queue_lag", "ops.email_blocked"],
    markers: [
      '["ops.queue_lag", sample.lag]',
      '["ops.email_blocked", sample.blocked]',
      'component: "auth_email"',
      "await observeIncident(db, {",
    ],
    review:
      "Actual Auth queue overdue and blocked observations feed the versioned incident lifecycle.",
  },
  "apps/api/src/email-capacity-monitor.ts|incident:kind": {
    events: ["ops.queue_lag", "ops.email_blocked"],
    markers: [
      '["ops.email_blocked", "availability"]',
      '["ops.queue_lag", "observer"]',
      'component: "email_capacity"',
      "await observeIncident(db, {",
    ],
    review:
      "Observed provider capacity and observer liveness feed the incident lifecycle independently of message sends.",
  },
  "apps/api/src/security-activity.ts|events[action]": {
    events: [
      "auth.activity_recognised",
      "auth.activity_reported",
      "auth.security_review_started",
      "auth.security_review_resolved",
    ],
    markers: [
      "const events = {",
      "action: keyof typeof events",
      "insert into private.security_activity_transitions",
      "await record(db, row, v.action, u.id)",
      'await record(db, row, "review", actor)',
      'await record(db, updated, "resolve", u.id, v.public_note)',
    ],
    guardFiles: {
      "supabase/migrations/202612080143_security_activity_reports.sql": [
        "private.can_read_security_activity_notice",
        "e.recipient_ids=array[uid]",
      ],
    },
    review:
      "Finite owner recognise/report and MFA-admin review/resolve transitions. Locked versioned report, exact Auth-owned source and immutable outbox receipt. This source inventory does not certify broader account-risk detection or production delivery.",
  },
  "apps/api/src/guest-email-operations.ts|incident:kind": {
    events: ["ops.queue_lag", "ops.email_blocked"],
    markers: [
      "export async function observeGuestEmail(",
      "for (const [kind, failing] of [",
      '["ops.queue_lag", sample.lag]',
      '["ops.email_blocked", sample.blocked]',
      'component: "guest_email"',
      "await observeIncident(db, {",
    ],
    review:
      "Reviewed two-entry tuple connects actual guest email lag and held-delivery observations to the incident lifecycle. Focused detector/recovery tests exist separately; source inventory alone does not certify runtime delivery.",
  },
  "apps/api/src/support-cases.ts|eventType": {
    events: ["support.case_assigned", "support.case_status_changed"],
    markers: [
      "const eventType =",
      'v.action === "assign"',
      '"support.case_assigned"',
      '"support.case_status_changed"',
      "insert into private.support_case_transitions",
    ],
    guardFiles: {
      "supabase/migrations/202612060091_support_notice_binding.sql": [
        "private.can_read_support_notice",
      ],
    },
    review:
      "Versioned assignment/status commands emit atomically with immutable transitions. Recipient eligibility binds the exact event and current case version; this does not implement response deadlines or verified guest replies.",
  },
  "apps/api/src/domain.ts|`message.${c.kind}_released`": {
    events: ["fixture", "booking", "role", "support"].map(
      (x) => `message.${x}_released`,
    ),
    markers: ["async function releaseMessage"],
    guardFiles: {
      "supabase/migrations/202612020001_core.sql": [
        "kind in ('fixture','booking','role','support')",
      ],
    },
    review:
      "Conversation kind is constrained in the schema; releaseMessage emits after release and selects current recipients. This expansion alone does not prove each kind has a complete runtime test.",
  },
  "apps/api/src/routes-jobs.ts|`application.${status}`": {
    events: ["shortlisted", "unsuccessful", "withdrawn"].map(
      (x) => `application.${x}`,
    ),
    markers: [
      '.enum(["shortlisted", "unsuccessful", "withdrawn"])',
      "a.practitioner_id === u.id",
      "await manages(db, u, j)",
    ],
    review:
      "Route validates a finite status enum and checks applicant withdrawal versus current manager authority before the committed transition.",
  },
  "apps/api/src/ownership-lifecycle.ts|`organisation.ownership_${status}`": {
    events: ["accepted", "declined", "revoked", "expired"].map(
      (x) => `organisation.ownership_${x}`,
    ),
    markers: ['status: "accepted" | "declined" | "revoked" | "expired"'],
    review:
      "Typed lifecycle helper called by validated ownership routes and maintenance; separate current-authority checks remain required.",
  },
  "apps/api/src/invitation-lifecycle.ts|`organisation.invite_${status}`": {
    events: ["organisation.invite_expired", "organisation.invite_revoked"],
    markers: ['const status = i.expired ? "expired" : "revoked"'],
    review:
      "Maintenance chooses the two terminal states after current validity/expiry checks and forwards through emitInvitation.",
  },
  "apps/api/src/credential-notifications.ts|phase.type": {
    events: ["credential.expired", "credential.expiry_reminder"],
    markers: [
      'type: "credential.expired"',
      'type: "credential.expiry_reminder"',
    ],
    review:
      "Finite credential phase function selects expiry versus reminder under current credential/replacement checks.",
  },
  "apps/api/src/scheduler.ts|phase.type": {
    events: [
      "booking.reminder",
      "booking.completion_requested",
      "booking.completion_reminder",
      "booking.nonresponse_escalated",
    ],
    markers: ["bookingNotificationPhase"],
    guardFiles: {
      "apps/api/src/booking-notifications.ts": [
        '"booking.reminder"',
        '"booking.completion_requested"',
        '"booking.completion_reminder"',
        '"booking.nonresponse_escalated"',
      ],
    },
    review:
      "Scheduler uses the finite booking phase function; timings remain provisional policy.",
  },
  "apps/api/src/payments/provider-events.ts|next[2]": {
    events: ["payment.failed", "payment.processing", "payment.action_required"],
    markers: [
      "const next = mapping[e.event_type]",
      '"payment.failed"',
      '"payment.processing"',
      '"payment.action_required"',
    ],
    review:
      "Provider event mapping emits a validated transition after original attempt/account/state checks. Offline SDK evidence does not establish live account integration.",
  },
  "apps/api/src/payments/provider-disputes.ts|type": {
    events: ["chargeback.closed", "chargeback.opened"],
    markers: [
      "const type = closedDisputeStatuses.has(p.status)",
      '"chargeback.closed"',
      '"chargeback.opened"',
    ],
    review:
      "Current provider observation chooses open/closed notification; this does not establish full dispute settlement or evidence submission.",
  },
  "apps/api/src/payments/provider-balances.ts|type": {
    events: ["chargeback.funds_withdrawn", "chargeback.funds_reinstated"],
    markers: [
      'row.reporting_category === "dispute"',
      '"chargeback.funds_withdrawn"',
      '"chargeback.funds_reinstated"',
    ],
    review:
      "Immutable added balance entries select the event; financial resolution is a separate workflow.",
  },
  "apps/api/src/routes-payers.ts|event": {
    events: [
      "organisation.payer_expired",
      "organisation.payer_declined",
      "organisation.payer_cancelled",
    ],
    markers: [
      "const event =",
      '"organisation.payer_expired"',
      '"organisation.payer_declined"',
      '"organisation.payer_cancelled"',
    ],
    review:
      "closeRequest selects the terminal payer phase before updating current recipients.",
  },
  "apps/api/src/unfilled-fixtures.ts|unfilledReminderEvent": {
    events: ["job.unfilled_reminder"],
    markers: ['export const unfilledReminderEvent = "job.unfilled_reminder"'],
    review:
      "Constant passed by the version/state-guarded unfilled-fixture scheduler.",
  },
};
const wrappers = {
  emitBookingDetails: {
    file: "apps/api/src/booking-detail-changes.ts",
    argument: 3,
  },
  notice: { file: "apps/api/src/operational-incidents.ts", argument: 2 },
  emitCleanup: { file: "apps/api/src/case-file-cleanup.ts", argument: 2 },
  emitCaseFile: { file: "apps/api/src/case-files.ts", argument: 2 },
  emitInvitation: { file: "apps/api/src/invitation-lifecycle.ts", argument: 1 },
  announce: {
    file: "apps/api/src/payments/payment-cancellations.ts",
    argument: 2,
  },
};
const forwardingSites = new Set([
  "apps/api/src/booking-detail-changes.ts|event",
  "apps/api/src/operational-incidents.ts|type",
  "apps/api/src/operational-incidents.ts|v.kind",
  "apps/api/src/case-file-cleanup.ts|type",
  "apps/api/src/case-files.ts|type",
  "apps/api/src/invitation-lifecycle.ts|type",
  "apps/api/src/payments/payment-cancellations.ts|type",
]);
function literalNames(node: ts.Expression): string[] | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return [node.text];
  if (ts.isParenthesizedExpression(node)) return literalNames(node.expression);
  if (ts.isConditionalExpression(node)) {
    const a = literalNames(node.whenTrue),
      b = literalNames(node.whenFalse);
    return a && b ? [...new Set([...a, ...b])] : null;
  }
  return null;
}
let emitCalls = 0;
for (const file of files("apps/api/src")) {
  const text = fs.readFileSync(file, "utf8"),
    source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function walk(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text;
      // Count actual incident source observations, not every kind admitted by
      // the generic lifecycle schema. Backup/security kinds without a detector
      // must remain missing rather than becoming false producer coverage.
      if (callee === "observeIncident") {
        const observation = node.arguments[1];
        const property =
          observation && ts.isObjectLiteralExpression(observation)
            ? observation.properties.find(
                (p) =>
                  (ts.isPropertyAssignment(p) ||
                    ts.isShorthandPropertyAssignment(p)) &&
                  p.name.getText(source) === "kind",
              )
            : undefined;
        const names =
          property && ts.isPropertyAssignment(property)
            ? literalNames(property.initializer)
            : null;
        const evidence = {
          kind: "incident_source_observation",
          file,
          line:
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1,
          sha256: hash(text),
          via: "apps/api/src/operational-incidents.ts",
          review:
            "Concrete detector calls the versioned incident boundary; schema-only supported kinds are excluded. Runtime, delivery and external-provider acceptance require separate verification.",
        };
        if (names) names.forEach((name) => add(name, evidence));
        else {
          const expression =
            property && ts.isShorthandPropertyAssignment(property)
              ? property.name.text
              : property && ts.isPropertyAssignment(property)
                ? property.initializer.getText(source)
                : "";
          const key = `${file}|incident:${expression}`,
            review = dynamic[key];
          if (review) {
            for (const marker of review.markers)
              if (!text.includes(marker))
                throw Error(`Manual incident source review is stale: ${key}`);
            review.events.forEach((name) =>
              add(name, { ...evidence, review: review.review }),
            );
          } else unresolved.push(evidence);
        }
      }
      const wrapper = wrappers[callee as keyof typeof wrappers];
      if (
        callee === "emit" ||
        (wrapper &&
          (!["announce", "notice"].includes(callee) || wrapper.file === file))
      ) {
        const argument =
          node.arguments[callee === "emit" ? 1 : wrapper!.argument];
        if (!argument) throw Error(`Missing event argument in ${file}`);
        const expression = argument.getText(source),
          key = `${file}|${expression}`;
        const evidence: Evidence = {
          kind: callee === "emit" ? "api_emit" : "api_forwarding_call",
          file,
          line:
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1,
          expression,
          sha256: hash(text),
          ...(wrapper ? { via: wrapper.file } : {}),
        };
        if (callee === "emit") emitCalls++;
        const names = literalNames(argument),
          review = dynamic[key];
        if (names) names.forEach((n) => add(n, evidence));
        else if (review) {
          for (const marker of review.markers)
            if (!text.includes(marker))
              throw Error(`Manual source review is stale: ${key}`);
          for (const [f, markers] of Object.entries(review.guardFiles ?? {})) {
            const body = fs.readFileSync(f, "utf8");
            for (const marker of markers)
              if (!body.includes(marker))
                throw Error(`Guard review is stale: ${f}`);
          }
          review.events.forEach((n) =>
            add(n, {
              ...evidence,
              kind: "reviewed_finite_dynamic_emit",
              review: review.review,
            }),
          );
        } else if (forwardingSites.has(key)) forwarding.push(evidence);
        else unresolved.push(evidence);
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(source);
}
let databaseFunctions: any[] = [];
let databaseSnapshot: any;
try {
  const checks = await rows(
    pool,
    "select pg_get_constraintdef(oid) definition from pg_constraint where conrelid='public.conversations'::regclass and contype='c' and pg_get_constraintdef(oid) like '%kind%'",
  );
  const kinds = [
    ...new Set(
      checks.flatMap((c) =>
        [...c.definition.matchAll(/'([^']+)'::text/g)].map((m: any) => m[1]),
      ),
    ),
  ].sort();
  if (
    JSON.stringify(kinds) !==
    JSON.stringify(["booking", "fixture", "role", "support"])
  )
    throw Error("Conversation kind expansion requires a fresh review");
  databaseSnapshot = {
    migrations: (
      await rows(pool, "select count(*)::int n from private.applied_migrations")
    )[0].n,
    conversation_kind_checks: checks,
  };
  databaseFunctions = await rows(
    pool,
    `select p.proname,p.prosrc,
    coalesce((select jsonb_agg(jsonb_build_object('schema',n2.nspname,'table',c.relname,'trigger',t.tgname,'enabled',t.tgenabled)) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n2 on n2.oid=c.relnamespace where t.tgfoid=p.oid and not t.tgisinternal),'[]'::jsonb) triggers
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.prosrc ilike '%insert into private.outbox%' order by p.proname`,
  );
  for (const f of databaseFunctions) {
    let names = [
      ...f.prosrc.matchAll(
        /insert\s+into\s+private\.outbox\s*\([^;]+?\)\s*values\s*\(\s*'([a-z_.]+)'\s*,/gi,
      ),
    ].map((m: any) => m[1]);
    if (f.proname === "replacement_job_transition")
      names = [...f.prosrc.matchAll(/event_name\s*:=\s*'([a-z_.]+)'/g)].map(
        (m: any) => m[1],
      );
    if (f.proname === "emit_staff_invitation_history") {
      const actions = [
        "accepted",
        "created",
        "declined",
        "expired",
        "resent",
        "revoked",
      ];
      const constraints = await rows(
        pool,
        "select pg_get_constraintdef(oid) definition from pg_constraint where conrelid='private.staff_invitation_history'::regclass and contype='c' and pg_get_constraintdef(oid) like '%action%'",
      );
      const actual = [
        ...new Set(
          constraints.flatMap((c) =>
            [...c.definition.matchAll(/'([^']+)'::text/g)].map(
              (m: any) => m[1],
            ),
          ),
        ),
      ].sort();
      if (
        JSON.stringify(actual) !== JSON.stringify(actions) ||
        !f.prosrc.includes("'staff.invitation_'||new.action") ||
        !f.triggers.some(
          (t: any) =>
            t.schema === "private" &&
            t.table === "staff_invitation_history" &&
            t.trigger === "staff_invitation_event" &&
            ["O", "A"].includes(t.enabled),
        )
      )
        throw Error(
          "Staff invitation source expansion requires a fresh schema/trigger review",
        );
      names = actions.map((action) => `staff.invitation_${action}`);
      databaseSnapshot.staff_invitation_action_checks = constraints;
    }
    if (!names.length)
      unresolved.push({
        kind: "database_dynamic_outbox_insert",
        function: f.proname,
      });
    for (const event of names)
      add(event, {
        kind: "current_database_outbox_insert",
        function: f.proname,
        sha256: hash(f.prosrc),
        triggers: f.triggers,
      });
  }
} finally {
  await pool.end();
}
const providerOwned = new Set([
  "auth.verification_requested",
  "auth.password_reset_requested",
  // Actual local Auth double-confirmation flow: tests/email-identity.test.ts.
  // Application request/confirm UI and former-address completion notice remain open.
  "auth.email_change_requested",
]);
const inventory = new Map(
  literalInventory.events.map((e: any) => [e.event_type, e]),
);
const output = catalog.events.map((e: any) => ({
  event_type: e.event_type,
  catalog_annotation: e.status,
  finding: found.has(e.event_type)
    ? "producer_source_located_runtime_scope_requires_verification"
    : providerOwned.has(e.event_type)
      ? "provider_owned_auth_flow"
      : "no_producer_located_in_reviewed_paths",
  producer_evidence: found.get(e.event_type) ?? [],
  test_literal_references:
    (inventory.get(e.event_type) as any)?.literal_references.tests ?? [],
}));
const currentEvents = new Set(catalog.events.map((e: any) => e.event_type));
const report = {
  generated_at: new Date().toISOString(),
  scope:
    "Structural API call sites, manually traced finite dynamic expressions and current local database function/trigger metadata. Not per-event runtime, recipient, privacy, UI, timing or provider certification. Test references may be fixtures/guards, not assertions. Catalog annotations are retained as historical planning metadata, not treated as truth.",
  catalog_sha256: hash(
    fs.readFileSync(
      "output/planning/notification-event-catalog.v2.json",
      "utf8",
    ),
  ),
  catalog_events: output.length,
  database_snapshot: databaseSnapshot,
  emit_call_sites: emitCalls,
  events_with_producer_source: output.filter(
    (e: any) => e.producer_evidence.length,
  ).length,
  provider_owned: output
    .filter((e: any) => e.finding === "provider_owned_auth_flow")
    .map((e: any) => e.event_type),
  no_producer_located: output
    .filter((e: any) => e.finding === "no_producer_located_in_reviewed_paths")
    .map((e: any) => e.event_type),
  unresolved_expressions: unresolved,
  forwarding_sites: forwarding,
  producers_outside_catalog: [...found.keys()].filter(
    (k) => !currentEvents.has(k),
  ),
  events: output,
  release_ready: false,
};
fs.writeFileSync(
  "output/implementation/notification-producer-audit.json",
  JSON.stringify(report, null, 2) + "\n",
);
console.log(
  JSON.stringify(
    {
      catalog: report.catalog_events,
      producer_sources: report.events_with_producer_source,
      provider_owned: report.provider_owned,
      no_producer: report.no_producer_located,
      unresolved: report.unresolved_expressions,
      outside_catalog: report.producers_outside_catalog,
    },
    null,
    2,
  ),
);
if (unresolved.length || report.producers_outside_catalog.length)
  process.exitCode = 1;
