-- Reconstructed PRE-INCIDENT application schema (worst case for the migrations).
-- Source: column usage in js/sync.js, js/auth.js, js/chatHistory.js and
-- supabase/migrations/20260516_ai_chat_messages.sql. The production schema was never
-- versioned; before applying the migrations to production, compare it with
-- scripts/db/inspect-schema.sql (read-only).
--
-- State modelled here: RLS disabled on 7 tables, Supabase default grants (ALL to anon and
-- authenticated), handle_new_user() swallowing errors. Only 8 primary keys + 1 extra index,
-- no foreign keys except ai_chat_messages.user_id -> auth.users.

create table public.profiles (
  id         uuid primary key,
  name       text,
  settings   jsonb default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table public.subjects (
  id                  uuid primary key,
  user_id             uuid,
  slug                text,
  name                text,
  color               text,
  color_hex           text,
  exam_date           date,
  weekly_goal_minutes integer,
  created_at          timestamptz default now()
);

create table public.sessions (
  id               uuid primary key,
  user_id          uuid,
  subject_id       text,
  started_at       timestamptz,
  ended_at         timestamptz,
  duration_seconds integer default 0,
  note             text,
  tags             text[] default '{}',
  rating           integer default 0,
  tasks            jsonb default '[]'::jsonb,
  is_demo          boolean default false,
  created_at       timestamptz default now()
);

create table public.todos (
  id         uuid primary key,
  user_id    uuid,
  subject_id text,
  title      text,
  due_date   date,
  priority   text,
  done       boolean default false,
  done_at    timestamptz,
  note       text,
  created_at timestamptz default now()
);

create table public.error_log (
  id          uuid primary key,
  user_id     uuid,
  subject_id  text,
  topic       text,
  category    text,
  description text,
  resolution  text,
  reviewed_at jsonb default '[]'::jsonb,
  repeated    integer default 0,
  created_at  timestamptz default now(),
  is_demo     boolean default false
);

create table public.mocks (
  id         uuid primary key,
  user_id    uuid,
  subject_id text,
  date       timestamptz,
  score      numeric,
  max_score  numeric,
  note       text,
  is_demo    boolean default false
);

create table public.weekly_reviews (
  id         uuid primary key,
  user_id    uuid,
  date       timestamptz,
  good       text,
  gap        text,
  created_at timestamptz default now()
);

create table public.ai_chat_messages (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  source_id   text not null,
  pdf_name    text,
  role        text not null check (role in ('user', 'assistant')),
  content     text not null,
  created_at  timestamptz not null default now()
);
create index ai_chat_messages_user_source_created_idx on public.ai_chat_messages (user_id, source_id, created_at);
alter table public.ai_chat_messages enable row level security;
create policy "owner can read own ai_chat_messages" on public.ai_chat_messages for select using (auth.uid() = user_id);
create policy "owner can insert own ai_chat_messages" on public.ai_chat_messages for insert with check (auth.uid() = user_id);
create policy "owner can delete own ai_chat_messages" on public.ai_chat_messages for delete using (auth.uid() = user_id);

-- Supabase default privileges: everything granted to the API roles.
grant all on all tables in schema public to anon, authenticated, service_role;

-- Legacy permissive policy that existed on profiles (example of an unversioned policy).
alter table public.profiles enable row level security;
create policy "Public profiles are viewable by everyone" on public.profiles for select using (true);
alter table public.profiles disable row level security;

-- Unsafe legacy trigger function.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer as $$
begin
  insert into public.profiles (id, name, settings) values (new.id, coalesce(new.raw_user_meta_data->>'name', 'Nutzer'), '{}');
  return new;
exception when others then
  return new;
end $$;
grant execute on function public.handle_new_user() to anon, authenticated;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();
