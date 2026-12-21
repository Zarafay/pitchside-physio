# Hosting and email

The Next.js site builds independently. The API and workers deliberately reject a hosted database today. A web build alone cannot provide accounts, live messages or email.

## Site and API

Use Node 24 and npm workspaces. Run `npm ci` and `npm run build` from the repository root. The Next.js app is in `apps/web`. Include the shared workspace outside that directory. Keep `output/planning/notification-event-catalog.v2.json` with the API. Run `python3 planning/build_notification_catalog.py --check` to verify it.

| Setting | Purpose |
| --- | --- |
| `API_ORIGIN` | Public HTTPS domain for the API at web build time. Supply the origin alone. The web build derives the API rewrite, direct map origin and secure conversation socket. The API host must serve all three. |
| `WEB_ORIGIN` | Exact canonical website origin for the future production API and workers. Controls browser access, Auth redirects, email links, map framing and conversation origins. Local mode rejects this override. |
| `EXPO_PUBLIC_API_URL` | Public mobile API base including the API path. Never include credentials. |
| `APP_ENV` | Runtime isolation. The existing database guard permits only local operation. |
| `DATABASE_URL` | Restricted runtime connection. Migration administration uses separate credentials. |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase endpoint, user-scoped API calls and privileged server operations. Keep the service role off all clients. |
| `RATE_LIMIT_SECRET` | Stable secret shared by API instances for rate limiting. |
| `AUTH_EMAIL_KEY_DIR` | Protected key directory for decrypting queued Auth deliveries. Only needed for the hook architecture. |
| `MAIL_FROM_ADDRESS` | Approved public sender. Configure an authorized domain and matching provider identity. |
| `LOCAL_SMTP_PORT`, `LOCAL_WORKER_MODE` | Local capture port and embedded or external local workers. |
| `LOCAL_DEMO_PASSWORD`, `LOCAL_DEMO_ADMIN_EMAIL` | Local seed and integration tests only. Never provision demo accounts on a public service. |

A production release needs a separately reviewed runtime for the API, durable workers, scheduler, WebSockets and file scanning. Review proxy trust, IP limits, secure cookie delivery, request sizes, upload handling and the map frame policy. Requests to the website use the same-origin API rewrite. Preserve browser Origin headers and cookies through it. Keep previews isolated from production data.

Prepare a reviewed hosted migration path, separate database identity, restricted runtime role, grants and storage policies. Verify the profile creation trigger, private buckets, MFA, backups and restore before accepting users. Local bootstrap commands assume local Supabase and must stay isolated.

## Supabase Auth

Set the hosted Auth Site URL to the canonical HTTPS web origin. Allow the exact paths `/verify-email` and `/reset-password` at that origin. Preserve the native callback only for supported mobile clients. The settings, support and notification links use the website. Recovery verification passes through Supabase before returning to the site.

Enable email authentication, signup confirmation and secure email changes. Match the app's six-digit OTP and 30-minute lifetime. Ensure signups are permitted if registration is open. Align rate limits with expected traffic. Verify MFA and the separate password-verification hook for security event reporting. Local configuration does not apply settings to a hosted project.

Choose one Auth delivery path.

1. **Managed Auth delivery.** Leave the Send Email hook off. Set up a transactional provider in Supabase custom SMTP with a verified sender, TLS, sending limits and delivery monitoring. Port the confirmation, recovery and email-change templates from `supabase/templates` to the dashboard. Review the synthetic footer and remove development wording. Preserve the code fields, the recovery confirmation URL for web, and both email-change codes. This bypasses the app's Auth queue, suppression, retry and delivery audit. Review those differences before launch.
2. **App-managed delivery.** Prepare the private schema, encryption extension, grants and `private.enqueue_auth_email(jsonb)` before enabling the Send Email hook. Restrict schema usage and execution to the Auth service as required. Populate the enabled `private.auth_email_settings` row, key reference and provider scope. Securely provision the corresponding public and private keys with rotation and restore procedures. Run a continuous worker with capacity, retry, queue-age and failure monitoring. Replace the local capture default and recipient-specific test routing with a reviewed production transport. Validate both destinations for secure email changes. A successful enqueue does not establish delivery.

Ordinary notifications and guest mail use application code in either case. The [local SMTP adapter](local-smtp.md) cannot provide general public delivery. Configure and verify these channels separately. Check sender authentication, SPF, DKIM, DMARC alignment, bounces, complaints and suppression handling. Test signup, resend, password reset on web and mobile, both email-change addresses, notifications and guest replies with controlled recipients after authorization. Never infer delivery from a generic reset or resend response.

See the Supabase documentation for [redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls), [Send Email hook behavior](https://supabase.com/docs/guides/auth/auth-hooks/send-email-hook) and [custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp).
