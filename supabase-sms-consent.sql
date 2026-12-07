-- Run this in the Supabase SQL editor BEFORE deploying the sms-consent change.
-- The booking API now writes these columns on every insert.

alter table bookings
add column if not exists sms_consent boolean not null default false;

alter table bookings
add column if not exists sms_consent_at timestamptz;
