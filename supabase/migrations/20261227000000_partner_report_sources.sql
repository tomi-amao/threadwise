-- The message or file a partner's sales report came from, kept with the report as proof.
--
-- The file is in the private 'partner-reports' bucket, which only the service role reads: the
-- app signs a link after reading the report's row as the user. The hash is for warning when the
-- same file is entered again.

alter table public.collection_partner_reports
  add column source_path text,
  add column source_name text,
  add column source_sha256 text;

insert into storage.buckets (id, name, public, file_size_limit)
values ('partner-reports', 'partner-reports', false, 4194304)
on conflict (id) do nothing;
