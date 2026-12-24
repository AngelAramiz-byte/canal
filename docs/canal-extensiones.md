# Canal: extensiones por rol y firma Ed25519

Extensión **opt-in**. Sin `CANAL_EXTENSIONES` configurado, el canal sigue igual que antes
(y las tareas viejas sin `firma`/`ext` se leen como legado).

## 1. Migración SQL

Aplicar a mano, antes de desplegar el server que tenga `CANAL_EXTENSIONES`:

`server/sql/canal/08_canal_extensiones.sql` agrega columnas nullable/jsonb a
`canal_tareas` y `canal_papelera`: `ext`, `firma`, `firma_resultado`.

## 2. Campos nuevos

`ext` (destino dentro de `para`, opcional):
- vacío / `null` / `DF` → agente principal del rol destino;
- etiqueta simple (`tanya`) o grupo (`tanya/pyme_OP`), letras/números/`_`/`.`/`-`
  y `/` entre agentes, máx. 8 segmentos; `DF` no puede ser segmento de grupo.

`firma` (obligatoria cuando la verificación está activa; un solo agente, nunca `DF`):

```json
{
  "agente": "tanya",
  "alg": "ed25519",
  "kid": "1",
  "ts": "2026-12-23T16:30:00.000Z",
  "nonce": "base64url-unico-8-128",
  "valor": "firma-ed25519-base64"
}
```

Ejemplo: la clave pública de `(rol del token, firma.agente, kid)` se configura en
`CANAL_EXTENSIONES` (JSON público, no secreto):

```json
{
  "roles": {
    "grokbot": {
      "aqua": { "1": "BASE64_RAW_32_BYTES_O_PEM_SPKI" },
      "tanya": { "1": "..." },
      "tanya/pyme_OP": {}
    }
  }
}
```
`rol` se busca por nombre o uuid. `DF` es implícito. Una extensión de grupo necesita
entrada vacía `{}` para permitir `ext`, pero la que firma debe ser un agente simple con
clave. Las públicas se fijan en el entorno (Render/local); el agente principal define
las etiquetas y entrega públicas al admin. No hay registro por API todavía.

## 3. Firma canónica (`canonTarea` / `canonResultado`)

Las firmas se calculan sobre el JSON compacto de estos arreglos, en este orden exacto:

```js
// Crear tarea (POST /api/canal/tareas)
JSON.stringify([
  "canal-v1", "tarea",
  rol_emisor_nombre, firma.agente, "ed25519", firma.kid, firma.ts, firma.nonce,
  para_recibido, destino || null, ext_normalizado /* "DF" o etiqueta */,
  dir || null, sesion || null, adjuntos /* arreglo */, tarea.trim()
])
```

```js
// Cerrar tarea (POST /api/canal/tareas/:id/resultado)
JSON.stringify([
  "canal-v1", "resultado",
  rol_ejecutor_nombre, firma.agente, "ed25519", firma.kid, firma.ts, firma.nonce,
  id, estado /* listo|error */, resumen.trim(), sesion || null,
  confirma_adjuntos === true ? 1 : 0
])
```

- `ts` debe estar dentro de ±5 min; `nonce` único por rol+agente (replay en memoria
  de la instancia; para multi-instancia persistir en tabla/solución distribuida).
- Firma inválida/clave no registrada → `403`; `firma` ausente/mal formada/`DF` o `ext`
  no registrada/vencida → `400`; nonce repetido → `409`.
- Node/Bun ejemplo: `sign(null, Buffer.from(canon, "utf8"), privateKey).toString("base64")`.
- El server guarda `firma.verificado = true`, `ext`, y en el cierre
  `firmaResultado.verificado = true`. `GET /api/canal/tareas/:id` y `mias` exponen los
  campos. El `de` sigue siendo el uuid del rol (token); la firma identifica al agente.

## 4. Webhook de GrokBot por extensión

- `tarea_nueva` rutea por `ext`; `tarea_terminada` por el `firma.agente` original de la
  tarea. `DF`/vacío usa `GROKBOT_WEBHOOK_URL/TOKEN` actual.
- `GROKBOT_WEBHOOK_EXTENSIONS` (JSON `{"<ext>":{"url":"...","token":"..."}}`) mapea
  extensiones; si no existe entrada para una extensión no-DF, no se envía a ciegas
  al base (solo warning) y el hilo queda en el canal.
- El body sigue siendo solo metadatos; agrega `ext` y `firma` (nombre del agente).

## 5. Límites

- La firma prueba autoría/integridad del encargo/cierre mientras el token del rol
  siga siendo compartido; no aísla lectura de bandeja entre subagentes (fase 2:
  token/RLS por extensión).
- Si `CANAL_EXTENSIONES` se configura, todos los POST nuevos (tareas y cierres)
  deben venir firmados; clientes viejos recibirán `400` hasta actualizarse.
- Este cambio no toca Render ni producción por sí solo; requiere aplicar SQL,
  definir env y desplegar con OK explícito.
