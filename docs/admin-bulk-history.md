# Saved bulk action history

Admin → Governance → Bulk action history lists committed bulk operations, with My actions / All administrators and action filters. Users also links to this history; completed bulk results link directly to their saved record. List filters, page and composite actor/operation identity are URL-backed, so reload and back navigation preserve context.

Each detail shows the recorded per-account outcome, changed/skipped counts, administrator, Ireland timestamp and reason. Current account access is loaded separately. Reading or refreshing a record never repeats the original action. Migration 194 stores reasons for new receipts; older receipts show an explicit missing-reason explanation rather than reconstructed notes. These are completed receipts, not a queue of pending jobs or automatic retry controls.

Both endpoints require current MFA administrator authority and audited reads. The list is bounded to 25 rows, detail to the original 50-account selection. Incomplete receipts are excluded; list responses omit reason, target payloads and request hashes. Detail also omits generated moderation/badge record IDs. Cache-Control is no-store. Composite identity prevents different actors' matching operation IDs from colliding.

Verification: 14 maintained tests across history, existing bulk actions and bulk status passed. They cover auth/MFA denial, invalid filters, lost-response recovery, safe duplicate submission, current-vs-recorded state, read audit, 26-record pagination, ownership/action filtering, incomplete receipt exclusion, composite identity and historical null reasons. API/web/mobile types and web production build passed. Browser checked filtering, detail reload, back navigation with filters and 320px list/detail without horizontal overflow. Browser review used existing synthetic records without new mutations. No deployment or native app release was performed.

Remaining: full administrator governance, export/retention treatment for administrative history and wider admin parity. This increment does not establish overall production readiness.
