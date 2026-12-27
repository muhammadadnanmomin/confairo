
-- ============================================================
-- Confairo Hybrid RAG Chatbot — Migration
-- Adds:
--   1. Full-text search (tsvector + GIN index) on chatbot_documents
--   2. Role / conference pre-filtering metadata columns
--   3. hybrid_search_chatbot_documents() RPC using Reciprocal Rank Fusion (RRF)
--   4. chatbot_query_logs table for RAG observability & evaluation
-- ============================================================

-- 1. Extend chatbot_documents for hybrid search & pre-filtering
alter table public.chatbot_documents
  add column if not exists source_type text not null default 'faq',
  add column if not exists source_id text,
  add column if not exists conference_id uuid references public.conferences(id) on delete cascade,
  add column if not exists allowed_roles text[] not null default array['guest','participant','organizer','reviewer','admin']::text[];

-- Generated tsvector column for keyword (BM25-style) search
alter table public.chatbot_documents
  add column if not exists fts tsvector
  generated always as (
    setweight(to_tsvector('english', coalesce(metadata->>'title', '')), 'A') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'B')
  ) stored;

-- Indexes for fast hybrid filtering and keyword search
create index if not exists chatbot_documents_fts_idx
  on public.chatbot_documents using gin (fts);

create index if not exists chatbot_documents_allowed_roles_idx
  on public.chatbot_documents using gin (allowed_roles);

create index if not exists chatbot_documents_conference_idx
  on public.chatbot_documents (conference_id)
  where conference_id is not null;

create index if not exists chatbot_documents_source_idx
  on public.chatbot_documents (source_type, source_id);

-- 2. Hybrid Search RPC (Dense Vector + Keyword FTS merged with RRF)
--    RRF(d) = 1 / (rrf_k + rank_vector) + 1 / (rrf_k + rank_keyword)
create or replace function public.hybrid_search_chatbot_documents (
  query_text       text,
  query_embedding  vector(768),
  user_role        text     default 'guest',
  filter_conf_id   uuid     default null,
  match_count      int      default 5,
  rrf_k            int      default 60,
  min_vector_sim   float    default 0.30
)
returns table (
  id             uuid,
  content        text,
  metadata       jsonb,
  source_type    text,
  conference_id  uuid,
  vector_score   float,
  keyword_score  float,
  rrf_score      float
)
language sql
stable
set search_path = public, extensions
as $$
  with vector_results as (
    select
      d.id,
      (1 - (d.embedding <=> query_embedding))::float as sim,
      row_number() over (order by d.embedding <=> query_embedding) as v_rank
    from public.chatbot_documents d
    where d.embedding is not null
      and (user_role is null or user_role = any(d.allowed_roles))
      and (filter_conf_id is null or d.conference_id is null or d.conference_id = filter_conf_id)
      and (1 - (d.embedding <=> query_embedding)) >= min_vector_sim
    order by d.embedding <=> query_embedding
    limit greatest(match_count * 4, 20)
  ),
  keyword_results as (
    select
      d.id,
      ts_rank_cd(d.fts, websearch_to_tsquery('english', query_text))::float as kw_score,
      row_number() over (
        order by ts_rank_cd(d.fts, websearch_to_tsquery('english', query_text)) desc
      ) as k_rank
    from public.chatbot_documents d
    where nullif(trim(query_text), '') is not null
      and (user_role is null or user_role = any(d.allowed_roles))
      and (filter_conf_id is null or d.conference_id is null or d.conference_id = filter_conf_id)
      and d.fts @@ websearch_to_tsquery('english', query_text)
    order by kw_score desc
    limit greatest(match_count * 4, 20)
  ),
  fused as (
    select
      coalesce(v.id, k.id) as id,
      coalesce(v.sim, 0.0) as vector_score,
      coalesce(k.kw_score, 0.0) as keyword_score,
      (
        coalesce(1.0 / (rrf_k + v.v_rank), 0.0) +
        coalesce(1.0 / (rrf_k + k.k_rank), 0.0)
      )::float as rrf_score
    from vector_results v
    full outer join keyword_results k on v.id = k.id
  )
  select
    d.id,
    d.content,
    d.metadata,
    d.source_type,
    d.conference_id,
    f.vector_score,
    f.keyword_score,
    f.rrf_score
  from fused f
  join public.chatbot_documents d on d.id = f.id
  order by f.rrf_score desc
  limit match_count;
$$;

-- 3. Observability & Evaluation Query Logs
create table if not exists public.chatbot_query_logs (
  id                   uuid primary key default gen_random_uuid(),
  session_id           uuid references public.chatbot_sessions(id) on delete set null,
  user_id              uuid references auth.users(id) on delete set null,
  user_role            text not null default 'guest',
  conference_id        uuid references public.conferences(id) on delete set null,
  query                text not null,
  retrieval_mode       text not null default 'hybrid_rrf', -- hybrid_rrf | dense_only | fallback
  retrieved_doc_ids    uuid[] not null default '{}',
  retrieval_scores     jsonb not null default '[]'::jsonb,
  citations_offered    jsonb not null default '[]'::jsonb,
  citations_used       int[] not null default '{}',
  abstained            boolean not null default false,
  retrieval_latency_ms int,
  generation_latency_ms int,
  total_latency_ms     int,
  model                text,
  user_feedback        smallint check (user_feedback in (-1, 1)),
  feedback_note        text,
  created_at           timestamptz not null default now()
);

alter table public.chatbot_query_logs enable row level security;

drop policy if exists "Service role full access to chatbot query logs" on public.chatbot_query_logs;
create policy "Service role full access to chatbot query logs"
  on public.chatbot_query_logs for all
  using (auth.role() = 'service_role');

drop policy if exists "Admins can view chatbot query logs" on public.chatbot_query_logs;
create policy "Admins can view chatbot query logs"
  on public.chatbot_query_logs for select
  using (
    exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.role = 'admin'
    )
  );

create index if not exists chatbot_query_logs_created_idx
  on public.chatbot_query_logs (created_at desc);

create index if not exists chatbot_query_logs_session_idx
  on public.chatbot_query_logs (session_id);
