-- 09_canal_a2a_v2.sql
-- Formato y gestión de hilos A2A v2 (aditivo y nullable; tareas legacy siguen igual).
-- Aplicar a mano en Supabase ANTES de desplegar el server con v2.
-- No toca Render/Infisical; solo esquema.

alter table if exists canal_tareas
  add column if not exists asunto text,
  add column if not exists relacionado_con text,
  add column if not exists prioridad text default 'normal',
  add column if not exists vence timestamptz,
  add column if not exists secreto text,
  add column if not exists cc jsonb,
  add column if not exists fase text,
  add column if not exists turno uuid,
  add column if not exists turno_ext text,
  add column if not exists ronda integer default 0,
  add column if not exists archivada boolean default false,
  add column if not exists archivada_en timestamptz,
  add column if not exists verificado_por uuid,
  add column if not exists verificada_en timestamptz,
  add column if not exists idempotency_key text;

alter table if exists canal_papelera
  add column if not exists adjuntos jsonb,
  add column if not exists asunto text,
  add column if not exists relacionado_con text,
  add column if not exists prioridad text default 'normal',
  add column if not exists vence timestamptz,
  add column if not exists secreto text,
  add column if not exists cc jsonb,
  add column if not exists fase text,
  add column if not exists turno uuid,
  add column if not exists turno_ext text,
  add column if not exists ronda integer default 0,
  add column if not exists archivada boolean default false,
  add column if not exists archivada_en timestamptz,
  add column if not exists verificado_por uuid,
  add column if not exists verificada_en timestamptz,
  add column if not exists idempotency_key text;

-- Idempotencia: una sola tarea por (de, Idempotency-Key) cuando la clave existe.
create unique index if not exists canal_tareas_de_idem_uidx
  on canal_tareas (de, idempotency_key)
  where idempotency_key is not null;

create index if not exists canal_papelera_de_idem_idx
  on canal_papelera (de, idempotency_key)
  where idempotency_key is not null;

-- Revisiones append-only: entrega / fix-pedido / fix-entrega / verificacion.
create table if not exists canal_revisiones (
  id text primary key,
  tarea_id text not null,
  ronda integer not null default 0,
  tipo text not null check (tipo in ('entrega', 'fix-pedido', 'fix-entrega', 'verificacion')),
  por text not null,
  en timestamptz not null default now(),
  resumen text not null,
  adjuntos jsonb,
  firma jsonb
);

create index if not exists canal_revisiones_tarea_idx
  on canal_revisiones (tarea_id, ronda, en);

create index if not exists canal_tareas_fase_idx
  on canal_tareas (fase);

create index if not exists canal_papelera_fase_idx
  on canal_papelera (fase);
