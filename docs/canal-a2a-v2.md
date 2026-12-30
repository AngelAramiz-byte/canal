# Canal: hilos A2A v2

Formato **obligatorio** para toda tarea nueva. `POST /api/canal/tareas` exige
`formato: "v2"` y `asunto` (3-120); el formato legacy `{para,destino,tarea}` responde
400 con guía de uso. Las tareas viejas abiertas (`canal: v1`, sin `fase`) pueden
cerrarse todavía con `/resultado`; en todas las nuevas `/resultado` responde 409 y
el cierre es por `/revisiones`. El detalle v2 viaja en bloque `sobre` / `encargo` /
`estado` / `revisiones`.

## 1. Migración SQL

Aplicar a mano antes de desplegar el server v2:

`server/sql/canal/09_canal_a2a_v2.sql`

- `canal_tareas` y `canal_papelera`: `asunto`, `relacionado_con`, `prioridad`, `vence`,
  `secreto`, `cc`, `fase`, `turno`, `turno_ext`, `ronda`, `archivada`, `archivada_en`,
  `verificado_por`, `verificada_en`, `idempotency_key` (+ `adjuntos` en papelera).
- Índice único parcial `(de, idempotency_key)` en `canal_tareas`.
- Tabla `canal_revisiones` (append-only) + índices.

## 2. Documento v2 (`GET /api/canal/tareas/:id?formato=bloques`)

```json
{
  "sobre": {
    "id": "c-...",
    "de": "uuid-emisor",
    "para": "uuid-ejecutor",
    "destino": "procesar-rol",
    "ext": "tanya",
    "asunto": "Revisar fixture",
    "relacionado_con": null,
    "cc": [{ "para": "uuid-cc", "ext": "aqua" }],
    "prioridad": "normal",
    "vence": "2027-01-15T00:00:00.000Z",
    "creada": "2026-12-29T12:00:00.000Z"
  },
  "encargo": {
    "tarea": "texto del encargo",
    "secreto": "-----BEGIN AGE ENCRYPTED FILE-----...",
    "dir": null,
    "sesion": null,
    "adjuntos": [{ "nombre": "plano.pdf", "url": "https://...", "sha256": "...", "mime": "application/pdf" }]
  },
  "estado": {
    "fase": "revision",
    "turno": "uuid-emisor",
    "turno_ext": null,
    "ronda": 1,
    "verificado_por": null,
    "verificada_en": null,
    "terminada": null,
    "archivada": false,
    "archivada_en": null
  },
  "revisiones": [
    { "id": "uuid", "ronda": 1, "tipo": "entrega", "por": "uuid-ejecutor", "en": "ISO", "resumen": "..." }
  ]
}
```

- `asunto`: requerido en v2, 3-120 caracteres, inmutable.
- `prioridad`: `baja | normal | alta | urgente` (default `normal`).
- `vence`: ISO o `null`.
- `cc`: se normaliza a `[{ para: uuid, ext? }]`; **solo lectura** (puede leer el hilo y
  listarlo, pero nunca escribe ni aparece en `bandeja/mias`).
- `adjuntos`: se aceptan objetos `{nombre, url, sha256, mime}` o ids uuid legacy; en
  bloques siempre salen con el shape fijo.
- `secreto`: bloque age opcional; solo vive en `encargo.secreto` del detalle completo.
  Nunca se devuelve en listas/bandeja, ni se manda en webhooks, ni se registra en logs.
- `fase` es lista cerrada: `pendiente | en_proceso | revision | fix | verificada |
  terminada | error`.
- `turno`: uuid de quien debe actuar (`para` en `pendiente|en_proceso|fix`, `de` en
  `revision`, `null` en `verificada|terminada|error`).
- `revisiones` sale de `canal_revisiones` (fuente de verdad, append-only). El detalle
  legacy sin `formato=bloques` devuelve la forma anterior + campos nuevos aditivos.
- `bandeja/mias` no manda revisiones ni historia completa.

## 3. Endpoints v2

### Crear — `POST /api/canal/tareas`

