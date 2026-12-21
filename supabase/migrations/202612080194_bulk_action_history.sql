alter table private.admin_bulk_actions add column reason text check(reason is null or length(reason) between 10 and 2000);
create index admin_bulk_actions_history on private.admin_bulk_actions(created_at desc,actor_id,id) where result is not null;
