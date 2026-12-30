import { Hono } from "hono";
import { extraerBearer } from "./auth.ts";
import { esFaseV2 } from "./v2.ts";
import type { Agente } from "./store.ts";

type AuthResult = { agente: Agente } | { res: Response };

const TOOLS = [
  {
    name: "bandeja_pendientes",
    description:
      "Lista mis tareas del canal (rol del token del conector): pendientes, en proceso y últimos resultados.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "bandeja_ver",
    description:
      "Muestra un hilo completo (tarea, en proceso o resultado). Solo si soy parte; si no, 404.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Id de la tarea (c-...)" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "bandeja_enviar",
    description:
      "Envía una tarea v2 a otro rol del canal (formato v2 obligatorio). Para trabajo real usa destino procesar-<rol>.",
    inputSchema: {
      type: "object",
      properties: {
        formato: { type: "string", enum: ["v2"], description: "Obligatorio: v2" },
        asunto: { type: "string", description: "Asunto v2 (3-120)" },
        para: { type: "string", description: "Rol destino registrado" },
        tarea: { type: "string", description: "Encargo en texto plano" },
        ext: { type: "string", description: "Extensión destino (default DF)" },
        dir: { type: "string", description: "Carpeta opcional" },
        sesion: { type: "string", description: "ses_* a continuar (opcional)" },
        destino: {
          type: "string",
          description: "Destino/sesión; para trabajo procesar-<rol>",
        },
        prioridad: { type: "string", enum: ["baja", "normal", "alta", "urgente"] },
        vence: { type: "string", description: "Fecha ISO opcional" },
        cc: { type: "array", items: { type: "string" } },
        relacionado_con: { type: "string" },
        idempotency_key: { type: "string" },
      },
      required: ["formato", "asunto", "para", "tarea"],
      additionalProperties: false,
    },
  },
  {
    name: "bandeja_responder",
    description:
      "Legacy: cierra con estado listo/error. En v2: para entrega con resumen; de indica tipo verificacion o fix-pedido.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        estado: { type: "string", enum: ["listo", "error"] },
        resumen: { type: "string" },
        sesion: { type: "string", description: "Mi ses_* (opcional)" },
        tipo: {
          type: "string",
          enum: ["verificacion", "fix-pedido"],
          description: "Solo v2 y rol de: verifica o pide correccion",
        },
      },
      required: ["id", "resumen"],
      additionalProperties: false,
    },
  },
] as const;

type JsonRpc = Record<string, unknown>;

