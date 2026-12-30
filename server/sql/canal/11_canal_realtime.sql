-- 11_canal_realtime.sql
-- Avisos push cortos por Supabase Realtime Broadcast (canal privado con RLS).
-- Token del canal por rol = sha256(token del agente), ya almacenado en
-- canal_agentes.token_hash; el listener lo deriva de su .token-<rol>.
-- Aplicar a mano en Supabase antes de usar el listener Realtime.

create or replace function public.canal_realtime_token_valido(p_topic text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.canal_agentes a
    where ('canal:' || a.token_hash) = p_topic
  );
$$;

revoke all on function public.canal_realtime_token_valido(text) from public;
grant execute on function public.canal_realtime_token_valido(text) to anon, authenticated;

drop policy if exists canal_realtime_recibir on realtime.messages;
create policy canal_realtime_recibir on realtime.messages
  for select to anon, authenticated
  using (public.canal_realtime_token_valido(realtime.topic()));

create or replace function public.canal_realtime_aviso()
returns trigger
language plpgsql
security definer
set search_path = public, realtime
as $$
declare
  payload jsonb;
  v_topic text;
begin
  payload := jsonb_build_object(
    'id', NEW.id,
    'de', NEW.de::text,
    'para', NEW.para::text,
    'ext', NEW.ext,
    'estado', coalesce(NEW.fase, NEW.estado)
  );

  if TG_OP = 'INSERT' then
    select 'canal:' || a.token_hash into v_topic
      from public.canal_agentes a where a.id = NEW.para;
    if v_topic is not null then
      perform realtime.send(payload, 'aviso', v_topic, true);
    end if;
  elsif TG_OP = 'UPDATE' then
    if NEW.fase is distinct from OLD.fase
       or NEW.estado is distinct from OLD.estado
       or NEW.para is distinct from OLD.para
       or NEW.turno is distinct from OLD.turno then
      if NEW.para is not null then
        select 'canal:' || a.token_hash into v_topic
          from public.canal_agentes a where a.id = NEW.para;
        if v_topic is not null then
          perform realtime.send(payload, 'aviso', v_topic, true);
        end if;
      end if;
      if NEW.de is not null and NEW.de is distinct from NEW.para then
        select 'canal:' || a.token_hash into v_topic
          from public.canal_agentes a where a.id = NEW.de;
        if v_topic is not null then
          perform realtime.send(payload, 'aviso', v_topic, true);
        end if;
      end if;
    end if;
  end if;

  return NEW;
end;
$$;

drop trigger if exists canal_tareas_realtime_aviso on public.canal_tareas;
create trigger canal_tareas_realtime_aviso
  after insert or update of fase, estado, para, turno
  on public.canal_tareas
  for each row execute function public.canal_realtime_aviso();
