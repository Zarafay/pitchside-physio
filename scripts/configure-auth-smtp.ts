import { pool } from "../apps/api/src/db.ts";
import { loadSmtpConfiguration } from "../apps/api/src/smtp-configuration.ts";
const [email, ...actions] = process.argv.slice(2);
try {
  if (process.env.PITCHSIDE_DB_CONTEXT !== "admin")
    throw Error("Administrative local configuration context required.");
  const c = loadSmtpConfiguration();
  if (!c) throw Error("Private SMTP credentials are not configured.");
  if (!email || !c.recipients.includes(email.toLowerCase()))
    throw Error("Recipient is not in SMTP_ALLOWED_RECIPIENTS.");
  const allowed = [
    "signup",
    "invite",
    "magiclink",
    "recovery",
    "email_change",
    "email",
    "reauthentication",
  ];
  if (!actions.length || actions.some((a) => !allowed.includes(a)))
    throw Error("Provide valid Auth actions to enable.");
  await pool.query(
    `insert into private.smtp_auth_routes(recipient,provider_scope,actions,enabled) values($1,$2,$3,true)
 on conflict(recipient) do update set provider_scope=excluded.provider_scope,actions=excluded.actions,enabled=true,enabled_after=clock_timestamp()`,
    [
      email.toLowerCase(),
      JSON.stringify([c.host, c.port, c.user]),
      [...new Set(actions)],
    ],
  );
  console.log(
    JSON.stringify({
      enabled: true,
      recipient: email.toLowerCase(),
      actions,
      future_requests_only: true,
    }),
  );
} finally {
  await pool.end();
}
