-- 07_canal_archivos.sql — Archivos grandes fuera de Postgres (referencias + Storage).
-- LO APLICA EL DUEÑO en el SQL editor de Supabase (tras 06_canal_papelera.sql).
-- Crea también el bucket privado "canal" en Storage (o desde el dashboard).
-- El servidor sube con service key; los agentes solo ven ids y URLs firmadas 60 s.

insert into storage.buckets (id, name, public)
values ('canal', 'canal', false)
on conflict (id) do nothing;

create table if not exists canal_archivos (
  id uuid primary key,
  nombre text not null,
  bytes bigint not null,
  sha256 text not null,
  bucket_path text not null,
  tipo text,
  subido_por uuid not null references canal_agentes (id),
  creada timestamptz not null default now()
);

create index if not exists canal_archivos_subido_idx on canal_archivos (subido_por, creada desc);

-- Referencias en el hilo (ids de canal_archivos), sin inflar `tarea`.
alter table canal_tareas
  add column if not exists adjuntos jsonb;

alter table canal_papelera
  add column if not exists adjuntos jsonb;
