import { pool, one } from "../apps/api/src/db.ts";
import { loadSmtpConfiguration } from "../apps/api/src/smtp-configuration.ts";
import { definitions } from "../apps/api/src/events.ts";
const [email, ...eventTypes] = process.argv.slice(2);
try {
  if (process.env.PITCHSIDE_DB_CONTEXT !== "admin")
    throw Error(
      "Run this local configuration tool in the admin database context.",
    );
  const c = loadSmtpConfiguration();
  if (!c) throw Error("Private SMTP credentials are not configured.");
  if (!email || !c.recipients.includes(email.toLowerCase()))
    throw Error("Recipient is not in SMTP_ALLOWED_RECIPIENTS.");
  if (
    !eventTypes.length ||
    eventTypes.length > 30 ||
    eventTypes.some((t) => !definitions.has(t))
  )
    throw Error("Provide 1–30 catalogued event types to enable.");
  const profile = await one(
    pool,
    "select id from public.profiles where lower(email)=$1",
    [email.toLowerCase()],
  );
  if (!profile) throw Error("Recipient must have a local Pitchside profile.");
  await pool.query(
    `insert into private.smtp_routes(user_id,recipient,provider_scope,enabled,event_types)
    values($1,$2,$3,true,$4) on conflict(user_id) do update set recipient=excluded.recipient,
    provider_scope=excluded.provider_scope,enabled=true,event_types=excluded.event_types,enabled_after=clock_timestamp()`,
    [
      profile.id,
      email.toLowerCase(),
      JSON.stringify([c.host, c.port, c.user]),
      [...new Set(eventTypes)],
    ],
  );
  console.log(
    JSON.stringify({
      enabled: true,
      recipient: email.toLowerCase(),
      event_types: eventTypes,
      future_events_only: true,
    }),
  );
} finally {
  await pool.end();
}
