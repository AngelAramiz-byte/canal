# Canal en Supabase Edge Function

Migración del servicio (`server/src/canal/`) para correr **solo** como Edge
Function `canal` en el proyecto Supabase `snhyrpcovzpiffprxagi`. Mantiene los
mismos endpoints, tokens `cb_...`, lógica y tests que Render/Bun.

## Estructura

- `supabase/config.toml`: `[functions.canal] verify_jwt = false` (la auth es
  `Authorization: Bearer cb_...` propia; `verify_jwt=true` rechazaría antes de
  llegar a Hono).
- `supabase/functions/canal/index.ts`: entrada Deno/Edge. Carga secretos
  (env o Infisical), monta `createCanalRoutes` y normaliza el path quitando
  `/functions/v1/canal` antes de pasarlo a Hono.
- `supabase/functions/canal/deno.json`: import map para `hono` y `postgres`.
- `supabase/functions/canal/edge-runtime.d.ts`: tipo de `EdgeRuntime`.
- `server/src/canal/edge-adapter.ts`: `normalizarPathCanal` /
  `normalizarPeticionCanal` (probados con Bun).

Rutas resultantes:

| Endpoint | URL en Supabase Edge |
|---|---|
| Salud | `https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/health` |
| API | `https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/api/canal/*` |
| MCP | `https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/mcp` |

## Compatibilidad Deno / Edge

- **`node:fs` fuera del grafo Edge**: `ArchivoStore` y `defaultBandejaDir`
  viven en `server/src/canal/store-archivo.ts` (solo tests/local). `store.ts`
  queda con tipos, interfaz y `SupaStore` (Postgres). `routes.ts` recibe el
  store por inyección (`store`) o crea `SupaStore` con `databaseUrl`; en Edge
  nunca se importa `node:fs`.
- **Archivos**: `archivos.ts` ya no importa `node:fs`/`node:path`. El disco
  local se inyecta con `ArchivosLocal` (`server/src/canal/archivos-local.ts`,
  solo Bun/dev). En Edge se usa Supabase Storage por REST con
  `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`.
- **Postgres**: se evaluó `postgres` (npm) 3.4.9 en Deno/Edge. Supabase soporta
  Postgres.js sobre TCP con `prepare: false` frente al **transaction pooler**
  (puerto 6543); se mantiene `postgres` con `prepare: false`, `max: 1` por
  isolate por defecto (configurable con `CANAL_DB_MAX`, 1–5) y `sql.begin(...)`
  para la transacción de archivado. No se reescribió con
  `@supabase/supabase-js`/REST. Requisito: `CANAL_DATABASE_URL` debe apuntar
  al pooler en modo transacción (no prepared statements, no pipelining).
- **Network Restrictions:** si el proyecto Supabase tiene Network Restrictions
  activas, las Edge Functions no pueden conectar directo a Postgres ni al
  pooler. Hay que desactivarlas/allowlistear la salida o pasar a `supabase-js`
  (PostgREST) antes del cutover.
- **Cripto**: `node:crypto` (SHA-256, HMAC-free tokens, Ed25519
  `createPublicKey`/`verify`) funciona en Deno por compatibilidad Node;
  `Buffer` se importa explícitamente de `node:buffer`.
- **Imports relativos**: los archivos de `server/src/canal/` usan extensión
  `.ts` explícita para que Deno los resuelva (`allowImportingTsExtensions` en
  `server/tsconfig.json`). Los tests Bun no cambian.
- **Webhooks no bloqueantes**: `webhook-grokbot.ts` usa
  `EdgeRuntime.waitUntil(promise)` cuando existe (roles y GrokBot legacy), con
  fallback `globalThis.waitUntil` y `void p.catch(...)`. No deja promesas sin
  capturar y no retrasa la respuesta 202/200.
- **Multipart y memoria**: Supabase Edge tiene 256 MB de memoria y bufferea el
  multipart en RAM (`formData()` + `arrayBuffer()` + hash + upload). El tope
  de 100 MB de Render no cabe. En Edge el tope por defecto es **10 MB**,
  configurable con `CANAL_MAX_ARCHIVO_MB` (recomendado ≤ 10 MB; no pasar de
  ~20 MB). Para archivos mayores, subir directo a Supabase Storage con URL
  firmada y referenciar el id/URL en el hilo. El tope local/Bun de 100 MB no
  cambia.
