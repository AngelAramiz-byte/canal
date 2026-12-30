# Canal: conector MCP remoto para Claude Duet

Endpoint remoto **Streamable HTTP (stateless)**: `POST /mcp` en el mismo servicio del
canal (`https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/mcp` cuando el deploy esté autorizado).

- Requiere `Authorization: Bearer <token de rol>` (el token vive en el conector de
  Claude o en el gestor de secretos, nunca en el chat/prompt). Cada token usa la
  identidad de su rol; no hay acceso cruzado.
- Sin token: `401` + `WWW-Authenticate: Bearer realm="canal-mcp"`.
- Protocolo: JSON-RPC MCP `initialize`, `notifications/initialized` (202),
  `ping`, `tools/list`, `tools/call`; `GET /mcp` devuelve 405 (no SSE).
- Tools expuestas (solo las 4 del canal, sin `vigilancia_*`):

| Tool | Args | Acción |
|---|---|---|
| `bandeja_pendientes` | `{}` | `GET /api/canal/bandeja/mias` con el rol del token |
| `bandeja_ver` | `{id}` | `GET /api/canal/tareas/:id` |
| `bandeja_enviar` | `{formato:"v2", asunto, para, tarea, ext?, dir?, sesion?, destino?, prioridad?, vence?, cc?, relacionado_con?, idempotency_key?}` | `POST /api/canal/tareas` (v2 obligatorio) |
| `bandeja_responder` | `{id, resumen, tipo?: verificacion\|fix-pedido, estado?, sesion?}` | En v2: `POST /api/canal/tareas/:id/revisiones` (para entrega; de verifica o pide fix). Legacy: `/resultado` |

Las tools delegan en la misma API y reglas del canal (validaciones, pertenencia,
cierre único 409, webhook de GrokBot si aplica). No exigen `ext` ni `firma` mientras
esa verificación esté apagada.

## Agregar en Claude Duet (después del deploy)

1. Claude → **Customize > Connectors > + Add > Add custom connector** (en algunas
   versiones: **Ajustes > Plugins > Add custom connector** / **Connections**).
2. Nombre: `canal`.
3. URL: `https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/mcp` (HTTPS público puerto 443; Anthropic
   conecta desde su nube, no desde tu PC).
4. Autenticación: **API key** (o **No sign-in** con header adicional):
   - Send as: `Authorization: Bearer` (añade `Bearer` solo).
   - Key/token: el token del rol `claude-duet` (entregado por el operador; queda
     cifrado en el conector). No usar tokens de otros roles.
5. Conectar y pedirle a Duet que liste/use las tools del conector `canal`.
6. Probar con una tarea del canal `para:"claude-duet"`,
   `destino:"procesar-claude-duet"`; debe leerla, cerrarla y responder con
   `destino:"respuesta-claude-duet"`.

No hay OAuth implementado en esta fase; si Claude no permite API key/request header
según tu plan, hay que agregar OAuth antes de conectar. No merge/deploy sin OK.
