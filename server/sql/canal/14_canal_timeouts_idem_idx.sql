-- 14_canal_timeouts_idem_idx.sql
-- Timeouts de rol Edge, idempotencia de revisiones e indices para mias/detalle.

do $$
begin
  execute format('alter role %I set statement_timeout = %L', current_user, '7000ms');
  execute format('alter role %I set lock_timeout = %L', current_user, '3000ms');
end $$;

alter table if exists public.canal_revisiones
  add column if not exists idempotency_key text;

create unique index if not exists canal_revisiones_por_idem_uidx
  on public.canal_revisiones (por, idempotency_key)
  where idempotency_key is not null;

create index if not exists canal_tareas_mias_para_idx
  on public.canal_tareas (para, creada desc)
  where coalesce(fase, estado) in ('pendiente', 'en_proceso', 'fix');

create index if not exists canal_tareas_mias_de_idx
  on public.canal_tareas (de, creada desc)
  where fase = 'revision';

create index if not exists canal_tareas_hist_de_idx
  on public.canal_tareas (de, creada desc)
  where coalesce(fase, estado) in ('listo', 'error');

create index if not exists canal_tareas_hist_para_idx
  on public.canal_tareas (para, creada desc)
  where coalesce(fase, estado) in ('listo', 'error');

create index if not exists canal_papelera_id_idx
  on public.canal_papelera (id);

create index if not exists canal_revisiones_tarea_id_idx
  on public.canal_revisiones (tarea_id, ronda, en, id);

create index if not exists canal_papelera_hist_de_idx
  on public.canal_papelera (de, (coalesce(archivada_en, terminada, creada)) desc)
  where fase in ('terminada', 'verificada', 'error')
    or (fase is null and estado in ('listo', 'error'));

create index if not exists canal_papelera_hist_para_idx
  on public.canal_papelera (para, (coalesce(archivada_en, terminada, creada)) desc)
  where fase in ('terminada', 'verificada', 'error')
    or (fase is null and estado in ('listo', 'error'));
