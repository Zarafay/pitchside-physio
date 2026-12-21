-- Preserve arrangements on both sides of an active replacement chain.
do $$
declare definition text; anchor text:='x.job_id=b.job_id and x.status';
begin
 definition:=pg_get_functiondef('private.booking_detail_inactive(uuid)'::regprocedure);
 if position(anchor in definition)=0 then raise exception 'Booking details replacement guard missing'; end if;
 definition:=replace(definition,anchor,'(x.job_id=b.job_id or x.original_booking_id=b.id) and x.status');
 execute definition;
end $$;
