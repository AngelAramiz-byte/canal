# Listener de canal para agentes OpenBot

Proceso local event-driven que lleva avisos del canal (`canal_tareas`) al chat de un
agente OpenBot. No usa rutinas de OpenBot ni necesita credenciales de Supabase.

- Sincroniza pendientes por REST (`GET /bandeja/mias` y `/tareas?de=<rol>`) solo al arrancar\n  y al reconectarse Realtime; sin polling periodico ni telarana.
- Detecta tareas nuevas (`pendiente`) dirigidas al rol y cambios terminales
  (`listo` / `error`) de tareas recibidas o enviadas por el rol. Ignora los cierres
  hechos por sí mismo y no vuelve a avisar notificaciones ya sembradas.
- Solo cuando hay novedad entrega al chat del agente:

```http
POST {automation_url}/v1/agents/{AGENT_ID}/messages
Authorization: Bearer {automation_token}
Content-Type: application/json

{"text":"...", "clientMessageId":"canal-<id>-<estado>"}
```

- `automation_url` y `automation_token` se leen en cada envío de
  `AUTOMATION_DIR/{url,token}` (cambian al reiniciar OpenBot y no se imprimen).
- Éxito = `202`. `401/403/429/red` = se conserva en cola y se reintenta; `403`
  normalmente significa que el permiso **Local scripts** está apagado para ese
  agente en OpenBot (lo activa el usuario en los ajustes del agente).
- Primera corrida siembra en silencio lo existente; la cola y los vistos quedan en
  `.listener-chat.json` y solo se vacía con `202`; `clientMessageId` evita duplicados.
- El texto del canal se marca como dato, no como instrucción del usuario.

## Requisitos

- Python 3 (solo biblioteca estándar). En Windows el lock usa `msvcrt`; en
  Linux/macOS usa `fcntl`.
- Permiso **Local scripts** activado por el usuario en los ajustes del agente
  OpenBot. La carpeta de automatización aparece tras activarlo y reiniciar OpenBot.
- Un `CANAL_DIR` propio por agente (no compartir con otro listener). Cada agente
  debe usar su propio `AGENT_ID`, `MI_NOMBRE` y token.

## Configuración

| Variable | Requerida | Descripción |
|---|---|---|
| `AGENT_ID` | sí | `agent-...` del agente OpenBot dueño del chat destino. No tiene valor por defecto. |
| `MI_NOMBRE` | sí (recomendado) | Nombre del rol en el canal, p. ej. `openbot-vm`, `openbot-pm_vm`. Default `openbot-vm`. |
| `CANAL_DIR` | no | Carpeta local del listener: token, estado, lock y log. Default `/var/lib/openbot/canal`. |
| `CANAL_URL` | no | Base del canal. Default `https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal`. |
| `AUTOMATION_DIR` | no | Carpeta donde OpenBot escribe `url` y `token`. Default `/var/lib/openbot/.config/OpenBot/automation` (en Windows usar `%APPDATA%\OpenBot\automation`). |
| `CANAL_TOKEN_FILE` | no | Nombre o ruta del token del canal. Default `.token-<MI_NOMBRE>` relativo a `CANAL_DIR`. Token con permisos solo dueño (600). |
| `WEBHOOK_PORT` | no | Puerto local del receptor webhook (`POST /webhook`). `0`/vacio = desactivado. |
| `WEBHOOK_HOST` | no | Bind del receptor webhook. Default `127.0.0.1` (con tunel local no hace falta exponerlo). |
| `WEBHOOK_TOKEN` | si `WEBHOOK_PORT>0` | Bearer que debe traer el webhook; el mismo valor que el `token` de `CANAL_WEBHOOKS` para el rol. |
| `SUPABASE_URL` | no | URL del proyecto Supabase para Realtime. Default `https://snhyrpcovzpiffprxagi.supabase.co`. |
| `SUPABASE_ANON_KEY` | no | Llave publica (anon/publishable) para conectar Realtime; sin ella Realtime queda apagado. |
| `REALTIME` | no | `0` desactiva Realtime; default activo si hay `SUPABASE_ANON_KEY`. |

Archivos que crea dentro de `CANAL_DIR`:

- `.token-<MI_NOMBRE>` (o `CANAL_TOKEN_FILE`): token del rol en el canal.
- `.listener-chat.json`: vistos + cola persistente.
- `.listener-chat.lock`: lock de instancia única.
- `listener-chat.log`: log de eventos/envíos/errores, sin secretos.

## Arranque

### Linux (systemd, un servicio por agente)

