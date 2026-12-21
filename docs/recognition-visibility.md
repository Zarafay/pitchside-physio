# Recognition visibility

Implemented locally on 8 December 2026. Recognition awards are separate from clinical credentials. No public practitioner directory or user-ID lookup was added.

| Surface | Visibility |
| --- | --- |
| Own profile | Current eligible recognition |
| Fixture quote comparison | No recognition field; identity stays anonymous |
| Booking before identity release | No recognition or identifying badge fingerprint |
| Booking after identity release | Authorised viewers receive current recognition with the revealed practitioner profile |
| Ongoing-role applicants | The authorised advertiser receives recognition with the already-revealed applicant profile |
| Unrelated account or signed-out visitor | Existing booking/application access restrictions apply |

`recognitionBadges` is the shared API projection used by `/me/badges` and full `profileSummary`. It selects only name and description: no award ID, definition ID, actor, reason, rule source or award timestamp. Credential indicators remain in the separate `badges` field; recognition uses `recognition`.

Awards must be unrevoked and not blocked by staff; their definition must be active. The recipient must have an active account, must not be suspended, and must still match the definition's audience. These checks run on every fetch. Routes inherit the API's `Cache-Control: no-store`. Existing screens refresh through their normal navigation/reload lifecycle; this is not a new real-time badge subscription.

Web and mobile share the projected type and render accessible names/descriptions under “Community recognition”. Descriptions remain visible without relying on hover. Web long text wraps within the profile card. Empty recognition sections are omitted. Read-only photo components also omit their wrapper when no photo exists, avoiding empty borders and spacing; editable photo controls and initials remain available.

## Administrator booking review

Browser checking found customer actions on the mobile administrator booking view. That view now identifies administrator review and links to the staff workspace. Messaging, replacement creation, checkout, completion, detail proposals, schedule responses, case creation and review submission are hidden in administrator review, consistent with the web view. Existing backend authorisation is unchanged. A synthetic practitioner still sees its participant controls.

## Verification

- 11 recognition tests: safe projection, self/revealed booking agreement, anonymous quotes, unrevealed booking, ongoing applicants, guest/unrelated denials, revocation, staff block, inactive definitions, current audience, suspension and closure.
- 13 existing content/trust and automatic-badge tests; 8 profile-photo identity/access tests. 32 unique tests passed across the focused runs.
- API/shared, web and mobile TypeScript checks and Expo lint passed after the final changes.
- Browser: created and awarded a sample badge through the admin panel, saw it on the revealed booking in web and Expo web, then revoked it and verified removal on both. Retired the sample definition afterward. Audit history retained.
- 390px Expo web layout checked without horizontal overflow. Administrator review and synthetic practitioner controls checked separately; staff workspace link navigated correctly.

Screenshots in `output/implementation/recognition-booking-desktop.jpg` and `recognition-booking-app.jpg` show the sample award before revocation. `admin-booking-app-review.jpg` shows the corrected administrator screen. The award screenshot for Expo web predates that separate administrator-control correction.

Native Android/iOS acceptance, badge history pagination and automatic-rule preview remain outstanding. This increment does not complete the full production-readiness goal. All changes and previews remain local.