- **Límites de ejecución** (`EdgeRuntime.waitUntil` cuenta para el wall clock):
  CPU 2 s por isolate/request, wall clock 150 s (Free) / 400 s (pago), timeout
  de respuesta 150 s, bundle 20 MB con CLI (5 MB con deploy server-side).
  Los rate limits y nonces de firma en memoria son **por isolate**, no
  globales (igual que antes eran por instancia).

## Secretos y deploy

Comandos (no ejecutados en esta rama; sin credenciales de Supabase CLI no se
desplegó nada):

```sh
supabase login
supabase link --project-ref snhyrpcovzpiffprxagi

# Nombres de secretos (poner valores reales en el dashboard/CLI, nunca en git):
# CANAL_BOOTSTRAP CANAL_DATABASE_URL CANAL_EXTENSIONES CANAL_WEBHOOKS
# GROKBOT_WEBHOOK_URL GROKBOT_WEBHOOK_TOKEN GROKBOT_WEBHOOK_EXTENSIONS
# CANAL_MAX_ARCHIVO_MB (opcional, default 10)
# CANAL_DB_MAX (opcional, default 1; conexiones Postgres por isolate)
# Alternativa Infisical si no están CANAL_BOOTSTRAP/CANAL_DATABASE_URL en env:
# INFISICAL_CLIENT_ID INFISICAL_CLIENT_SECRET INFISICAL_PROJECT_ID (o _SLUG)
# INFISICAL_ENV INFISICAL_URL
supabase secrets set CANAL_BOOTSTRAP=... CANAL_DATABASE_URL=... \
  CANAL_EXTENSIONES=... CANAL_WEBHOOKS=... \
  GROKBOT_WEBHOOK_URL=... GROKBOT_WEBHOOK_TOKEN=... GROKBOT_WEBHOOK_EXTENSIONS=...

# --use-api permite importar server/src/canal fuera de supabase/.
# Requiere Supabase CLI con soporte --use-api/imports fuera de supabase/ (probar `supabase --version`; usar versión vigente).
supabase functions deploy canal --project-ref snhyrpcovzpiffprxagi --use-api --no-verify-jwt
```

`SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` las inyecta el runtime de Edge
Functions (por eso no se ponen con `secrets set`; el prefijo `SUPABASE_` está
reservado). `index.ts` también acepta `SUPABASE_SERVICE_KEY` y, si Infisical
está configurado, mezcla todos los secretos devueltos por Infisical con el env
de Supabase (`CANAL_EXTENSIONES`, `CANAL_WEBHOOKS`, `GROKBOT_WEBHOOK_*`, etc.).

Validación local si Deno está instalado (en esta máquina no está):

```sh
deno check --config supabase/functions/canal/deno.json supabase/functions/canal/index.ts
```

## Cutover (cuando el dueño autorice)

0. Confirmar en Supabase que **Network Restrictions** no bloqueen las Edge
   Functions hacia Postgres/pooler (o usar `supabase-js`).
1. Aplicar/verificar SQL del canal en la BD del proyecto (07, 08, 09) — **no
   se aplicó SQL en esta rama**.
2. Cambiar `CANAL_URL` de los listeners al nuevo base:
   `https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal` (sin `/` final).
3. Cambiar el conector MCP (Claude Duet u otro) a:
   `https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/mcp`.
4. Las variables de entorno de Render (`CANAL_BOOTSTRAP`, `CANAL_DATABASE_URL`,
   `WORKER_SHARED_SECRET`, etc. de `render.yaml`/dashboard) **ya no se usan**
   para el canal en Edge. El servicio Render actual no se tocó; puede quedar
   como rollback hasta que el dueño lo suspenda/elimine.

## Alcance de esta rama

- No se hizo merge, deploy, ni cambios en Supabase DB producción/Render.
- No se tocaron secretos reales.
- Tests Bun: `bun run --cwd server typecheck` y
  `bun test server/tests/canal*.test.ts` en verde.
