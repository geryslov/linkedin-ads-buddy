create table if not exists public.member_access (
  member_id     text primary key,
  first_name    text,
  last_name     text,
  status        text not null default 'active' check (status in ('active', 'blocked')),
  allowed_views text[],
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz,
  updated_at    timestamptz not null default now(),
  updated_by    uuid
);
alter table public.member_access enable row level security;
revoke all on public.member_access from anon, authenticated;
grant all on public.member_access to service_role;
alter table public.member_access add column if not exists features text[] not null default '{}';
alter table public.member_access add column if not exists ad_accounts jsonb;
alter table public.member_access add column if not exists ad_accounts_synced_at timestamptz;