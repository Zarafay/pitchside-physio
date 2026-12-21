-- Renewal dispatch and the review queue check the whole approved evidence set.
-- Keep that per-practitioner lookup bounded as document history grows.
create index credential_approved_evidence_idx
  on public.credentials(user_id,kind,expires_at,created_at,id)
  where status='approved';
