import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { pool } from "../apps/api/src/db.ts";
import {
  backupRelations,
  backupManifestSQL,
  readBackupManifest,
  backupManifestDifferences,
} from "./lib/backup-manifest.ts";
import { runBackupVerification } from "../apps/api/src/backup-verification.ts";
const env = {
  ...process.env,
  DOCKER_HOST: `unix://${os.homedir()}/.colima/pitchside-local/docker.sock`,
};
const container = "supabase_db_pitchside-local";
const database = `pitchside_restore_check_${Date.now()}`;
const docker = (args: string[], input?: Buffer) =>
  execFileSync("docker", args, {
    env,
    input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 5 * 60 * 1000,
    stdio: ["pipe", "pipe", "pipe"],
  });
fs.mkdirSync(".local", { recursive: true });
const started = Date.now();
try {
  const report = await runBackupVerification(
    "local-database",
    async (phase) => {
      let created = false;
      let verified = false;
      const sourceClient = await pool.connect();
      try {
        await sourceClient.query(
          "begin isolation level repeatable read read only",
        );
        const snapshot = (
          await sourceClient.query("select pg_export_snapshot() id")
        ).rows[0].id;
        await phase("dump");
        const dump = docker([
          "exec",
          container,
          "pg_dump",
          "--snapshot",
          snapshot,
          "-U",
          "postgres",
          "-Fc",
          "postgres",
        ]);
        fs.writeFileSync(".local/backup-validation.dump", dump, {
          mode: 0o600,
        });
        await phase("restore");
        docker([
          "exec",
          container,
          "createdb",
          "-U",
          "postgres",
          "-T",
          "template0",
          database,
        ]);
        created = true;
        docker(
          [
            "exec",
            "-i",
            container,
            "pg_restore",
            "-U",
            "supabase_admin",
            "--exit-on-error",
            "--dbname",
            database,
          ],
          dump,
        );
        await phase("compare");
        const sql =
          "select json_build_object('profiles',(select count(*) from public.profiles),'organisations',(select count(*) from public.organisations),'memberships',(select count(*) from public.memberships),'membership_roles_digest',(select md5(coalesce(string_agg(concat_ws('|',organisation_id,user_id,role,revision),';' order by organisation_id,user_id),'')) from public.memberships),'job_obligations_digest',(select md5(coalesce(string_agg(concat_ws('|',id,organisation_id,owner_id,payer_id),';' order by id),'')) from public.jobs),'jobs',(select count(*) from public.jobs),'bookings',(select count(*) from public.bookings),'payments',(select count(*) from public.payments),'advert_periods',(select count(*) from public.jobs where advert_cycle>0),'advert_period_digest',(select md5(coalesce(string_agg(concat_ws('|',id,advert_cycle,advert_expires_at,application_deadline,requested_application_deadline),';' order by id),'')) from public.jobs where advert_cycle>0),'replacement_requests',(select count(*) from private.replacement_requests),'replacement_digest',(select md5(coalesce(string_agg(concat_ws('|',id,original_booking_id,job_id,initiator_id,request_key,input_hash,original_schedule_version,case_id,status,confirmed_booking_id,authority_confirmed_at,payer_acknowledged_at,original_review_acknowledged_at),';' order by id),'')) from private.replacement_requests),'message_reads',(select count(*) from private.message_reads),'message_read_digest',(select md5(coalesce(string_agg(concat_ws('|',message_id,user_id,read_at),';' order by user_id,message_id),'')) from private.message_reads),'outbox',(select count(*) from private.outbox),'account_exports',(select count(*) from private.account_exports),'account_export_digest',(select md5(coalesce(string_agg(concat_ws('|',id,user_id,request_key,sha256,md5(payload),expires_at),';' order by id),'')) from private.account_exports),'account_closures',(select count(*) from private.account_closures),'account_closure_digest',(select md5(coalesce(string_agg(concat_ws('|',request_id,user_id,status,attempts,claim_token,lease_expires_at,storage_completed_at,auth_completed_at,completed_at,error_code,retention_report::text,md5(receipt_email),receipt_expires_at),';' order by request_id),'')) from private.account_closures),'profile_access_digest',(select md5(coalesce(string_agg(concat_ws('|',id,account_state,verification_status,is_admin),';' order by id),'')) from public.profiles),'deletion_requests',(select count(*) from private.deletion_requests),'deletion_requests_digest',(select md5(coalesce(string_agg(concat_ws('|',id,user_id,status,version,review_due_at,ready_until,retention_policy,md5(public_note),md5(internal_note),reviewed_by),';' order by id),'')) from private.deletion_requests),'ownership_requests',(select count(*) from private.ownership_requests),'ownership_requests_digest',(select md5(coalesce(string_agg(concat_ws('|',id,organisation_id,proposer_id,target_id,proposer_revision,target_revision,status,expires_at,responded_at),';' order by id),'')) from private.ownership_requests),'payer_requests',(select count(*) from private.payer_requests),'invitations',(select count(*) from public.organisation_invites),'credentials',(select count(*) from public.credentials),'document_scans',(select count(*) from private.document_scans),'practitioner_registrations',(select count(*) from private.practitioner_registrations),'profile_photos',(select count(*) from private.profile_photos),'photo_bytes_digest',(select md5(coalesce(string_agg(concat_ws('|',user_id,revision,content_hash,encode(digest(content,'sha256'),'hex')),';' order by user_id),'')) from private.profile_photos),'admin_queue_indexes',(select count(*) from pg_indexes where schemaname in('public','private') and indexname like 'admin_%' and indexname not like 'admin_history_%'),'admin_history_indexes',(select count(*) from pg_indexes where schemaname in('public','private') and indexname like 'admin_history_%'),'migrations',(select count(*) from private.applied_migrations),'rls_tables',(select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relrowsecurity))";
        const baseFullSQL =
          sql +
          "::jsonb || jsonb_build_object('push_plan_failures',(select count(*) from private.push_plan_failures),'push_plan_failures_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by delivery_id),'')) from private.push_plan_failures x),'push_plan_failures_constraints',(select count(*) from pg_constraint where conrelid='private.push_plan_failures'::regclass))" +
          "::jsonb || jsonb_build_object('push_policy_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by to_jsonb(x)::text),'')) from private.push_policy x),'push_deadlines',(select count(*) from private.deliveries where channel='push'),'push_deadline_digest',(select md5(coalesce(string_agg(concat_ws('|',id,push_expires_at,push_policy_version,status,error),';' order by id),'')) from private.deliveries where channel='push'),'push_freshness_index',(select count(*) from pg_indexes where schemaname='private' and indexname='deliveries_push_unplanned'),'push_freshness_trigger',(select count(*) from pg_trigger where tgname='push_freshness_immutable' and not tgisinternal))" +
          "::jsonb || jsonb_build_object('push_receipts',(select count(*) from private.push_receipts),'push_feedback_holds',(select count(*) from private.push_feedback_holds),'push_receipts_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by to_jsonb(x)::text),'')) from private.push_receipts x),'push_feedback_holds_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by to_jsonb(x)::text),'')) from private.push_feedback_holds x),'push_feedback_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('push_attempt_provider','push_receipt_attempt')),'push_receipt_immutable_trigger',(select count(*) from pg_trigger where tgname='push_receipt_immutable' and not tgisinternal))" +
          "::jsonb || jsonb_build_object('push_jobs',(select count(*) from private.push_jobs),'push_attempts',(select count(*) from private.push_attempts),'push_jobs_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by id),'')) from private.push_jobs x),'push_attempts_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by id),'')) from private.push_attempts x),'push_delivery_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('push_jobs_due','push_jobs_device')),'push_delivery_triggers',(select count(*) from pg_trigger where tgname in('push_job_identity','push_attempt_identity') and not tgisinternal))" +
          "::jsonb || jsonb_build_object('push_devices',(select count(*) from private.device_tokens),'push_devices_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by id),'')) from private.device_tokens x),'push_device_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('push_device_owner','push_device_session')),'push_device_triggers',(select count(*) from pg_trigger where tgname in('device_identity_immutable','revoke_devices_after_session_delete') and not tgisinternal))" +
          "::jsonb || jsonb_build_object('email_publications',(select count(*) from private.email_publications),'email_publications_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by id),'')) from private.email_publications x),'email_queue_bindings',(select count(*) from private.deliveries where email_queue_scope is not null),'email_queue_bindings_digest',(select md5(coalesce(string_agg(concat_ws('|',id,email_queue_scope,email_provider,email_provider_scope,attempts,status,claim_token),';' order by id),'')) from private.deliveries where email_queue_scope is not null),'email_queue_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('email_publications_work','email_queue_work')),'email_queue_triggers',(select count(*) from pg_trigger where tgname in('email_queue_binding_immutable','email_publication_immutable') and not tgisinternal))" +
          "::jsonb || jsonb_build_object('outbox_publications',(select count(*) from private.outbox_publications),'outbox_publications_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by id),'')) from private.outbox_publications x),'outbox_queue_bindings',(select count(*) from private.outbox where queue_scope is not null),'outbox_queue_bindings_digest',(select md5(coalesce(string_agg(concat_ws('|',id,queue_scope,attempts,replay_count,processed_at,dead_lettered_at),';' order by id),'')) from private.outbox where queue_scope is not null),'outbox_queue_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('outbox_publications_work','outbox_queue_work')),'outbox_queue_triggers',(select count(*) from pg_trigger where tgname in('outbox_queue_scope_immutable','outbox_publication_immutable') and not tgisinternal))" +
          "::jsonb || jsonb_build_object('email_provider_attempts',(select count(*) from private.email_provider_attempts),'email_provider_attempts_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by to_jsonb(x)::text),'')) from private.email_provider_attempts x),'email_provider_receipts',(select count(*) from private.email_provider_receipts),'email_provider_receipts_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by to_jsonb(x)::text),'')) from private.email_provider_receipts x),'email_feedback_holds',(select count(*) from private.email_feedback_holds),'email_feedback_holds_digest',(select md5(coalesce(string_agg(to_jsonb(x)::text,';' order by to_jsonb(x)::text),'')) from private.email_feedback_holds x),'email_feedback_digest',(select md5(coalesce(string_agg(concat_ws('|',id,email_attempt_token,email_feedback_status,email_feedback_at),';' order by id),'')) from private.deliveries where email_provider='ses'),'email_feedback_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in ('email_provider_attempt_history','email_receipt_attempt')),'email_attempt_immutable_trigger',(select count(*) from pg_trigger where tgname='email_attempt_immutable' and not tgisinternal))" +
          "::jsonb || jsonb_build_object('ses_deliveries',(select count(*) from private.deliveries where email_provider='ses'),'email_provider_binding_digest',(select md5(coalesce(string_agg(concat_ws('|',id,email_provider,email_provider_scope,provider_id,status,smtp_message_id),';' order by id),'')) from private.deliveries where email_provider is not null),'email_provider_queue_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname='deliveries_email_provider_queue'))" +
          "::jsonb || jsonb_build_object('payment_cancellations',(select count(*) from private.payment_cancellations),'payment_cancellations_digest',(select md5(coalesce(string_agg(to_jsonb(c)::text,';' order by id),'')) from private.payment_cancellations c),'payment_account_binding_digest',(select md5(coalesce(string_agg(concat_ws('|',id,provider_object_id,provider_account_id),';' order by id),'')) from private.payment_attempts),'payment_cancellation_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname='payment_cancellations_work'))" +
          "::jsonb || jsonb_build_object('refund_requests',(select count(*) from private.refund_requests),'refund_requests_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by id),'')) from private.refund_requests r),'refund_request_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('refund_requests_one_unresolved','refund_requests_history','refund_requests_work')))" +
          "::jsonb || jsonb_build_object('provider_recovery_runs',(select count(*) from private.provider_recovery_runs),'provider_recovery_runs_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by id),'')) from private.provider_recovery_runs r),'provider_recovery_receipts',(select count(*) from private.provider_recovery_events),'provider_recovery_receipts_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by run_id,event_id),'')) from private.provider_recovery_events r),'provider_event_sources_digest',(select md5(coalesce(string_agg(concat_ws('|',id,first_source,webhook_received_at,api_recovered_at),';' order by id),'')) from private.provider_events),'provider_deadline_receipts',(select count(*) from private.schedule_receipts where key like 'chargeback.deadline:%'),'provider_deadline_receipts_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by key),'')) from private.schedule_receipts r where key like 'chargeback.deadline:%'),'provider_balance_entries',(select count(*) from private.provider_balance_entries),'provider_balance_digest',(select md5(coalesce(string_agg(to_jsonb(b)::text,';' order by id),'')) from private.provider_balance_entries b),'provider_balance_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname='provider_balance_dispute_history'),'provider_disputes',(select count(*) from private.provider_disputes),'provider_disputes_digest',(select md5(coalesce(string_agg(to_jsonb(d)::text,';' order by id),'')) from private.provider_disputes d),'provider_disputes_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('provider_disputes_attempt','provider_disputes_deadline')),'reschedule_requests',(select count(*) from public.reschedule_requests),'reschedule_history_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by id),'')) from public.reschedule_requests r),'reschedule_indexes',(select count(*) from pg_indexes where schemaname='public' and indexname in('reschedule_one_pending','reschedule_generation','reschedule_due')),'credential_information',(select count(*) from private.credential_information),'credential_information_digest',(select md5(coalesce(string_agg(to_jsonb(i)::text,';' order by id),'')) from private.credential_information i),'credential_review_digest',(select md5(coalesce(string_agg(concat_ws('|',id,status,review_version,review_note),';' order by id),'')) from public.credentials),'credential_information_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('credential_information_open','credential_information_history')),'credential_review_version_trigger',(select count(*) from pg_trigger where tgname='credential_review_version' and not tgisinternal))";
        let fullSQL =
          baseFullSQL +
          "::jsonb || jsonb_build_object('email_identity_function_digest',(select md5(pg_get_functiondef('private.handle_pitchside_email_change()'::regprocedure))),'email_identity_trigger',(select count(*) from pg_trigger where tgname='pitchside_email_change' and tgrelid='auth.users'::regclass and tgenabled='O' and not tgisinternal),'verified_profile_identity_digest',(select md5(coalesce(string_agg(concat_ws('|',p.id,md5(p.email),md5(u.email),u.email_confirmed_at::text),';' order by p.id),'')) from public.profiles p join auth.users u on u.id=p.id),'email_identity_event_count',(select count(*) from private.outbox where event_type='auth.email_changed'),'email_identity_event_digest',(select md5(coalesce(string_agg(to_jsonb(o)::text,';' order by id),'')) from private.outbox o where event_type='auth.email_changed'))" +
          "::jsonb || jsonb_build_object('former_email_notices',(select count(*) from private.email_change_notices),'former_email_notice_digest',(select md5(coalesce(string_agg(to_jsonb(c)::text,';' order by event_id),'')) from private.email_change_notices c),'former_email_deliveries',(select count(*) from private.deliveries where delivery_role='former_email'),'former_email_delivery_digest',(select md5(coalesce(string_agg(to_jsonb(d)::text,';' order by id),'')) from private.deliveries d where delivery_role='former_email'),'closure_security_function_digest',(select md5(pg_get_functiondef('private.finish_account_closure(uuid,uuid)'::regprocedure))),'former_email_lock_function_digest',(select md5(pg_get_functiondef('private.lock_former_email_notice(uuid,uuid)'::regprocedure))),'former_email_purge_digest',(select md5(pg_get_functiondef('private.purge_email_change_addresses()'::regprocedure))),'former_email_guard_digest',(select md5(pg_get_functiondef('private.guard_former_email_delivery()'::regprocedure))),'delivery_role_constraint',(select pg_get_constraintdef(oid) from pg_constraint where conrelid='private.deliveries'::regclass and conname='delivery_channel_role_unique'))";
        fullSQL +=
          "::jsonb || jsonb_build_object('outbox_partial_fanouts',(select count(*) from private.outbox where fanout_batches>0 and processed_at is null),'outbox_fanout_progress_digest',(select md5(coalesce(string_agg(jsonb_build_array(id,recipient_ids,fanout_after,fanout_batches,fanout_failures,fanout_updated_at,attempts,replay_count,next_attempt_at,processed_at,dead_lettered_at)::text,';' order by id),'')) from private.outbox),'outbox_fanout_index_digest',(select md5(indexdef) from pg_indexes where schemaname='private' and indexname='outbox_fanout_turn'),'outbox_constraints_digest',(select md5(coalesce(string_agg(conname||pg_get_constraintdef(oid,true),';' order by conname),'')) from pg_constraint where conrelid='private.outbox'::regclass),'outbox_fanout_columns',(select jsonb_agg(jsonb_build_array(column_name,data_type,is_nullable,column_default) order by column_name) from information_schema.columns where table_schema='private' and table_name='outbox' and column_name like 'fanout_%'))";
        fullSQL +=
          "::jsonb || jsonb_build_object('notification_work_class_function_digest',(select md5(pg_get_functiondef('private.notification_work_class(text)'::regprocedure))),'notification_work_class_index_digest',(select md5(indexdef) from pg_indexes where schemaname='private' and indexname='outbox_work_class_turn'),'notification_work_class_access',(select jsonb_agg(jsonb_build_array(r,has_function_privilege(r,'private.notification_work_class(text)','EXECUTE')) order by r) from unnest(array['anon','authenticated','pitchside_api']) r),'outbox_pending_work_classes',(select jsonb_object_agg(work_class,n) from (select private.notification_work_class(event_type) work_class,count(*) n from private.outbox where processed_at is null group by 1) c))";
        fullSQL +=
          "::jsonb || jsonb_build_object('message_reports',(select count(*) from private.message_reports),'message_report_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by id),'')) from private.message_reports r),'message_report_reviews',(select count(*) from private.message_report_reviews),'message_report_review_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by id),'')) from private.message_report_reviews r),'message_report_closure_function_digest',(select md5(pg_get_functiondef('private.clear_closed_message_report_evidence()'::regprocedure))))";
        fullSQL +=
          "::jsonb || jsonb_build_object('credential_eligibility_states',(select count(*) from private.credential_eligibility_state),'credential_eligibility_digest',(select md5(coalesce(string_agg(to_jsonb(s)::text,';' order by user_id),'')) from private.credential_eligibility_state s),'credential_eligibility_closure_digest',(select md5(pg_get_functiondef('private.clear_closed_credential_eligibility()'::regprocedure))),'credential_eligibility_events',(select count(*) from private.outbox where resource_type='credential_eligibility'),'credential_eligibility_events_digest',(select md5(coalesce(string_agg(to_jsonb(e)::text,';' order by id),'')) from private.outbox e where resource_type='credential_eligibility'))";
        fullSQL +=
          "::jsonb || jsonb_build_object('booking_eligibility_states',(select count(*) from private.booking_eligibility_state),'booking_eligibility_digest',(select md5(coalesce(string_agg(to_jsonb(s)::text,';' order by booking_id),'')) from private.booking_eligibility_state s),'booking_eligibility_initializer_digest',(select md5(pg_get_functiondef('private.initialize_booking_eligibility()'::regprocedure))),'booking_eligibility_events',(select count(*) from private.outbox where event_type in('booking.eligibility_at_risk','booking.eligibility_recovered')),'booking_eligibility_event_digest',(select md5(coalesce(string_agg(to_jsonb(e)::text,';' order by id),'')) from private.outbox e where event_type in('booking.eligibility_at_risk','booking.eligibility_recovered')))";
        fullSQL +=
          "::jsonb || jsonb_build_object('case_evidence_requests',(select count(*) from private.case_evidence_requests),'case_evidence_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by id),'')) from private.case_evidence_requests r),'case_evidence_reminders',(select count(*) from private.case_evidence_reminders),'case_evidence_reminders_digest',(select md5(coalesce(string_agg(to_jsonb(r)::text,';' order by request_id,revision,phase),'')) from private.case_evidence_reminders r),'case_review_versions_digest',(select md5(coalesce(string_agg(concat_ws('|',id,status,review_version),';' order by id),'')) from public.cases),'case_evidence_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('case_evidence_one_awaiting','case_evidence_history','case_evidence_due')))";
        fullSQL +=
          "::jsonb || jsonb_build_object('case_files',(select count(*) from private.case_files),'case_files_digest',(select md5(coalesce(string_agg(to_jsonb(f)::text,';' order by id),'')) from private.case_files f),'case_file_cleanup',(select count(*) from private.case_file_cleanup),'case_file_cleanup_digest',(select md5(coalesce(string_agg(to_jsonb(f)::text,';' order by storage_path),'')) from private.case_file_cleanup f),'case_file_indexes',(select count(*) from pg_indexes where schemaname='private' and indexname in('case_files_history','case_files_scan_queue','case_files_upload_expiry','case_cleanup_due','case_cleanup_expired','case_cleanup_history')),'case_file_triggers',(select count(*) from pg_trigger where tgrelid='private.case_files'::regclass and not tgisinternal))";
        // Include the complete support/guest rows, not just their schema or empty counts.
        const supportTables = [
          "conversation_live_tickets",
          "conversation_live_connections",
          "auth_email_keys",
          "auth_email_key_rotations",
          "auth_email_settings",
          "auth_email_jobs",
          "auth_email_deliveries",
          "auth_email_operations",
          "auth_email_attempts",
          "auth_email_receipts",
          "email_capacity_limits",
          "email_capacity_admissions",
          "email_capacity_observers",
          "advert_payment_orders",
          "advert_provider_events",
          "advert_recovery_runs",
          "advert_recovery_events",
          "advert_refund_recovery_runs",
          "advert_refund_recovery_events",
          "advert_creation_reconciliations",
          "advert_review_resolutions",
          "advert_refund_instructions",
          "advert_refund_executions",
          "advert_refund_attempts",
          "advert_refund_observations",
          "advert_refund_events",
          "advert_refund_reclassifications",
          "advert_refund_review_resolutions",
          "advert_refund_decisions",
          "backup_verification_runs",
          "staff_access",
          "staff_access_changes",
          "support_contacts",
          "support_cases",
          "support_case_transitions",
          "guest_support_challenges",
          "guest_support_sessions",
          "guest_support_preferences",
          "guest_support_messages",
          "guest_support_deliveries",
          "guest_mail_operations",
          "guest_maintenance_policy",
          "security_activity_reports",
          "security_activity_transitions",
          "password_risk_policy",
          "password_risk_state",
          "connect_accounts",
          "connect_destination_snapshots",
          "connect_destination_changes",
          "booking_detail_changes",
          "connect_webhooks",
          "connect_transitions",
          "connect_operations",
          "practitioner_transfers",
          "transfer_adjustments",
          "provider_events",
          "bank_payouts",
          "bank_payout_events",
          "bank_payout_transitions",
          "bank_payout_scans",
          "bank_payout_scan_pages",
          "worker_health",
          "operational_incidents",
        ];
        for (const table of supportTables) {
          fullSQL += `::jsonb || jsonb_build_object(
      '${table}',(select count(*) from private.${table}),
      '${table}_digest',(select md5(coalesce(string_agg(to_jsonb(t)::text,';' order by to_jsonb(t)::text),'')) from private.${table} t),
      '${table}_schema_digest',(select md5(coalesce(string_agg(pg_get_constraintdef(oid,true),';' order by conname),'')) from pg_constraint where conrelid='private.${table}'::regclass),
      '${table}_access',(select jsonb_build_array(relrowsecurity,
        has_table_privilege('anon',oid,'SELECT'),has_table_privilege('authenticated',oid,'SELECT'),
        has_table_privilege('pitchside_api',oid,'SELECT'),has_table_privilege('pitchside_api',oid,'UPDATE'),has_table_privilege('pitchside_api',oid,'DELETE')) from pg_class where oid='private.${table}'::regclass))`;
        }
        fullSQL += `::jsonb || jsonb_build_object(
          'conversation_live_functions',(select jsonb_agg(jsonb_build_array(p.proname,md5(pg_get_functiondef(p.oid)),p.prosecdef,p.proconfig,(select jsonb_agg(jsonb_build_array(r,has_function_privilege(r,p.oid,'EXECUTE')) order by r) from unnest(array['anon','authenticated','service_role','supabase_auth_admin','pitchside_api']) r)) order by p.proname) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.proname in('guard_conversation_live_ticket','guard_conversation_live_connection','lock_conversation_live_session','notify_conversation_live','notify_conversation_live_access')),
          'conversation_live_triggers',(select jsonb_agg(jsonb_build_array((select n.nspname||'.'||c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid=t.tgrelid),t.tgname,pg_get_triggerdef(t.oid),t.tgenabled) order by t.tgname) from pg_trigger t where t.tgname like 'conversation_live_%' and not t.tgisinternal),
          'conversation_live_indexes',(select jsonb_agg(indexdef order by indexname) from pg_indexes where schemaname='private' and indexname like 'conversation_live_%'),
          'conversation_ticket_hash_grant',(select jsonb_agg(jsonb_build_array(r,has_column_privilege(r,'private.conversation_live_tickets','token_hash','UPDATE')) order by r) from unnest(array['anon','authenticated','service_role','supabase_auth_admin','pitchside_api']) r))`;
        fullSQL += `::jsonb || jsonb_build_object(
          'auth_email_function_definitions',(select jsonb_agg(jsonb_build_array(s,md5(pg_get_functiondef(s::regprocedure))) order by s) from unnest(array['private.enqueue_auth_email(jsonb)','private.maintain_auth_email()','private.claim_auth_email(text,text,uuid)','private.start_auth_email(uuid,uuid)','private.finish_auth_email(uuid,uuid,uuid,uuid,text,text)','private.auth_email_block_reason(private.auth_email_jobs,private.auth_email_deliveries)','private.reconcile_auth_email_job(uuid,text)','private.invalidate_auth_email_subject()','private.review_auth_email(uuid,uuid,uuid,uuid,text,integer,text)','private.auth_email_job_revision()','private.auth_email_delivery_revision()','private.apply_auth_email_feedback(text,text,text,text,jsonb)','private.mark_auth_email_feedback_review(uuid)','private.hold_auth_email_feedback(text,text,text,text,uuid)','private.bind_auth_email_response(uuid,uuid,text)','private.guard_auth_email_attempt()','private.guard_auth_email_receipt()','private.guard_auth_email_key_rotation()']) s),
          'auth_email_function_access',(select jsonb_agg(jsonb_build_array(r,s,has_function_privilege(r,s,'EXECUTE')) order by r,s) from unnest(array['anon','authenticated','pitchside_api','supabase_auth_admin']) r cross join unnest(array['private.enqueue_auth_email(jsonb)','private.maintain_auth_email()','private.claim_auth_email(text,text,uuid)','private.start_auth_email(uuid,uuid)','private.finish_auth_email(uuid,uuid,uuid,uuid,text,text)','private.auth_email_block_reason(private.auth_email_jobs,private.auth_email_deliveries)','private.reconcile_auth_email_job(uuid,text)','private.invalidate_auth_email_subject()','private.review_auth_email(uuid,uuid,uuid,uuid,text,integer,text)','private.auth_email_job_revision()','private.auth_email_delivery_revision()','private.apply_auth_email_feedback(text,text,text,text,jsonb)','private.mark_auth_email_feedback_review(uuid)','private.hold_auth_email_feedback(text,text,text,text,uuid)','private.bind_auth_email_response(uuid,uuid,text)','private.guard_auth_email_attempt()','private.guard_auth_email_receipt()','private.guard_auth_email_key_rotation()']) s),
          'auth_email_table_access',(select jsonb_agg(jsonb_build_array(r,t,has_table_privilege(r,t,'SELECT'),has_table_privilege(r,t,'INSERT'),has_table_privilege(r,t,'UPDATE'),has_table_privilege(r,t,'DELETE')) order by r,t) from unnest(array['anon','authenticated','pitchside_api','supabase_auth_admin']) r cross join unnest(array['private.auth_email_keys','private.auth_email_key_rotations','private.auth_email_settings','private.auth_email_jobs','private.auth_email_deliveries','private.auth_email_operations','private.auth_email_attempts','private.auth_email_receipts']) t),
          'auth_email_state_triggers',(select jsonb_agg(jsonb_build_array(pg_get_triggerdef(oid),tgdeferrable,tginitdeferred,tgenabled) order by tgname) from pg_trigger where tgname in('pitchside_auth_email_user_state','pitchside_auth_email_profile_state','auth_email_job_revision','auth_email_delivery_revision','auth_email_attempt_immutable','auth_email_receipt_immutable','auth_email_key_rotation_immutable') and not tgisinternal),
          'auth_email_index_digest',(select md5(string_agg(indexdef,';' order by indexname)) from pg_indexes where schemaname='private' and tablename like 'auth_email_%'))`;
        fullSQL +=
          "::jsonb || jsonb_build_object('email_capacity_kernel_digest',(select md5(pg_get_functiondef('private.reserve_email_capacity_internal(text,text,text,uuid,uuid,text)'::regprocedure))),'email_capacity_wrapper_digest',(select md5(pg_get_functiondef('private.reserve_notification_email_capacity(uuid,uuid)'::regprocedure))),'email_capacity_window_digest',(select md5(indexdef) from pg_indexes where schemaname='private' and indexname='email_capacity_window'),'email_capacity_function_access',(select jsonb_agg(jsonb_build_array(r,has_function_privilege(r,'private.reserve_email_capacity_internal(text,text,text,uuid,uuid,text)','EXECUTE'),has_function_privilege(r,'private.reserve_notification_email_capacity(uuid,uuid)','EXECUTE')) order by r) from unnest(array['anon','authenticated','pitchside_api']) r))";
        fullSQL += `::jsonb || jsonb_build_object(
    'email_capacity_diagnostic_definitions',(select jsonb_agg(jsonb_build_array(s,md5(pg_get_functiondef(s::regprocedure))) order by s) from unnest(array['private.email_capacity_diagnostics(uuid,boolean)','private.email_capacity_monitor_targets()']) s),
    'email_capacity_diagnostic_access',(select jsonb_agg(jsonb_build_array(r,s,has_function_privilege(r,s,'EXECUTE')) order by r,s) from unnest(array['anon','authenticated','pitchside_api','supabase_auth_admin']) r cross join unnest(array['private.email_capacity_diagnostics(uuid,boolean)','private.email_capacity_monitor_targets()']) s),
    'email_capacity_observer_claim_digest',(select md5(pg_get_functiondef('private.claim_email_capacity_observation(text,text,text)'::regprocedure))),
    'email_capacity_observer_finish_digest',(select md5(pg_get_functiondef('private.finish_email_capacity_observation(text,text,text,uuid,bigint,text,numeric,bigint,bigint)'::regprocedure))),
    'email_capacity_observer_function_access',(select jsonb_agg(jsonb_build_array(r,has_function_privilege(r,'private.claim_email_capacity_observation(text,text,text)','EXECUTE'),has_function_privilege(r,'private.finish_email_capacity_observation(text,text,text,uuid,bigint,text,numeric,bigint,bigint)','EXECUTE')) order by r) from unnest(array['anon','authenticated','pitchside_api']) r),
    'email_capacity_deferred_deliveries',(select count(*) from private.deliveries where email_capacity_deferrals>0),
    'email_capacity_deferral_digest',(select md5(coalesce(string_agg(jsonb_build_array(id,attempts,email_capacity_deferrals,status,next_attempt_at)::text,';' order by id),'')) from private.deliveries where email_capacity_deferrals>0),
    'email_capacity_dispatch_constraints',(select md5(string_agg(conname||pg_get_constraintdef(oid,true),';' order by conname)) from pg_constraint where conrelid in('private.deliveries'::regclass,'private.email_publications'::regclass)),
    'advert_refund_event_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_event()'::regprocedure))),
    'advert_refund_event_hold_digest',(select md5(pg_get_functiondef('private.advert_refund_event_hold(uuid)'::regprocedure))),
    'advert_refund_event_hold_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_event_hold()'::regprocedure))),
    'advert_refund_event_triggers_digest',(select md5(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname)) from pg_trigger where tgname in('advert_refund_event_guard','aa_advert_refund_event_hold') and not tgisinternal),
    'advert_refund_event_indexes_digest',(select md5(string_agg(indexdef,';' order by indexname)) from pg_indexes where schemaname='private' and indexname in('advert_refund_events_due','advert_refund_events_order','advert_refund_events_intent','advert_refund_events_object')),
    'advert_refund_ledger_digest',(select md5(coalesce(string_agg(to_jsonb(p)::text,';' order by p.id),'')) from public.payments p where p.idempotency_key like 'pitchside:advert-refund-ledger:%'),
    'advert_refund_execution_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_execution()'::regprocedure))),
    'advert_refund_attempt_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_attempt()'::regprocedure))),
    'advert_refund_observation_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_observation()'::regprocedure))),
    'advert_refund_ledger_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_ledger()'::regprocedure))),
    'advert_refund_claim_guard_digest',(select md5(pg_get_functiondef('private.require_advert_refund_attempt()'::regprocedure))),
    'advert_refund_cancel_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_cancellation()'::regprocedure))),
    'advert_refund_consumed_digest',(select md5(pg_get_functiondef('private.advert_refund_consumed(uuid)'::regprocedure))),
    'advert_refund_execution_triggers_digest',(select md5(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname)) from pg_trigger where tgname in('advert_refund_execution_guard','advert_refund_attempt_guard','advert_refund_attempt_immutable','advert_refund_observation_guard','advert_refund_observation_immutable','advert_refund_ledger_guard','aa_advert_refund_cancellation','advert_refund_claim_attempt') and not tgisinternal),
    'advert_refund_execution_indexes_digest',(select md5(string_agg(indexdef,';' order by indexname)) from pg_indexes where schemaname='private' and indexname in('advert_refund_observation_history','advert_refund_attempt_history','advert_refund_execution_work')))`;
        fullSQL += `::jsonb || jsonb_build_object(
    'advert_financial_holds_digest',(select md5(pg_get_functiondef('private.advert_financial_holds(uuid)'::regprocedure))),
    'advert_active_payer_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_active_payer()'::regprocedure))),
    'advert_closure_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_payer_closure()'::regprocedure))),
    'advert_closure_triggers_digest',(select md5(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname)) from pg_trigger where tgname in('aa_advert_order_active_payer','aa_advert_refund_active_payer','advert_payer_closure_guard') and not tgisinternal),
    'advert_financial_holds_access',(select jsonb_build_array(
      has_function_privilege('anon','private.advert_financial_holds(uuid)','EXECUTE'),
      has_function_privilege('authenticated','private.advert_financial_holds(uuid)','EXECUTE'),
      has_function_privilege('pitchside_api','private.advert_financial_holds(uuid)','EXECUTE'))),
    'advert_closure_retention_digest',(select md5(pg_get_functiondef('private.finish_account_closure(uuid,uuid)'::regprocedure))))`;
        fullSQL += `::jsonb || jsonb_build_object(
    'advert_event_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_provider_event()'::regprocedure))),
    'advert_refund_instruction_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_instruction()'::regprocedure))),
    'advert_refund_decision_guard_digest',(select md5(pg_get_functiondef('private.immutable_advert_refund_decision()'::regprocedure))),
    'advert_refund_decision_record_digest',(select md5(pg_get_functiondef('private.record_advert_refund_decision()'::regprocedure))),
    'advert_refund_triggers_digest',(select md5(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname)) from pg_trigger where tgname in('advert_refund_instruction_guard','advert_refund_decision_receipt','advert_refund_decision_immutable') and not tgisinternal)
    )::jsonb || jsonb_build_object(
    'advert_refund_reclassification_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_reclassification()'::regprocedure))),
    'advert_refund_reclassification_apply_digest',(select md5(pg_get_functiondef('private.apply_advert_refund_reclassification()'::regprocedure))),
    'advert_refund_reclassification_triggers_digest',(select md5(coalesce(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname),'')) from pg_trigger where tgname in('advert_refund_reclassification_guard','advert_refund_reclassification_apply') and not tgisinternal),
    'advert_refund_reclassification_index_digest',(select md5(indexdef) from pg_indexes where schemaname='private' and indexname='advert_refund_reclassification_order'),
    'advert_refund_review_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_review()'::regprocedure))),
    'advert_refund_review_apply_digest',(select md5(pg_get_functiondef('private.apply_advert_refund_review()'::regprocedure))),
    'advert_refund_review_release_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_review_release()'::regprocedure))),
    'advert_refund_review_completion_digest',(select md5(pg_get_functiondef('private.verify_advert_refund_review_completion()'::regprocedure))),
    'advert_refund_review_triggers_digest',(select md5(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname)) from pg_trigger where tgname in('advert_refund_review_guard','advert_refund_review_apply','advert_refund_event_review_release','advert_refund_execution_review_release','advert_refund_review_complete') and not tgisinternal),
    'advert_refund_review_index_digest',(select md5(indexdef) from pg_indexes where schemaname='private' and indexname='advert_refund_resolution_history'),
    'advert_refund_scan_run_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_recovery_run()'::regprocedure))),
    'advert_refund_scan_receipt_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_refund_recovery_event()'::regprocedure))),
    'advert_refund_scan_triggers_digest',(select md5(coalesce(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname),'')) from pg_trigger where tgname in('advert_refund_recovery_run_binding','advert_refund_recovery_event_binding') and not tgisinternal),
    'advert_refund_scan_indexes_digest',(select md5(coalesce(string_agg(indexdef,';' order by indexname),'')) from pg_indexes where schemaname='private' and indexname in('advert_refund_recovery_one_open','advert_refund_recovery_history'))
    )::jsonb || jsonb_build_object(
    'advert_scan_run_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_recovery_run()'::regprocedure))),
    'advert_resolution_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_review_resolution()'::regprocedure))),
    'advert_review_version_guard_digest',(select md5(pg_get_functiondef('private.advance_advert_review_version()'::regprocedure))),
    'advert_resolution_triggers_digest',(select md5(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname)) from pg_trigger where tgname in('advert_resolution_binding','advert_review_version') and not tgisinternal),
    'advert_creation_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_creation_reconciliation()'::regprocedure))),
    'advert_creation_trigger_digest',(select md5(pg_get_triggerdef(oid)||tgenabled::text) from pg_trigger where tgname='advert_creation_evidence_binding' and not tgisinternal),
    'advert_scan_receipt_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_recovery_event()'::regprocedure))),
    'advert_scan_triggers_digest',(select md5(coalesce(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname),'')) from pg_trigger where tgname in('advert_recovery_run_binding','advert_recovery_event_binding') and not tgisinternal),
    'advert_scan_indexes_digest',(select md5(coalesce(string_agg(indexdef,';' order by indexname),'')) from pg_indexes where schemaname='private' and indexname in('advert_recovery_one_open','advert_recovery_history')),
    'advert_notice_guard_digest',(select md5(pg_get_functiondef('private.can_read_advert_payment_notice(uuid,uuid)'::regprocedure))),
    'advert_event_trigger_digest',(select md5(pg_get_triggerdef(oid)||tgenabled::text) from pg_trigger where tgname='advert_provider_event_binding' and not tgisinternal),
    'advert_history_indexes_digest',(select md5(coalesce(string_agg(indexdef,';' order by indexname),'')) from pg_indexes where schemaname='private' and indexname in('advert_orders_payer_history','advert_event_order_history','advert_event_object_history')),
    'advert_order_guard_digest',(select md5(pg_get_functiondef('private.guard_advert_order_binding()'::regprocedure))),
    'advert_order_trigger_digest',(select md5(pg_get_triggerdef(oid)||tgenabled::text) from pg_trigger where tgname='advert_order_binding' and not tgisinternal),
    'backup_verification_guard_digest',(select md5(pg_get_functiondef('private.guard_backup_verification()'::regprocedure))),
    'backup_verification_trigger_digest',(select md5(pg_get_triggerdef(oid)||tgenabled::text) from pg_trigger where tgname='backup_verification_identity' and not tgisinternal),
    'finance_notice_digest',(select md5(pg_get_functiondef('private.can_read_finance_notice(uuid,uuid)'::regprocedure))),
    'verification_notice_digest',(select md5(pg_get_functiondef('private.can_read_verification_notice(uuid,uuid)'::regprocedure))),
    'registration_notice_digest',(select md5(pg_get_functiondef('private.registration_notice_allowed(uuid,uuid)'::regprocedure))),
    'staff_permission_digest',(select md5(pg_get_functiondef('private.has_staff_permission(uuid,text)'::regprocedure))),
    'staff_grant_digest',(select md5(pg_get_functiondef('private.change_staff_access(uuid,uuid,uuid,integer,text[],text)'::regprocedure))),
    'staff_notice_digest',(select md5(pg_get_functiondef('private.can_read_staff_access_notice(uuid,uuid)'::regprocedure))),
    'active_session_digest',(select md5(pg_get_functiondef('public.has_active_session()'::regprocedure))),
    'bank_payout_guard_digest',(select md5(pg_get_functiondef('private.guard_bank_payout_binding()'::regprocedure))),
    'bank_payout_notice_digest',(select md5(pg_get_functiondef('private.can_read_bank_payout_notice(uuid,uuid)'::regprocedure))),
    'bank_payout_indexes_digest',(select md5(coalesce(string_agg(indexdef,';' order by indexname),'')) from pg_indexes where schemaname='private' and indexname like 'bank_payout%'),
    'bank_payout_trigger',(select count(*) from pg_trigger where tgname='bank_payout_binding' and not tgisinternal and tgenabled='O'),
    'transfer_notice_guard_digest',(select md5(pg_get_functiondef('private.can_read_transfer_notice(uuid,uuid)'::regprocedure))),
    'transfer_binding_guard_digest',(select md5(pg_get_functiondef('private.guard_transfer_binding()'::regprocedure))),
    'transfer_reversal_guard_digest',(select md5(pg_get_functiondef('private.guard_transfer_reversal_total()'::regprocedure))),
    'transfer_adjustment_guard_digest',(select md5(pg_get_functiondef('private.guard_transfer_adjustment()'::regprocedure))),
    'provider_platform_guard_digest',(select md5(pg_get_functiondef('private.guard_provider_platform()'::regprocedure))),
    'transfer_indexes_digest',(select md5(coalesce(string_agg(indexdef,';' order by indexname),'')) from pg_indexes where schemaname='private' and indexname like 'practitioner_transfer_%'),
    'transfer_triggers_digest',(select md5(coalesce(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname),'')) from pg_trigger where not tgisinternal and tgname in('transfer_binding','live_transfer_authorizer','provider_event_platform','transfer_reversal_total','transfer_adjustment_binding','live_transfer_adjustment_author')),
    'connect_notice_guard_digest',(select md5(pg_get_functiondef('private.can_read_connect_notice(uuid,uuid)'::regprocedure))),
    'connect_destination_notice_guard_digest',(select md5(pg_get_functiondef('private.can_read_payout_detail_notice(uuid,uuid)'::regprocedure))),
    'connect_destination_record_digest',(select md5(pg_get_functiondef('private.record_connect_destinations(uuid,uuid,bigint,text,integer)'::regprocedure))),
    'connect_revision_function_digest',(select md5(pg_get_functiondef('private.bump_connect_revision()'::regprocedure))),
    'connect_binding_guard_digest',(select md5(pg_get_functiondef('private.guard_connect_binding()'::regprocedure))),
    'connect_indexes_digest',(select md5(coalesce(string_agg(indexdef,';' order by indexname),'')) from pg_indexes where schemaname='private' and indexname like 'connect_%'),
    'connect_triggers_digest',(select md5(coalesce(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname),'')) from pg_trigger where not tgisinternal and tgname in('live_connect_account','connect_binding_immutable','live_connect_operator','connect_revision')),
    'guest_notice_guard_digest',(select md5(pg_get_functiondef('private.can_read_guest_support_notice(uuid,uuid)'::regprocedure))),
    'guest_mail_revision_digest',(select md5(pg_get_functiondef('private.bump_guest_mail_revision()'::regprocedure))),
    'guest_maintenance_function_digest',(select md5(pg_get_functiondef('private.maintain_guest_access()'::regprocedure))),
    'guest_maintenance_function_access',(select jsonb_build_array(
      has_function_privilege('anon','private.maintain_guest_access()','EXECUTE'),
      has_function_privilege('authenticated','private.maintain_guest_access()','EXECUTE'),
      has_function_privilege('pitchside_api','private.maintain_guest_access()','EXECUTE'))),
    'guest_indexes_digest',(select md5(coalesce(string_agg(indexdef,';' order by indexname),'')) from pg_indexes where schemaname='private' and indexname like 'guest_%'),
    'guest_triggers_digest',(select md5(coalesce(string_agg(pg_get_triggerdef(oid)||tgenabled::text,';' order by tgname),'')) from pg_trigger where not tgisinternal and (tgname like 'live_guest_%' or tgname in('guest_code_revision','guest_update_revision'))))`;
        fullSQL += `::jsonb || jsonb_build_object(
    'booking_detail_guard_digest',(select md5(pg_get_functiondef('private.can_read_booking_detail_notice(uuid,uuid)'::regprocedure))),
    'booking_detail_inactive_digest',(select md5(pg_get_functiondef('private.booking_detail_inactive(uuid)'::regprocedure))),
    'booking_detail_snapshot_digest',(select md5(pg_get_functiondef('private.booking_detail_snapshot(uuid)'::regprocedure))),
    'booking_detail_access_digest',(select md5(pg_get_functiondef('private.can_read_booking_details(uuid,uuid)'::regprocedure))),
    'booking_detail_immutable_digest',(select md5(pg_get_functiondef('private.booking_detail_history_immutable()'::regprocedure))),
    'booking_detail_indexes_digest',(select md5(string_agg(indexdef,';' order by indexname)) from pg_indexes where schemaname='private' and tablename='booking_detail_changes'),
    'booking_detail_trigger_digest',(select md5(pg_get_triggerdef(oid)||tgenabled::text) from pg_trigger where tgname='booking_detail_history_immutable' and not tgisinternal))`;
        fullSQL += `::jsonb || jsonb_build_object(
    'owner_sessions_projection_digest',(select md5(pg_get_functiondef('private.owner_auth_sessions(uuid,uuid)'::regprocedure))),
    'owner_sessions_revoke_digest',(select md5(pg_get_functiondef('private.revoke_owner_session(uuid,uuid,uuid)'::regprocedure))),
    'owner_sessions_access',(select jsonb_agg(jsonb_build_array(r,s,has_function_privilege(r,s,'EXECUTE')) order by r,s) from unnest(array['anon','authenticated','pitchside_api']) r cross join unnest(array['private.owner_auth_sessions(uuid,uuid)','private.revoke_owner_session(uuid,uuid,uuid)']) s))`;
        fullSQL += `::jsonb || jsonb_build_object(
    'password_risk_hook_digest',(select md5(pg_get_functiondef('private.password_risk_hook(jsonb)'::regprocedure))),
    'password_risk_prune_digest',(select md5(pg_get_functiondef('private.prune_password_risk()'::regprocedure))),
    'password_risk_closure_digest',(select md5(pg_get_functiondef('private.clear_closed_password_risk()'::regprocedure))),
    'password_risk_closure_trigger',(select md5(pg_get_triggerdef(oid)||tgenabled::text) from pg_trigger where tgname='clear_closed_password_risk' and not tgisinternal),
    'password_risk_function_access',(select jsonb_agg(jsonb_build_array(r,s,has_function_privilege(r,s,'EXECUTE')) order by r,s) from unnest(array['anon','authenticated','pitchside_api','supabase_auth_admin']) r cross join unnest(array['private.password_risk_hook(jsonb)','private.prune_password_risk()','private.clear_closed_password_risk()']) s))`;
        fullSQL += `::jsonb || jsonb_build_object(
    'security_activity_notice_digest',(select md5(pg_get_functiondef('private.can_read_security_activity_notice(uuid,uuid)'::regprocedure))),
    'security_activity_notification_digest',(select md5(pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure))),
    'security_activity_function_access',(select jsonb_agg(jsonb_build_array(r,has_function_privilege(r,'private.can_read_security_activity_notice(uuid,uuid)','EXECUTE')) order by r) from unnest(array['anon','authenticated','pitchside_api','supabase_auth_admin']) r))`;
        const original = (await sourceClient.query(fullSQL)).rows[0][
          "?column?"
        ];
        const restored = JSON.parse(
          // Preserve original object owners. The isolated verification login is
          // privileged so private metadata can be inspected without widening
          // runtime/browser grants or changing SECURITY DEFINER owners.
          docker([
            "exec",
            container,
            "psql",
            "-U",
            "supabase_admin",
            "-d",
            database,
            "-Atc",
            fullSQL,
          ]).toString(),
        );
        const manifestSQL = backupManifestSQL(
          await backupRelations(sourceClient),
        );
        const sourceManifest = await readBackupManifest(
          sourceClient,
          manifestSQL,
        );
        const restoredManifest = JSON.parse(
          docker([
            "exec",
            container,
            "psql",
            "-X",
            "-U",
            "supabase_admin",
            "-d",
            database,
            "-v",
            "ON_ERROR_STOP=1",
            "-qAtc",
            "begin read only; set local timezone='UTC'; set local search_path=pg_catalog; " +
              manifestSQL +
              "; commit;",
          ]).toString(),
        );
        const manifestDifferences = backupManifestDifferences(
          sourceManifest,
          restoredManifest,
        );
        fs.writeFileSync(
          ".local/backup-manifest-comparison.json",
          JSON.stringify(
            {
              original: sourceManifest,
              restored: restoredManifest,
              differences: manifestDifferences,
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
        if (manifestDifferences.length)
          throw Error(
            "Complete backup manifest mismatch: " +
              manifestDifferences.join(", "),
          );
        const mismatched = Object.keys(original).filter(
          (key) =>
            JSON.stringify(original[key]) !== JSON.stringify(restored[key]),
        );
        if (mismatched.length) {
          const liveDifferences = mismatched.filter((key) =>
            key.startsWith("conversation_live_"),
          );
          if (liveDifferences.length)
            fs.writeFileSync(
              ".local/conversation-live-restore-differences.json",
              JSON.stringify(
                Object.fromEntries(
                  liveDifferences.map((key) => [
                    key,
                    { original: original[key], restored: restored[key] },
                  ]),
                ),
                null,
                2,
              ),
              { mode: 0o600 },
            );
          for (const key of mismatched.filter((k) =>
            k.endsWith("_schema_digest"),
          )) {
            const table = key.replace(/_schema_digest$/, "");
            if (!supportTables.includes(table)) continue;
            const definitions = `select jsonb_agg(jsonb_build_object('name',conname,'definition',pg_get_constraintdef(oid,true)) order by conname) from pg_constraint where conrelid='private.${table}'::regclass`;
            console.error(
              JSON.stringify({
                table,
                original: (await sourceClient.query(definitions)).rows[0],
                restored: JSON.parse(
                  docker([
                    "exec",
                    container,
                    "psql",
                    "-U",
                    "postgres",
                    "-d",
                    database,
                    "-Atc",
                    definitions,
                  ]).toString(),
                ),
              }),
            );
          }
          throw new Error(
            `Restored verification differs: ${mismatched.join(", ")}`,
          );
        }
        const report = {
          status: "passed",
          sourceConsistency:
            "pg_dump and source verification use the same exported repeatable-read PostgreSQL snapshot",
          scope:
            "Local full database dump restored into isolated temporary database; selected row/RLS counts, booking eligibility states/events/initializer digests, credential eligibility state/event digests and closure-purge function, private message report/review digests and closure-purge function, former-mailbox receipt/delivery digests and purpose constraint/guard/purge functions, verified profile/Auth identity and email-change event digests plus function definition/trigger, push planning failure receipts/digest/constraints, push policy/deadline digests/index/immutable trigger, push feedback receipts/holds/digests/indexes/immutable trigger, push per-device jobs/attempts/digests/indexes/immutable triggers and device bindings/revocation triggers, email publication and delivery queue binding digests/indexes/triggers, outbox publication and queue binding digests/indexes/triggers, SES attempt/receipt/hold counts and digests, feedback projections/indexes/immutable trigger, payment cancellation command/candidate/account-binding digests, refund command/reconciliation candidate digests and indexes, membership roles/revisions, ownership handover receipts, private account archives, administrator queue and account-history indexes, replacement authority/payment receipts, message read receipts, provider dispute observations/case mapping and indexes, immutable balance entries/digest/index, provider deadline receipts/digest, recovery runs/receipts/provenance digests, reschedule snapshots/deadlines/history and indexes, credential information history/review versions and indexes/trigger, deletion reviews, closure receipts/access state, request ownership/payers and media/advert digests checked",
          original,
          restored,
          completeDatabaseManifest: {
            original: sourceManifest,
            restored: restoredManifest,
            originalObjectOwnersPreserved: true,
            sharedClusterRoles: true,
            sequenceValuesCompared: false,
            sequenceNote:
              "Sequence definitions, ownership and grants are compared. nextval state is non-MVCC and is not claimed to share the table snapshot.",
            objectStorageBytesIncluded: false,
            restoredSendersStarted: false,
            scope:
              "All public/private/auth/storage relation rows, column/schema/constraint/index/policy/trigger metadata; function definitions/owners/ACLs; enum/domain definitions and namespace grants. New tables are discovered from the database catalogue.",
          },
          elapsedMs: Date.now() - started,
          productionRestoreVerified: false,
          backupVerificationScope:
            "Run receipts, constraints, browser/runtime access, immutable identity guard and enabled trigger. Current run is captured before completion; terminal completion is recorded after temporary-database cleanup.",
          bankPayoutScope:
            "Full payout observations, invalidation hints, immutable transitions, discovery checkpoints/page receipts and durable worker/incident rows; constraints, access, indexes and payout guard functions. Runtime behavior is tested separately.",
          transferReconciliationScope:
            "Full transfer instructions, immutable reversal adjustments and provider event payload/platform/projection rows; constraints, browser/runtime access, binding/reversal/notification functions and triggers. Runtime behavior is tested separately.",
          guestSupportScope:
            "Full support/guest row counts and digests, constraints, browser/runtime table access, indexes, closure and notification functions, live-actor and revision triggers. Runtime behavior is tested separately.",
        };
        verified = true;
        return report;
      } catch (error: any) {
        fs.writeFileSync(
          ".local/backup-validation-cause.txt",
          // A failed psql command includes the entire comparison SQL in its
          // stack. Preserve stderr first so that the actual database error is
          // not truncated behind that query. Diagnostics remain local/private.
          [error?.stderr?.toString(), String(error?.stack || error)]
            .filter(Boolean)
            .join("\n")
            .slice(0, 16000),
          { mode: 0o600 },
        );
        throw error;
      } finally {
        try {
          try {
            if (verified) await phase("cleanup");
          } finally {
            if (created)
              docker(["exec", container, "dropdb", "-U", "postgres", database]);
          }
        } finally {
          try {
            await sourceClient.query("rollback");
          } finally {
            sourceClient.release();
          }
        }
      }
    },
  );
  fs.mkdirSync("output/implementation", { recursive: true });
  fs.writeFileSync(
    "output/implementation/backup-validation.json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report));
} catch (error: any) {
  // Keep operator diagnostics local and private; public evidence stays redacted.
  fs.mkdirSync(".local", { recursive: true });
  fs.writeFileSync(
    ".local/backup-validation-error.txt",
    String(error?.stack || error).slice(0, 16000),
    { mode: 0o600 },
  );
  fs.mkdirSync("output/implementation", { recursive: true });
  fs.writeFileSync(
    "output/implementation/backup-validation.json",
    JSON.stringify(
      {
        status: "failed",
        checked_at: new Date().toISOString(),
        productionRestoreVerified: false,
        message:
          "Local backup verification failed. Review the durable run receipt and incident queue. If database reporting is unavailable, this local failure report requires operator review.",
      },
      null,
      2,
    ) + "\n",
  );
  console.error(
    "Local backup verification failed; see output/implementation/backup-validation.json.",
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
