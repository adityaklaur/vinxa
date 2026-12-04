-- Vinxa Web — initial schema. Apply in Supabase SQL editor or `supabase db push`.
-- The API uses the secret (service) key, which bypasses RLS, so the API also checks ownership in code.
-- RLS below protects the tables if anyone ever queries them with a user/publishable key.

create extension if not exists pgcrypto;

create table if not exists meetings (
  id uuid primary key,
  owner_id uuid not null,
  title text not null,
  source_mode text not null check (source_mode in ('mic','tab','tab+mic')),
  language text not null default 'en',
  status text not null,
  started_at timestamptz,
  ended_at timestamptz,
  transcript_version int not null default 0,
  incomplete boolean not null default false,
  speaker_names jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists meetings_owner_idx on meetings(owner_id, created_at desc);

create table if not exists segments (
  meeting_id uuid not null references meetings(id) on delete cascade,
  id text not null,
  start_ms int not null,
  end_ms int not null,
  speaker_id int,
  speaker text not null,
  text text not null,
  created_at timestamptz not null default now(),
  primary key (meeting_id, id)
);
create index if not exists segments_order_idx on segments(meeting_id, start_ms);

create table if not exists notes (
  meeting_id uuid primary key references meetings(id) on delete cascade,
  transcript_version int not null,
  status text not null,
  error text,
  content jsonb not null,           -- {summary, decisions, actionItems, openQuestions}
  evidence_index jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists share_links (
  id uuid primary key,
  meeting_id uuid not null references meetings(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists highlights (
  id uuid primary key,
  meeting_id uuid not null references meetings(id) on delete cascade,
  offset_ms int not null,
  label text,
  created_at timestamptz not null default now()
);

alter table meetings enable row level security;
alter table segments enable row level security;
alter table notes enable row level security;
alter table share_links enable row level security;
alter table highlights enable row level security;

create policy "owner reads meetings" on meetings for select using (auth.uid() = owner_id);
create policy "owner reads segments" on segments for select
  using (exists (select 1 from meetings m where m.id = meeting_id and m.owner_id = auth.uid()));
create policy "owner reads notes" on notes for select
  using (exists (select 1 from meetings m where m.id = meeting_id and m.owner_id = auth.uid()));
create policy "owner reads highlights" on highlights for select
  using (exists (select 1 from meetings m where m.id = meeting_id and m.owner_id = auth.uid()));
-- share_links: no policy = no access except via the API's secret key.
