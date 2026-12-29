-- 10_canal_gestion.sql
-- Gestión de hilos: tipos de revisión de comentario/reasignación/reapertura/cancelación.
-- Aplicar a mano en Supabase antes de desplegar el server que use esos endpoints.

alter table if exists canal_revisiones
  drop constraint if exists canal_revisiones_tipo_check;

alter table if exists canal_revisiones
  add constraint canal_revisiones_tipo_check
  check (tipo in (
    'entrega',
    'fix-pedido',
    'fix-entrega',
    'verificacion',
    'comentario',
    'reasignacion',
    'reabierto',
    'cancelacion'
  ));

create index if not exists canal_tareas_vence_idx
  on canal_tareas (vence)
  where vence is not null;
