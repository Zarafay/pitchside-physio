# Student information and verification

Implemented locally in migration 201. The brief's student education fields are available in Profile → Credentials on the website and app. Credentials in the admin panel and the verification staff workspace have separate Documents and Student information sections.

The private record captures institution, course, study year (1–12), completed training and experience/competence. The existing quarantined credential upload accepts `student_enrolment`; its document scan and review remain separate from the education-information review. No student information is included in public practitioner summaries.

Each changed submission becomes pending and increments a revision. A verifier with current MFA can mark the information reviewed or request clarification with a required note. The owner can resubmit unchanged details after a clarification request, for example after uploading the requested evidence. Unchanged ordinary saves do not produce duplicate history or notices. A stale edit or decision returns 409 and offers a reload. Self-review is prohibited. Department-only verification access is sufficient; support and finance access alone are not.

Information reviewed is not an independent-work approval. The existing student restriction in opportunity eligibility and matching remains in force until the business rules in the brief are finalized. Qualification/insurance and enrolment documents retain their own status and expiry controls.

`student_profile.submitted` sends the student a receipt and current verifiers a review task. `student_profile.more_information` and `student_profile.reviewed` notify the student. All three create in-app and email delivery work through the existing outbox. Emails contain generic copy and a sign-in link, never the education or review-note content. Dispatch rechecks the current revision, account state and staff permissions. Historical inbox receipts remain visible to the owner; revoked verification staff lose access to student notices.

Private immutable snapshots preserve revisions. Reviewer identity is stored in nullable foreign keys rather than embedded in new JSON snapshots. The owner export includes education and its history. Closing the student account deletes these private tables through a tested trigger. This does not claim full platform erasure or an approved retention policy for all other data and providers.

Evidence: `output/implementation/student-verification.json`. API/security tests use synthetic users and local Mailpit. Browser acceptance covers web submission, admin clarification, app resubmission, stale-draft rejection, final review, enrolment upload/scan/review, and mobile staff navigation. Android/iOS JavaScript bundles export locally; native device interaction remains a separate release gate.
