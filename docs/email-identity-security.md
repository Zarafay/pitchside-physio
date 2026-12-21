# Verified email identity synchronization

A local Auth reproduction found that completing both email-change confirmations changed `auth.users.email` while `public.profiles.email` stayed at the old address. The original session still passed `/api/v1/me`; that response contained mismatched Auth/profile addresses. No `auth.email_changed` event existed. See `output/implementation/email-identity-reproduction.json` for the sanitized before-fix observations.

Migrations 66/67 make a changed verified Auth email update the application profile, revoke existing Auth sessions, and insert a self-only security outbox event plus audit row in the **same transaction**. Direct authenticated Auth changes and trusted Auth-admin changes both run this trigger. Actor is null because the trigger cannot establish the caller. Addresses and challenge tokens are absent from event metadata and the audit detail.

Supabase continues to own the old-address/new-address challenges. Both confirmation orders are tested against the actual local Auth service and captured Mailpit links. Confirming only one address leaves the identity and sessions unchanged. Replaying the links does not create another event. Existing access and refresh sessions are revoked when the verified identity changes; the application and Data API reject the old session. A new password login uses the new email, and password confirmation no longer fails from Auth/profile drift. A verification response may create a fresh Auth session after the database trigger; the guarantee concerns sessions that existed at the identity change.

A post-suite probe showed that Auth soft deletion also rewrites the email to an internal tombstone. Migration 67 excludes that transition: account closure retains ownership of profile anonymization and its completion event, and no false email-change event is emitted. A dedicated actual-Auth soft-deletion test plus the existing closure workflow tests cover this correction. The initial 723-test run preceded this correction; final verification records the exact later run separately.

The trigger rejects replacing an existing profile identity with an empty or unverified email. Duplicate-address rejection and outbox-insert failure leave the original Auth email, profile email and sessions intact. Runtime and browser database roles cannot update Auth users or directly execute this trigger. Normal metadata and unchanged-email writes do not produce change events. The migration refuses an existing active-profile/Auth mismatch so it cannot silently backfill unexplained identity changes.

The existing inbox/email pipeline sends the generic committed-change notice to the current verified profile address. The queued-email test holds its delivery until after the identity change, then checks the exact accepted SMTP recipient and matching Mailpit capture. This proves fresh destination selection for an unsent queued message; it does not retract already-started provider sends.

## Remaining work

This is an identity-consistency/security fix, **not a completed email settings feature**. The web/native request-and-confirm UI and password/MFA-gated application initiation are now implemented; see [email settings](email-settings.md) for the newer validation scope. The destination-specific former-address notice and provisional private evidence expiry are now implemented; see [former-address notice](former-email-notice.md). Closure survival and administrator purpose labels are implemented. Final retention policy and pending lifecycle acceptance remain open. Ordinary profile-destination races and restricted receipt locking are addressed in [send-time destination verification](email-send-destination.md). The notification catalog's complete old/new security-notice contract is not certified by merely finding this new producer. Auth challenge delivery is provider-owned and must remain separate from application event retries.

No cloud configuration, hosted deployment, real email, real payment or live push delivery was performed. Security mail in these checks is synthetic and stays in local Mailpit.

## Sources and verification

- Supabase [updateUser](https://supabase.com/docs/reference/javascript/auth-updateuser) documents the signed-in update flow and default confirmation of both addresses.
- Supabase [email templates](https://supabase.com/docs/guides/auth/auth-email-templates) distinguishes Auth challenges from optional security notifications; enabling a hosted notification is not implied by this local work.
- `tests/email-identity.test.ts` exercises the real local Auth/database/API/Data API and Mailpit. Final full regression passed **724/724 across 57 files**; the post-correction focused run passed **29/29 across three files**. API/web/mobile types passed. A populated 67-migration restore matched identity/event digests, function definition and enabled trigger. See `output/implementation/email-identity-verification.json` for exact reports and cleanup evidence.
