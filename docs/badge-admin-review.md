# Badge history and rule preview

Implemented locally on 8 December 2026. Migration `202612080197_badge_review_indexes.sql` adds history and revocation-audit indexes. No deployment or provider configuration was changed.

## Award history

`GET /api/v1/admin/badge-awards` replaces the previous latest-100-awards payload. The badge-definition endpoint now returns definitions only. History uses 25-row pages with stable descending creation-time/ID ordering and a count from the same SQL snapshot. Filters are badge, recipient ID, source, revocation/block status and literal badge/account-name search. Invalid or unknown parameters are rejected; search text does not act as SQL wildcards.

The web admin uses its existing side filter drawer. Search, badge, source, state and page are encoded in the URL, so reload/back restore them. Every entry includes the original award reason, source, actor, date, rule revision when available, current definition activity, revocation time and staff-block state. A recorded revocation decision includes its administrator and reason. Automatic revocations explain the eligibility change; historical records without a decision explicitly say it was not recorded. Account workspace links and the existing revoke action remain available.

“Unrevoked” is a stored award state, not a promise that the recognition is publicly visible. Current profile/definition/audience checks still govern that separately.

## Unsaved rule preview

`POST /api/v1/admin/badges/:id/rules/preview` accepts the saved rule revision, proposed automatic flag, proposed rules and an optional account cursor. It validates the same constraints as saving, including practitioner-only review metrics and the rating/review-count dependency. A stale definition revision is rejected.

Each request reads at most 51 ordered accounts and returns at most 50, with the next cursor when needed. The preview shows account availability, audience match, actual metric values and individual condition results. Outcomes distinguish a new award, retained/removed automatic award, untouched manual award, staff block, ineligibility and paused automation. Inactive definitions or a proposed disabled automatic flag produce no changes. Results are live per page, not a durable snapshot or a reserved future outcome. Counts describe only the current page.

The worker and preview use the same metric SQL and eligibility function. Preview does not change rules, awards, worker cursors or notifications. It writes an audit of the administrator's preview request. Both preview and history require current MFA administrator authority and inherit no-store response headers. Rule-save and evaluation requests also recheck current authority inside their transaction.

The web preview appears before the reason/save controls, accepts unsaved form values without requiring a save reason, clears stale displayed results when conditions change and offers restart/next-page controls. It is an admin web feature; no native admin badge editor is claimed.

## Verification

- 8 new tests cover current MFA/role enforcement, non-mutating unsaved preview, exact metrics, manual/automatic/block outcomes, unpublished reviews and unavailable accounts, stale/invalid configurations, 126-record history pagination/filtering/tie ordering, recorded revocation decisions and preview pagination across more than 50 accounts.
- 24 existing badge-rule, content/trust and recognition-visibility tests also passed: 32 tests across four files in `.local/badge-review-tests-final.log`.
- All workspace TypeScript checks and the Next web build passed.
- Browser confirmed filter drawer operation, filtered count, URL/reload/back recovery, original/revocation reasons, unsaved preview, stale-result clearing, paused-definition explanation, condition details and preview-before-save order. No browser console errors in the final check.
- Tests initially exposed fixture-cleanup defects; reviews and directly seeded Auth records are now cleaned through their appropriate paths. Retained baseline is 9 profiles and 9 Auth users. No test automation was left enabled; existing synthetic badges remain inactive/revoked.

Remaining work includes badge-definition pagination/archiving, broader admin parity and production readiness, and native Android/iOS acceptance. This does not complete the full project goal.