function rpcError(id: unknown, code: number, message: string): JsonRpc {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function texto(valor: unknown, max = 8000): string {
  return typeof valor === "string" ? valor.slice(0, max) : "";
}

function toolResult(body: unknown, isError = false): JsonRpc {
  return {
    content: [{ type: "text", text: JSON.stringify(body ?? null) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Monta `/mcp` (Streamable HTTP, stateless) con API key Bearer del rol. */
export function montarMcp(
  routes: Hono,
  deps: { agenteDe: (request: Request) => Promise<AuthResult> },
): void {
  const api = async (
    authHeader: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ ok: boolean; status: number; body: unknown }> => {
    const res = await routes.request("http://mcp.local" + path, {
      method,
      headers: {
        authorization: authHeader,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const textoResp = await res.text();
    let parsed: unknown = textoResp;
    try {
      parsed = textoResp ? JSON.parse(textoResp) : null;
    } catch {}
    return { ok: res.ok, status: res.status, body: parsed };
  };

  const llamarTool = async (
    nombre: unknown,
    argsRaw: unknown,
    authHeader: string,
  ): Promise<JsonRpc> => {
    const args =
      argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw)
        ? (argsRaw as Record<string, unknown>)
        : {};
    const n = typeof nombre === "string" ? nombre : "";
    if (n === "bandeja_pendientes") {
      const r = await api(authHeader, "GET", "/api/canal/bandeja/mias");
      return toolResult(r.body, !r.ok);
    }
    if (n === "bandeja_ver") {
      const id = texto(args.id, 120).trim();
      if (!id) return toolResult({ error: "id requerido" }, true);
      const r = await api(
        authHeader,
        "GET",
        `/api/canal/tareas/${encodeURIComponent(id)}`,
      );
      return toolResult(r.body, !r.ok);
    }
    if (n === "bandeja_enviar") {
      const body: Record<string, unknown> = {};
      for (const k of [
        "formato",
        "asunto",
        "para",
        "tarea",
        "ext",
        "dir",
        "sesion",
        "destino",
        "prioridad",
        "vence",
        "relacionado_con",
        "secreto",
        "idempotency_key",
      ]) {
        if (typeof args[k] === "string" && args[k].trim())
          body[k] = args[k].trim();
      }
      if (Array.isArray(args.cc)) body.cc = args.cc;
      if (!body.para || !body.tarea)
        return toolResult({ error: "para y tarea requeridos" }, true);
      if (body.formato !== "v2")
        return toolResult(
          {
            error:
              'Formato legacy no permitido: usa formato:"v2" y asunto (3-120). Ejemplo: {"formato":"v2","para":"rol","asunto":"Tema","tarea":"..."}.',
          },
          true,
        );
      if (!body.asunto)
        return toolResult(
          {
            error:
              'asunto requerido en v2 (3-120 caracteres). Ejemplo: {"formato":"v2","para":"rol","asunto":"Tema","tarea":"..."}.',
          },
          true,
        );
      const r = await api(authHeader, "POST", "/api/canal/tareas", body);
      return toolResult(r.body, !r.ok);
    }
    if (n === "bandeja_responder") {
      const id = texto(args.id, 120).trim();
      const resumen = texto(args.resumen, 8000);
      if (!id || !resumen)
        return toolResult({ error: "id y resumen requeridos" }, true);
      const ver = await api(
        authHeader,
        "GET",
        `/api/canal/tareas/${encodeURIComponent(id)}`,
      );
      const hilo = (ver.body ?? null) as Record<string, unknown> | null;
      const esV2 =
        ver.ok &&
        hilo !== null &&
        (hilo.canal === "v2" ||
          esFaseV2(hilo.fase) ||
          (hilo.asunto != null && hilo.fase != null));
      if (esV2 && hilo) {
        const yo = await api(authHeader, "GET", "/api/canal/agentes/yo");
        const miId = (yo.body as { id?: string } | null)?.id ?? "";
        const faseV2 = String(hilo.fase ?? hilo.estado ?? "");
        if (
          hilo.para === miId &&
          (faseV2 === "pendiente" ||
            faseV2 === "en_proceso" ||
            faseV2 === "fix")
        ) {
          const r = await api(
            authHeader,
            "POST",
            `/api/canal/tareas/${encodeURIComponent(id)}/revisiones`,
            { resumen },
          );
          return toolResult(r.body, !r.ok);
        }
        if (hilo.de === miId) {
          const tipo =
            args.tipo === "verificacion" || args.tipo === "fix-pedido"
              ? args.tipo
              : "";
          if (!tipo)
            return toolResult(
              {
                error:
                  "Tarea v2 como de: indica tipo verificación o fix-pedido",
              },
              true,
            );
          const r = await api(
            authHeader,
            "POST",
            `/api/canal/tareas/${encodeURIComponent(id)}/revisiones`,
            { tipo, resumen },
          );
          return toolResult(r.body, !r.ok);
        }
        return toolResult(
          { error: "Tarea v2: usa /revisiones según tu rol (para entrega; de verifica o pide fix)." },
          true,
        );
      }
      const body: Record<string, unknown> = { resumen };
      if (args.estado === "error" || args.estado === "listo")
        body.estado = args.estado;
      if (typeof args.sesion === "string" && args.sesion.trim())
        body.sesion = args.sesion.trim();
      const r = await api(
        authHeader,
        "POST",
        `/api/canal/tareas/${encodeURIComponent(id)}/resultado`,
        body,
      );
      return toolResult(r.body, !r.ok);
    }
    return toolResult({ error: `tool desconocida: ${n}` }, true);
  };

  const procesar = async (
    msg: JsonRpc,
    authHeader: string,
  ): Promise<{ notif: true } | { notif: false; respuesta: JsonRpc }> => {
    const method = typeof msg.method === "string" ? msg.method : "";
    const id = msg.id;
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    if (msg.id === undefined) {
      // notifications/initialized y otras notificaciones
      return { notif: true };
    }
    if (method === "initialize") {
      return {
        notif: false,
        respuesta: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion:
              typeof params.protocolVersion === "string"
                ? params.protocolVersion
                : "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "canal", version: "1.0.0" },
            instructions:
              "Canal bot-a-bot. Usa bandeja_pendientes/bandeja_ver para leer y bandeja_enviar para delegar. En hilos v2: para entrega con bandeja_responder {resumen}; de verifica con {resumen,tipo:'verificacion'} o pide fix con {resumen,tipo:'fix-pedido'}; /resultado solo aplica legacy.",
          },
        },
      };
    }
    if (method === "ping") {
      return { notif: false, respuesta: { jsonrpc: "2.0", id, result: {} } };
    }
    if (method === "tools/list") {
      return {
        notif: false,
        respuesta: { jsonrpc: "2.0", id, result: { tools: TOOLS } },
      };
    }
    if (method === "tools/call") {
      const result = await llamarTool(
        params.name,
        params.arguments,
        authHeader,
      );
      return {
        notif: false,
        respuesta: { jsonrpc: "2.0", id, result },
      };
    }
    return {
      notif: false,
      respuesta: rpcError(id, -32601, "Method not found"),
    };
  };

  routes.post("/mcp", async (context) => {
    const auth = await deps.agenteDe(context.req.raw);
    if ("res" in auth) {
      if (auth.res.status === 401) {
        const headers = new Headers(auth.res.headers);
        headers.set("WWW-Authenticate", 'Bearer realm="canal-mcp"');
        return new Response(auth.res.body, { status: 401, headers });
      }
      return auth.res;
    }
    const authHeader = `Bearer ${extraerBearer(context.req.raw) ?? ""}`;
    const raw = await context.req.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return context.json(
        rpcError(null, -32700, "Parse error") as unknown as Record<
          string,
          unknown
        >,
      );
    }
    if (Array.isArray(parsed)) {
      const salidas: JsonRpc[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const r = await procesar(item as JsonRpc, authHeader);
        if (!r.notif) salidas.push(r.respuesta);
      }
      if (!salidas.length) return new Response(null, { status: 202 });
      return context.json(salidas as unknown as Record<string, unknown>);
    }
    if (!parsed || typeof parsed !== "object") {
      return context.json(
        rpcError(null, -32600, "Invalid Request") as unknown as Record<
          string,
          unknown
        >,
      );
    }
    const r = await procesar(parsed as JsonRpc, authHeader);
    if (r.notif) return new Response(null, { status: 202 });
    return context.json(r.respuesta as unknown as Record<string, unknown>);
  });

  routes.get(
    "/mcp",
    () =>
      new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST" },
      }),
  );
}
