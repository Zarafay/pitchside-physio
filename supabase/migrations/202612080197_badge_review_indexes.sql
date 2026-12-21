-- Bounded administrative award history and per-award revocation attribution.
create index badge_award_history_time on private.badge_awards(created_at desc,id desc);
create index badge_award_history_definition on private.badge_awards(badge_id,created_at desc,id desc);
create index badge_award_history_user on private.badge_awards(user_id,created_at desc,id desc);
create index badge_revocation_audit on private.audit(resource_id,created_at desc,id desc)
 where event in ('badge.revoked','badge.auto_revoked');
