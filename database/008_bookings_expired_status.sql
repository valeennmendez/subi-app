BEGIN;

ALTER TYPE booking_status ADD VALUE IF NOT EXISTS 'expired';

COMMIT;
