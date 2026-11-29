-- Several personal LINE accounts per workspace. The old unique index allowed one active managed connection in total;
-- the API now enforces a configurable cap (OPENCHAT_MAX_CONNECTIONS, default 5) in the same statement as the insert.
DROP INDEX IF EXISTS idx_openchat_managed_active;
