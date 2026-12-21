# Profile editing and work preferences

Migration 199 exposes the same editable name, county, biography, experience and sports on the website and app. Practitioner work preferences include preferred counties and a private minimum fixture fee in EUR cents. An empty county list means any county. County choices affect both initial discovery and delayed delivery through the existing shared matching predicate.

The minimum fee is a private guide displayed while writing a fixture quote. It does not filter jobs, alter a club budget, enforce a quote floor or compare seasonal/hourly rates. Travel radius requires a real location model and remains unfinished.

Current clients send the account ID and profile revision. A switched account or stale revision fails without writing. The editor preserves the draft on failure and offers an explicit reload of the latest profile. Older clients remain compatible: the new optimistic fields are optional, but a client without a revision cannot change the newly editable fee, even if it echoes an old GET response containing a stale fee.

Changed saves hold the profile lock, recheck active account status and atomically commit the profile revision, a field-name-only audit and one `profile.updated` receipt. Repeated unchanged saves emit nothing. Only the owner receives this receipt; profile values are excluded from notification content. The existing private owner export includes the fee, while public/booking profile projections exclude fee and county preferences.

Validation: 40 maintained tests pass across profile editing, directory privacy, fixture reopening and recognition; API/web/mobile types, web production build and mobile lint pass. Browser checks verified web-to-app save, app-to-web save, stale-edit rejection/reload, 320/390px layouts, desktop web layout and accessible checked/selected state. Three browser-generated receipts matched exact local Mailpit messages. Synthetic preferences were restored afterward. Physical device acceptance remains separate.

Evidence: `output/implementation/profile-preferences-verification.json`. The preceding full 2,190-test baseline had two test-only failures, both repaired and covered by a passing 34-test follow-up; see `output/implementation/m198-regression-verification.json`. The profile increment used focused verification, not another full-suite run.
