# Negative bank payouts

Stripe represents a bank debit covering a negative provider balance as a payout with a negative amount and the same payout lifecycle events. The positive-only observer and database constraint rejected that valid provider state. See [Stripe negative payout documentation](https://docs.stripe.com/payouts#negative-payouts).

Migration 111 changes the private amount constraint to nonzero. The provider projection accepts signed PostgreSQL integers; zero, fractions, overflow, wrong payout identity and live-mode objects remain rejected. The immutable amount guard prevents either magnitude or sign from changing after the first verified observation. Reconciliation still performs only scoped provider GETs and never initiates a bank debit or changes a booking's payment ledger.

Shared web/mobile cards show the signed amount and bank direction. A negative `paid` status is presented as provider-reported debit completion, not a credit arriving. Dates use “Provider debit date.” Failed/canceled guidance does not claim the negative balance was resolved. Practitioner and administrator wording identifies whose bank account is involved.

The existing six payout event types retain their current revision, recipient, access and delivery guards. Negative observations generate debit-specific notification titles and email bodies; administrator notices do not describe the practitioner's balance as the administrator's own. Sensitive bank identity, failure details and raw provider objects remain excluded.

## Local acceptance

The final checkpoint is recorded in `output/implementation/bank-debit-verification.json`. It includes signed callback/current-read transitions through pending, in-transit, paid, date update, failed and canceled; exact local SMTP subject/body checks for owner and administrator; stale-notice revocation; unchanged booking payments; signed safe HTTP/export projections; sign-flip rejection; restricted-runtime commits for positive and negative amounts; and discovery regression. Web and 390px Expo-web notification links reached payout settings, and integrated mobile Back returned to Updates. Screenshots are in `output/design/bank-debit-web.jpg` and `output/design/bank-debit-mobile.jpg`.

The populated local restore includes one positive and one negative payout with their hints/transitions, migration 111, constraints, row digests, access and immutable guards. The isolated restore database and fixture credentials are removed after verification. This is not live bank, physical-device, retention-policy or production recovery acceptance.

## Remaining gates

Connected-account offboarding and nonzero closure-retention acceptance remain open: the current account-closure hold deliberately blocks users with a started Connect account. No provider account deletion or weakening of that hold is implemented here. Scan receipt retention/erasure, recovery/load policy, recent whole-suite regression, actual provider acceptance and signed Android/iOS validation remain separate release gates. The application stays local-only.
