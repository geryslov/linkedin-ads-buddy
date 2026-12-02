create table if not exists public.mcp_call_log (
  id          bigserial primary key,
  member_id   text,
  action      text not null,
  account_id  text,
  params      jsonb,
  ok          boolean not null,
  status      integer,
  duration_ms integer,
  created_at  timestamptz not null default now()
);
create index if not exists mcp_call_log_member_created_idx on public.mcp_call_log (member_id, created_at desc);
create index if not exists mcp_call_log_created_idx on public.mcp_call_log (created_at desc);
alter table public.mcp_call_log enable row level security;
revoke all on public.mcp_call_log from anon, authenticated;
grant all on public.mcp_call_log to service_role;
grant usage, select on sequence public.mcp_call_log_id_seq to service_role;