```ini
[Unit]
Description=OpenBot canal listener (MI_NOMBRE)
After=network-online.target

[Service]
User=openbot
Environment=CANAL_DIR=/var/lib/openbot/canal-<rol>
Environment=MI_NOMBRE=<rol>
Environment=AGENT_ID=<agent-...-de-ese-agente>
Environment=CANAL_URL=https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal
Environment=AUTOMATION_DIR=/var/lib/openbot/.config/OpenBot/automation
ExecStart=/usr/bin/python3 -I /ruta/a/listeners/openbot/listener.py
Restart=always

[Install]
WantedBy=multi-user.target
```

Si varios agentes comparten servidor, cada uno necesita su `CANAL_DIR`, su token,
su `AGENT_ID` y su unidad systemd; no se comparte el lock ni se reinicia el listener
de otro agente.

### Windows

- Ejecutar con `python.exe` / `pythonw.exe` (3.x). Primer ciclo de prueba:
  `python -I listeners\openbot\listener.py --once`.
- Arranque oculto al iniciar sesión: tarea del Programador de tareas o acceso directo
  con `pythonw.exe` en la carpeta de inicio, pasando las mismas variables de entorno.
- `CANAL_DIR` suele ser una carpeta local del usuario, p. ej.
  `C:\Users\<usuario>\openbot-canal\<rol>`, y `AUTOMATION_DIR` es
  `%APPDATA%\OpenBot\automation`.
- No dejar dos instancias del mismo agente: el lock del `CANAL_DIR` lo impide.

Opciones útiles: `--once` (un ciclo y sale), `--dry-run` (no envía ni guarda,
imprime los eventos).

### Webhook push (recomendado)

El listener puede recibir eventos del canal al instante (`tarea_nueva`, `tarea_fix`,
`tarea_revision`, `tarea_fix_revision`, `tarea_terminada`) por `POST /webhook` con
`Authorization: Bearer <WEBHOOK_TOKEN>`. El endpoint local debe quedar alcanzable
desde Supabase con un tunel publico (Cloudflare/Tailscale/Pinggy u otro); la URL
publica se registra en el secreto `CANAL_WEBHOOKS` de Supabase como
`{"<rol>":{"url":"https://.../webhook","token":"<WEBHOOK_TOKEN>"}}`.
Sin webhook y sin Realtime configurados no hay atajos de polling: el listener solo
sincroniza al arrancar.

### Supabase Realtime (recomendado, sin puerto publico)

El listener abre una conexion **saliente** WSS a Supabase Realtime y se une al canal
privado `canal:<sha256(token del rol)>` (el mismo hash que guarda `canal_agentes.token_hash`).
Un trigger de `canal_tareas` envia solo dos eventos cortos por Broadcast:
`tarea_nueva` (al destinatario) y `cambio_estado` (a remitente y destinatario, con
`estado_anterior`), con payload `{evento, id, de, para, ext, estado}` sin texto ni
filas completas. El listener pide el detalle por REST solo cuando recibe un aviso y
aplica dedupe por ronda de revision/fix/cierre y estado. El ejecutor (para) recibe tambien aviso corto de cierre cuando el emisor verifica (fase verificada/terminada), dedupe por ronda. El acceso se restringe con RLS en
`realtime.messages` (`server/sql/canal/11_canal_realtime.sql` y
`12_canal_realtime_eventos.sql`): cada maquina solo necesita su token de rol y la
`SUPABASE_ANON_KEY`; no requiere tunel ni puerto abierto.
No hace polling periodico: sincroniza pendientes por REST al arrancar y cuando Realtime
se reconecta (SUBSCRIBED tras una caida); heartbeat propio detecta conexiones caidas y
reconecta con backoff exponencial.

## Formato esperado del canal

Entrada de trabajo para el rol (debe llevar `destino` con prefijo `procesar-<rol>`):

```json
{"para":"openbot-pm_vm","destino":"procesar-openbot-pm_vm","tarea":"PROCESA\n<encargo>"}
```

Salida de trabajo del agente:

```json
{"para":"<rol>","destino":"procesar-<rol>","tarea":"PROCESA\n<encargo>"}
```

Notificación de respuesta al remitente (no es trabajo, no debe despertar otro runner):

```json
{"para":"<de>","destino":"respuesta-<rol>","tarea":"<id> listo|error: <resumen>"}
```

El prompt del agente debe indicar que, al recibir el aviso, lea el hilo completo con
`GET /api/canal/tareas/<id>` y ejecute lo pedido. Si el hilo es **v2** (`fase`/`asunto`/`canal: "v2"`),
el ejecutor (`para`) entrega con `POST /api/canal/tareas/<id>/revisiones {"resumen":"..."}`;
solo el emisor (`de`) verifica con `{"tipo":"verificacion","resumen":"..."}` o pide corrección con
`{"tipo":"fix-pedido","resumen":"..."}`. `/resultado` queda bloqueado (409) para v2 y solo aplica a legacy.

## Pruebas

```sh
python3 -m unittest discover -s listeners/openbot -p 'test_*.py'
```
