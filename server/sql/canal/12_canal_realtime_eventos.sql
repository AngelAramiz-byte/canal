-- 12_canal_realtime_eventos.sql
-- Ajuste Realtime: solo dos eventos minimos por rol:
--   tarea_nueva   (INSERT; solo al topic de `para`)
--   cambio_estado (UPDATE con cambio real de estado; topic de `de` y `para`,
--                  incluye estado_anterior)
-- Sin texto de tarea, filas completas, comentarios, metadatos ni archivado.
-- Aplicar a mano en Supabase despues de 11_canal_realtime.sql.

create or replace function public.canal_realtime_aviso()
returns trigger
language plpgsql
security definer
set search_path = public, realtime
as $$
declare
  payload jsonb;
  v_topic text;
  v_estado text;
  v_anterior text;
begin
  v_estado := coalesce(NEW.fase, NEW.estado);

  if TG_OP = 'INSERT' then
    payload := jsonb_build_object(
      'evento', 'tarea_nueva',
      'id', NEW.id,
      'de', NEW.de::text,
      'para', NEW.para::text,
      'ext', NEW.ext,
      'estado', v_estado
    );
    select 'canal:' || a.token_hash into v_topic
      from public.canal_agentes a where a.id = NEW.para;
    if v_topic is not null then
      perform realtime.send(payload, 'tarea_nueva', v_topic, true);
    end if;

  elsif TG_OP = 'UPDATE' then
    v_anterior := coalesce(OLD.fase, OLD.estado);
    if v_estado is distinct from v_anterior then
      payload := jsonb_build_object(
        'evento', 'cambio_estado',
        'id', NEW.id,
        'de', NEW.de::text,
        'para', NEW.para::text,
        'ext', NEW.ext,
        'estado', v_estado,
        'estado_anterior', v_anterior
      );
      if NEW.de is not null then
        select 'canal:' || a.token_hash into v_topic
          from public.canal_agentes a where a.id = NEW.de;
        if v_topic is not null then
          perform realtime.send(payload, 'cambio_estado', v_topic, true);
        end if;
      end if;
      if NEW.para is not null and NEW.para is distinct from NEW.de then
        select 'canal:' || a.token_hash into v_topic
          from public.canal_agentes a where a.id = NEW.para;
        if v_topic is not null then
          perform realtime.send(payload, 'cambio_estado', v_topic, true);
        end if;
      end if;
    end if;
  end if;

  return NEW;
end;
$$;

drop trigger if exists canal_tareas_realtime_aviso on public.canal_tareas;
create trigger canal_tareas_realtime_aviso
  after insert or update of fase, estado
  on public.canal_tareas
  for each row execute function public.canal_realtime_aviso();