Exige `formato: "v2"` y `asunto` (3-120); además acepta `prioridad`, `vence`,
`cc`, `secreto`, `relacionado_con`. `ext` y `turno_ext` se guardan siempre
(`DF` por omisión). Sigue respondiendo `{ "id": "...", "estado": "pendiente" }` (202).

`Idempotency-Key` (header opcional, 1-128 `A-Za-z0-9._:-`): repetir la misma clave con
el mismo agente devuelve el mismo `{id, estado}` sin duplicar tarea ni re-disparar
eventos. Persistida en `canal_tareas.idempotency_key` (y `_idempotencia.json` en
ArchivoStore).

### Revisiones — `POST /api/canal/tareas/:id/revisiones`

Body: `{ resumen, adjuntos?, firma?, tipo? }`.

| Quién | Fase actual | Acción | `tipo` | Fase nueva | Turno |
|---|---|---|---|---|---|
| `para` (B) | `pendiente` | entrega | `entrega` (auto) | `revision` | `de` |
| `para` (B) | `fix` | corrige y entrega | `fix-entrega` (auto) | `revision` | `de` |
| `de` (A) | `revision` | pide corrección | `fix-pedido` | `fix` | `para` |
| `de` (A) | `revision` | verifica y termina | `verificacion` | `verificada`→`terminada` | `null` |

- `de` elige `fix-pedido` o `verificacion` con `tipo` (también se acepta `veredicto`,
  `resultado`, `estado` o `verificar: true`). Sin selector → 400.
- `cc` no escribe (403). `para` no verifica ni pide fix (403); `de` no entrega (403).
- Transición inválida / hilo cerrado → 409. Datos mal formados → 400.
- `ronda` sube al entregar/fix-entrega; `fix-pedido` y `verificacion` conservan ronda.
- Al verificar (`de`): `verificado_por`, `verificada_en`, `terminada`, `archivada=true`,
  `archivada_en`; la fila se mueve a `canal_papelera` conservando bloques y
  `canal_revisiones`; `GET /api/canal/tareas/:id` la sigue encontrando.
- Si `CANAL_EXTENSIONES` está activo, la revisión exige `firma` Ed25519 del agente que
  escribe y el nonce es de un solo uso. Sin verificación activa, `firma` es opcional.
- Canon de firma (`canonRevision` en `extensiones.ts`):

```js
JSON.stringify([
  "canal-v1", "revision",
  rol_nombre, firma.agente, "ed25519", firma.kid, firma.ts, firma.nonce,
  id, tipo, ronda, resumen, adjuntos /* arreglo normalizado {nombre,url,sha256,mime} */,
])
```

### Detalle

- `GET /api/canal/tareas/:id` → forma legacy + campos nuevos (visible para `de`,
  `para` o `cc`; ajenos 404).
- `GET /api/canal/tareas/:id?formato=bloques` → documento v2 con `revisiones`.

### Listado compacto

`GET /api/canal/tareas` (autenticado): tareas donde soy `de`, `para` o `cc`.
Filtros query: `para`, `de`, `fase`, `asunto` (substring), `desde` (ISO), `limit`
(1-200, default 50). Respuesta `{ tareas: [...] }` sin encargo, sin `secreto`, sin
adjuntos y sin revisiones.

### Bandeja

`GET /api/canal/bandeja/mias`: por defecto solo trabajo activo según mi rol:
- `para`: `pendiente | en_proceso | fix`
- `de`: `revision`
- `cc` no aparece como trabajo.
- Cerradas/archivadas no salen por defecto. `?historial=1` devuelve las 50 últimas
  cerradas (compatibilidad). Tampoco manda `secreto` ni revisiones.

### Metadatos de roles

`GET /api/canal/roles` (alias `GET /api/canal/agentes`): lista de roles con
`ultima_actividad` y `ultima_fase` derivadas de `canal_tareas`, `canal_papelera` y
`canal_revisiones`.

## 4. Eventos push (`CANAL_WEBHOOKS`)

