# Approved design and navigation verification — 4 December 2026

The mobile implementation follows the approved B direction: white surfaces, charcoal text, lime highlights and outline icons. The desktop product pages use forest green and ivory, with consistent forms, cards, queue controls and spacing. The approved public homepage component and hero image retain their pre-change SHA-256 hashes.

Mobile has a persistent Home/Back header outside screen loading and business-action busy states. Home dismisses the navigation stack to `/`; Back uses the in-app history or an internal parent fallback for direct links. Unknown paths render recovery instead of silently showing discovery. Unavailable opportunities have Retry and All opportunities; screen render errors have retry and Home recovery. Secure-storage failures keep account content locked and offer a separate public welcome fallback.

The mobile home uses actual public opportunities and account data. Four primary tabs lead to Home, Find work, Bookings and Inbox. Notifications and Profile remain accessible in the header, and cover posting is reachable from Home. Profile uses About, Credentials, Edit and Account sections. Desktop profiles have a persistent summary beside About, Credentials and Edit sections. These are own-account profile views; anonymous fixture quotes continue to hide names and contact details until payment confirms the booking.

Desktop internal pages have explicit Home, parent Back and workspace links. Workspace navigation scrolls independently, with support and sign-out kept accessible. Admin queues use a responsive grid with current-state indication rather than one long overflowing strip. The dashboard reports loading/error states instead of presenting a failed request as an empty account.

## Browser checks

- Expo web at 390 × 844 and 320 × 640: homepage, practitioner sign-in, profile sections, credential visibility, booking list/detail, Back to list, Inbox to Home, unknown path and invalid opportunity recovery.
- Desktop web: practitioner dashboard/profile/edit/credentials; workspace routes listed in `output/design-qa/desktop-navigation.json`; a 390px profile check; organiser dashboard, requests and anonymous quote comparison.
- Admin: password-only sign-in stops at MFA; MFA unlocks the console; 19 queue destinations, including overview and cleanup, retain Home navigation. A synthetic failed cleanup was retried through the UI, produced an audit confirmation, cleared the attention queue and reached `removed`, cycle 2, revision 5.
- A sidebar sign-out interaction exposed an off-screen-control problem. Navigation scrolling was separated from the footer and the click path was verified again.
- Screenshots in `output/design-qa/` are actual local UI, not mockups. They contain synthetic data only.

These checks cover navigation, layout and selected real local interactions. They do not certify every action in every admin queue or replace API authorization tests. Expo web checks and Android/iOS bundle exports are not native-device acceptance. Native OS file handling, push delivery and physical-device/accessibility review remain separate release work.

## Automated verification

See `output/implementation/design-navigation-verification.json` for the finalized run, source freeze, build/lint/type/export results and remaining limits. The first focused run passed 51 maintained tests (37 navigation, 7 cleanup and 7 admin queue checks). It also discovered and executed 14 duplicate staging-copy tests; `vitest.config.ts` now limits discovery to maintained root and workspace test directories so staging copies cannot inflate the maintained regression count.

The interrupted pre-design run left exactly three synthetic accounts and their 14 jobs/bookings/cases. Those identified fixture records and private test objects were removed with the existing fixture cleanup mechanism. Baseline was verified as five accounts, six jobs, one booking and no cases or cleanup records before the final full regression.

Nothing was deployed, published or connected to a hosted site.

## Continued production work

Migration 76 cleanup operations were resumed after the design work. The focused checks verify MFA, reason/revision validation, stale-command rejection, worker lease fencing, bounded recovery, protected accepted evidence, concurrent claim ownership, audience revocation, safe projections and exact local email captures for `ops.media_cleanup_failed`, `ops.media_cleanup_retried` and `ops.media_cleanup_recovered`.

The refreshed source audit inventories 40 literal admin endpoints, each with a direct administrator guard. The full HTTP role matrix provides separate runtime evidence. Notification inventory covers 181 planned events: structural producers were located for 152, three are provider-owned flows, and 26 still need implementation or semantic reconciliation. Producer presence alone is not proof of complete audiences, delivery or production acceptance. See `output/implementation/notification-producer-audit.json`.

## Final result

923 root regression checks passed across 67 files, with exit 0 and all 392 frozen source hashes unchanged during that run. The ten maintained native export-file checks also passed in their workspace suite. Together this is 933 checks across 68 files in two runs. Final discovery includes the workspace tests and excludes staging copies.

After the root regression, two UI-only fixes hid the empty Credentials section for club accounts and restored narrow-web support/sign-out controls. These changes passed workspace typechecks, mobile lint, web build and Android/iOS/web JavaScript exports; the narrow-web sign-out and app organiser profile/Home journeys were verified again. API and shared contracts did not change after the regression.

The updated native Android debug APK built successfully with react-native-svg. It was not installed or device-tested in this pass. Full Xcode/simctl is unavailable, so iOS native acceptance remains pending. A populated isolated database restore passed with 76 migrations, one cleanup row, matching row digest and six supporting-file/cleanup indexes. Final baseline is five profiles/Auth users, six jobs, one booking, nine credentials, one organisation/membership and no test evidence/files/cleanup rows.
