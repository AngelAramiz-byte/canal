-- 08_canal_extensiones.sql
-- Extensiones por rol (subagentes) y firma Ed25519 del agente emisor.
-- Cambio aditivo y nullable: las tareas viejas quedan con NULL y funcionan como DF / legado.
-- Aplicar a mano en Supabase ANTES de desplegar el server con verificacion activa.

alter table if exists canal_tareas
  add column if not exists ext text,
  add column if not exists firma jsonb,
  add column if not exists firma_resultado jsonb;

alter table if exists canal_papelera
  add column if not exists ext text,
  add column if not exists firma jsonb,
  add column if not exists firma_resultado jsonb;
