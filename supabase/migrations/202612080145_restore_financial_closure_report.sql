-- Later advert closure replacements accidentally omitted the retained payout
-- counters from migration 108. Extend the current function, preserving all
-- newer fields, cleanup operations, locks and authority boundaries.
do $$
declare definition text; anchor text := 'delete from public.credentials where user_id=uid;';
begin
 definition := pg_get_functiondef('private.finish_account_closure(uuid,uuid)'::regprocedure);
 if position(anchor in definition)=0
   or position('''practitioner_transfer_records''' in definition)>0 then
  raise exception 'Unexpected closure report definition';
 end if;
 execute replace(definition,anchor,$patch$
 report:=report||jsonb_build_object(
   'practitioner_transfer_records',(select count(*) from private.practitioner_transfers t join public.bookings b on b.id=t.booking_id where b.practitioner_id=uid or t.authorized_by=uid),
   'transfer_reversal_records',(select count(*) from private.transfer_adjustments r join private.practitioner_transfers t on t.id=r.transfer_id join public.bookings b on b.id=t.booking_id where b.practitioner_id=uid or r.recorded_by=uid),
   'practitioner_transfer_authorizations',(select count(*) from private.practitioner_transfers where authorized_by=uid),
   'bank_payout_records',(select count(*) from private.bank_payouts b join private.connect_accounts a on a.id=b.connect_id where a.user_id=uid),
   'bank_payout_transition_records',(select count(*) from private.bank_payout_transitions t join private.bank_payouts b on b.id=t.payout_id join private.connect_accounts a on a.id=b.connect_id where a.user_id=uid),
   'payout_account_review_receipts',(select count(*) from private.connect_operations where actor_id=uid),
   'payout_account_review_retention','Structured recovery receipts retain action, fixed reason code and local reference for financial audit review; no free-text notes or provider payloads are stored.');
 delete from public.credentials where user_id=uid;
$patch$);
end $$;
