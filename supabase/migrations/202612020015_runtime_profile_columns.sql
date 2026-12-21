-- Runtime profile editing and verification do not need to assign administrator
-- status, change the account owner/email or manufacture a practitioner role.
revoke update on public.profiles from pitchside_api;
grant update(full_name,county,bio,experience_years,sports,preferred_counties,
  notifications,verification_status) on public.profiles to pitchside_api;
