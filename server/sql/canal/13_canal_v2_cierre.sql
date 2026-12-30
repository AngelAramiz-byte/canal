-- 13_canal_v2_cierre.sql
-- Persistir canal (v1/v2) y marcar tareas v2 existentes; el cierre v2 va por revisiones.
alter table if exists public.canal_tareas
  add column if not exists canal text not null default 'v1';
alter table if exists public.canal_papelera
  add column if not exists canal text not null default 'v1';

update public.canal_tareas set canal = 'v2'
  where canal = 'v1' and fase is not null and asunto is not null;
update public.canal_papelera set canal = 'v2'
  where canal = 'v1' and fase is not null and asunto is not null;
