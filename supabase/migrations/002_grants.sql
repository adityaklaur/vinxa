-- Newer Supabase projects do not auto-grant new tables to API roles.
-- The Vinxa API uses the secret key (service_role); it needs full access to its tables.
grant usage on schema public to service_role;
grant select, insert, update, delete on meetings, segments, notes, share_links, highlights to service_role;
-- Signed-in users (RLS policies limit them to their own rows) may read; never write directly.
grant select on meetings, segments, notes, highlights to authenticated;
