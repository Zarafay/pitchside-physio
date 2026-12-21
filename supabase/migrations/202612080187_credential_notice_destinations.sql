-- Repair retained inbox destinations. Existing recipient visibility checks stay
-- authoritative; no event or delivery is reissued by this migration.
update public.notifications n set href='/profile?section=credentials'
from private.outbox o
where n.event_id=o.id and n.href='/profile'
and (
 (o.resource_type='credential' and exists(select 1 from public.credentials c where c.id=o.resource_id and c.user_id=n.user_id))
 or (o.resource_type='credential_eligibility' and o.resource_id=n.user_id and o.event_type in ('eligibility.restricted','credential.restored'))
);
