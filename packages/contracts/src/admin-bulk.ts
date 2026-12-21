export const bulkActions = {
  flag: "Add moderation flags",
  award_badge: "Award badges",
  revoke_badge: "Revoke badges",
  suspend: "Suspend account access",
  restore: "Restore suspended access",
} as const;
export const bulkOutcomes: Record<string, string> = {
  suspended: "Account suspended",
  restored: "Access restored; credentials require review",
  already_suspended: "Skipped: already suspended",
  already_active: "Skipped: already active",
  self_protected: "Skipped: your own account",
  administrator_protected: "Skipped: administrator requires separate review",
  awarded: "Badge awarded",
  revoked: "Badge revoked; automatic re-award blocked",
  flagged: "Moderation flag created",
  already_awarded: "Skipped: already has this badge",
  no_active_award: "Skipped: no active award",
  account_missing: "Skipped: account no longer exists",
  account_unavailable: "Skipped: account unavailable",
  audience_mismatch: "Skipped: badge audience does not match",
};