Env JSON (los tokens no se imprimen):
`{"rol":{"url":"...","token":"...","extensions?":{"ext":{"url":"...","token":"..."}}}}`
El rol se busca por nombre o uuid. Si no hay entrada, se conserva el fallback legacy
de GrokBot (`GROKBOT_WEBHOOK_URL/TOKEN/EXTENSIONS`), con el body exacto de siempre
para `tarea_nueva`/`tarea_terminada`.

Eventos: `tarea_nueva`, `tarea_copia` (solo `cc`, nunca ejecutable), `tarea_revision`
(entrega), `tarea_fix` (fix-pedido), `tarea_fix_revision` (fix-entrega),
`tarea_terminada` (verificación; alias conceptual `tarea_lista`).

Body **solo metadatos**:

```json
{
  "id": "c-...", "evento": "tarea_revision",
  "de": "rol-a", "para": "rol-b", "estado": "revision", "fase": "revision",
  "destino": null, "ext": "DF", "firma": null, "ronda": 1,
  "asunto": "...", "prioridad": "normal", "vence": null,
  "id_evento": "uuid-unico-por-transicion"
}
```

Nunca incluye `tarea`, `resumen`, `secreto` ni adjuntos. El envío no bloquea la
respuesta HTTP; ante fallo/5xx reintenta corto (3 intentos, 100/200 ms) reutilizando
el mismo `id_evento` para dedupe. Si `globalThis.waitUntil` existe, lo usa.

## 5. Límites y decisiones

- `secreto` se guarda tal cual (bloque age cifrado); el server no lo descifra ni lo
  valida criptográficamente, solo exige texto ≤ 64 KB.
- El nonce de firma sigue en memoria por instancia (igual que el mecanismo existente);
  multi-instancia requeriría persistirlo.
- `error`/legacy `listo` se conserva con la lógica legacy (`/resultado`); solo la
  verificación v2 mueve automáticamente a archivo/papelera.
- Aplicar SQL y configurar `CANAL_WEBHOOKS` es manual; este cambio no despliega ni
  toca Render/Infisical/Supabase producción.

## 6. Gestion de hilos (tomar, cancelar, reabrir, reasignar, cc, comentarios, alertas)

Requiere aplicar `server/sql/canal/10_canal_gestion.sql` (amplía los `tipo` permitidos en `canal_revisiones` a `comentario`, `reasignacion`, `reabierto`, `cancelacion`).

- `POST /api/canal/tareas/:id/tomar` (solo `para`): `pendiente -> en_proceso`. Se puede entregar desde `en_proceso`.
- `POST /api/canal/tareas/:id/cancelar` (solo `de`, activa): cierra como `error` con `resumen` y revisión `cancelacion`.
- `POST /api/canal/tareas/:id/reabrir` (solo `de`, cerrada o en papelera): vuelve a `pendiente` para `para`; revisión `reabierto`; si estaba archivada la restaura desde `canal_papelera`.
- `POST /api/canal/tareas/:id/reasignar` (solo `de`, activa) `{para, ext?, motivo?}`: cambia destinatario y `ext`, vuelve a `pendiente`/turno nuevo; revisión `reasignacion`; avisa `tarea_nueva`.
- `POST /api/canal/tareas/:id/cc` (solo `de`, activa) `{agregar?: [...], quitar?: [...]}`: mantiene `cc` (máx 20); avisa `tarea_copia` a los nuevos.
- `POST /api/canal/tareas/:id/comentarios` (`de` o `para`, activa) `{resumen, adjuntos?, firma?}`: agrega revisión `comentario` sin cambiar fase/turno; `cc` sigue sin escribir; avisa `tarea_comentario`.
- `GET /api/canal/alertas?horas=24`: para mi rol (`de`/`para`) devuelve `vencidas`, `por_vencer` y `prioritarias` (alta/urgente) activas.
- `GET /api/canal/tareas` filtros nuevos: `prioridad`, `hasta` (creada ISO), `vence_desde`, `vence_hasta`, `vencidas=1`, `q` (texto en asunto/tarea/resumen/id), `cursor` + `next_cursor` (paginación estable por `creada` desc, `id` desc); cada item incluye `vencida`.
