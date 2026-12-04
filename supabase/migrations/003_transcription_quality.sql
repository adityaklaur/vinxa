-- Vinxa — transcription accuracy & diarization upgrade (source-aware segments, word confidence, corrections,
-- post-meeting refinement). Apply in the Supabase SQL editor after 001 and 002. Idempotent.
-- The API detects whether this migration is applied; until it is, it keeps working with the old columns
-- (no word timings/confidence persisted, refinement disabled) and logs a warning at startup.

alter table segments
  add column if not exists source text check (source in ('mic', 'tab')),
  add column if not exists speaker_key text,
  add column if not exists words jsonb,                       -- [{w, s, e, c, sc?}] word text, ms, confidences
  add column if not exists confidence real,                   -- mean word recognition confidence
  add column if not exists speaker_confidence real,           -- mean diarization confidence (batch only)
  add column if not exists speaker_uncertain boolean not null default false,
  add column if not exists origin text not null default 'live' check (origin in ('live', 'refined')),
  add column if not exists edited boolean not null default false,
  add column if not exists original_text text,
  add column if not exists superseded boolean not null default false; -- replaced by a refined transcript

create index if not exists segments_current_idx on segments(meeting_id, superseded, start_ms);

alter table meetings
  add column if not exists vocabulary jsonb not null default '[]'::jsonb,
  add column if not exists local_speaker_mode text check (local_speaker_mode in ('single', 'diarize')),
  add column if not exists refinement jsonb;
