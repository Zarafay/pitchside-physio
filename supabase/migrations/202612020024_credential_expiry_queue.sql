create index credential_expiry_queue_idx on public.credentials(expires_at,id)
  where status='approved' and expires_at is not null;
create index credential_review_queue_idx on public.credentials(created_at desc,id desc);
