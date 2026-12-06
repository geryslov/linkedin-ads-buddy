create table if not exists public.competitor_watch (
  id               bigserial primary key,
  account_id       text not null,
  advertiser_name  text not null,
  advertiser_url   text,
  added_by         text,
  created_at       timestamptz not null default now(),
  last_checked_at  timestamptz,
  checking_since   timestamptz,
  high_water_id    bigint,
  last_error       text
);
create unique index if not exists competitor_watch_account_advertiser_idx
  on public.competitor_watch (account_id, lower(advertiser_name));

create table if not exists public.competitor_ad (
  watch_id             bigint not null references public.competitor_watch(id) on delete cascade,
  ad_url               text not null,
  ad_id                bigint,
  format               text,
  first_impression_at  timestamptz,
  last_impression_at   timestamptz,
  impressions_from     integer,
  impressions_to       integer,
  locations            text[],
  first_seen_at        timestamptz not null default now(),
  last_seen_at         timestamptz not null default now(),
  is_new               boolean not null default false,
  seen_at              timestamptz,
  primary key (watch_id, ad_url)
);
create index if not exists competitor_ad_watch_new_idx on public.competitor_ad (watch_id) where is_new;
create index if not exists competitor_ad_watch_seen_idx on public.competitor_ad (watch_id, first_seen_at desc);

alter table public.competitor_watch enable row level security;
alter table public.competitor_ad enable row level security;
revoke all on public.competitor_watch from anon, authenticated;
revoke all on public.competitor_ad from anon, authenticated;
grant all on public.competitor_watch to service_role;
grant all on public.competitor_ad to service_role;
grant usage, select on sequence public.competitor_watch_id_seq to service_role;