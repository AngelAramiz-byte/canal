# Listener

> v2 es obligatorio para crear tareas nuevas: `POST /api/canal/tareas` exige `formato: "v2"` y `asunto` (3-120); el formato legacy responde 400. OpenCode del canal (Supabase Realtime privado)

`realtime-canal.ts` corre en Bun y despierta una sesión fija de OpenCode cuando llega
trabajo del canal. No abre puertos ni usa túnel/webhook.

- Conexión **saliente** WSS a Supabase Realtime (`SUPABASE_URL` + `SUPABASE_ANON_KEY`)
  al canal privado `canal:<sha256(token del rol)>` con RLS (`realtime.messages`).
- Escucha solo dos eventos Broadcast mínimos del trigger `canal_tareas`:
  `tarea_nueva` (destinatario) y `cambio_estado` (remitente/destinatario, con
  `estado_anterior`). El detalle se pide por REST solo cuando hace falta.
- Sincroniza pendientes por REST (`/bandeja/mias`, `/tareas?de=<rol>`) únicamente al
  arrancar y al reconectarse Realtime; sin polling periódico.
- Heartbeat propio cada 20 s; si no llega respuesta o se cae el socket, reconecta con
  backoff 1→60 s.
- Dedupe de tareas nuevas/resultados/revisiones y puede ejecutar `opencode run` con
  la sesión configurada (`SESION`).

## Configuración (`.realtime-<rol>.env`)

```dotenv
SUPABASE_URL=https://snhyrpcovzpiffprxagi.supabase.co
SUPABASE_ANON_KEY=<llave publica anon/publishable>
CANAL_TOKEN_FILE=.token-<rol>
ROL=<rol>
WORKDIR=C:\ruta\de\trabajo
OPENCODE_BIN=C:\ruta\opencode.exe
SESION=ses_...
DESTINO_PREFIX=procesar-
LOG_FILE=realtime-<rol>.log
```

No requiere `SUPABASE_KEY` de servicio, `WEBHOOK_PORT` ni túnel.
