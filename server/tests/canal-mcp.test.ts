/* biome-ignore-all lint/suspicious/noExplicitAny: respuestas JSON-RPC dinamicas de prueba */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";

const BOOT = "alta-mcp-prueba";
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

async function env() {
  const dir = mkdtempSync(join(tmpdir(), "canal-mcp-"));
  dirs.push(dir);
  const app = createCanalRoutes({
    bootstrap: BOOT,
    store: new ArchivoStore(dir),
  });
  const reg = async (nombre: string) => {
    const r = await app.request("http://x/api/canal/agentes/registrar", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nombre, bootstrap: BOOT }),
    });
    expect(r.status).toBe(201);
    return (await r.json()) as { id: string; nombre: string; token: string };
  };
  return {
    app,
    pm: await reg("claude-duet"),
    op: await reg("opencode"),
  };
}

function mcp(
  app: ReturnType<typeof createCanalRoutes>,
  body: unknown,
  token?: string,
) {
  return app.request("http://x/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function toolCall(
  app: ReturnType<typeof createCanalRoutes>,
  token: string,
  name: string,
  args: unknown,
  id = 3,
) {
  return mcp(
    app,
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    },
    token,
  );
}

describe("MCP remoto del canal (/mcp)", () => {
  test("401 sin token con WWW-Authenticate, initialize y tools/list de 4 tools", async () => {
    const { app, pm } = await env();
    const sin = await mcp(app, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    expect(sin.status).toBe(401);
    expect(sin.headers.get("www-authenticate") ?? "").toContain("Bearer");

    const init = await mcp(
      app,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
      pm.token,
    );
    expect(init.status).toBe(200);
    const ij = (await init.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(ij.result.serverInfo.name).toBe("canal");
    expect(ij.result.protocolVersion).toBe("2025-03-26");
    expect(
      (ij.result.capabilities as Record<string, unknown>).tools,
    ).toBeDefined();

    const notif = await mcp(
      app,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      pm.token,
    );
    expect(notif.status).toBe(202);

    const list = await mcp(
      app,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      pm.token,
    );
    const lj = (await list.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(lj.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "bandeja_pendientes",
      "bandeja_ver",
      "bandeja_enviar",
      "bandeja_responder",
    ]);
  });

  test("tools MCP leen, cierran y envian tareas con identidad del token", async () => {
    const { app, pm, op } = await env();

    const crea = await app.request("http://x/api/canal/tareas", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${op.token}`,
      },
      body: JSON.stringify({
        formato: "v2",
        asunto: "Tarea MCP",
        para: "claude-duet",
        destino: "procesar-claude-duet",
        tarea: "haz desde canal",
      }),
    });
    expect(crea.status).toBe(202);
    const { id } = (await crea.json()) as { id: string };

    const pend = await toolCall(app, pm.token, "bandeja_pendientes", {});
    const pj = (await pend.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(pj.result.isError).toBeUndefined();
    const lista = JSON.parse(pj.result.content[0].text) as {
      tareas: { id: string; estado: string }[];
    };
    expect(
      lista.tareas.some((t) => t.id === id && t.estado === "pendiente"),
    ).toBe(true);

    const ver = await toolCall(app, pm.token, "bandeja_ver", { id });
    const vj = (await ver.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(JSON.parse(vj.result.content[0].text).id).toBe(id);

    const cierra = await toolCall(app, pm.token, "bandeja_responder", {
      id,
      estado: "listo",
      resumen: "hecho por MCP",
    });
    const cj = (await cierra.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(cj.result.isError).toBeUndefined();
    expect(JSON.parse(cj.result.content[0].text).tipo).toBe("entrega");
    expect(JSON.parse(cj.result.content[0].text).fase).toBe("revision");

    const otraVez = await toolCall(app, pm.token, "bandeja_responder", {
      id,
      resumen: "dup",
    });
    const oj = (await otraVez.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(oj.result.isError).toBe(true);

    const verifica = await toolCall(app, op.token, "bandeja_responder", {
      id,
      resumen: "visto bueno MCP",
      tipo: "verificacion",
    });
    const vjj = (await verifica.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(vjj.result.isError).toBeUndefined();
    expect(JSON.parse(vjj.result.content[0].text).fase).toBe("terminada");

    const legado = await toolCall(app, pm.token, "bandeja_enviar", {
      para: "opencode",
      tarea: "legacy no permitido",
    });
    const lj = (await legado.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(lj.result.isError).toBe(true);
    expect(JSON.parse(lj.result.content[0].text).error).toContain('formato:"v2"');

    const envia = await toolCall(app, pm.token, "bandeja_enviar", {
      formato: "v2",
      asunto: "Encargo MCP",
      para: "opencode",
      destino: "procesar-opencode",
      tarea: "encargo desde duet",
    });
    const ej = (await envia.json()) as any; // biome-ignore lint/suspicious/noExplicitAny: test response
    expect(ej.result.isError).toBeUndefined();
    const nuevo = JSON.parse(ej.result.content[0].text) as { id: string };
    const leer = await app.request(`http://x/api/canal/tareas/${nuevo.id}`, {
      headers: { authorization: `Bearer ${op.token}` },
    });
    expect(leer.status).toBe(200);
    const doc = (await leer.json()) as Record<string, unknown>;
    expect(doc.de).toBe(pm.id);
    expect(doc.destino).toBe("procesar-opencode");
    expect(doc.canal).toBe("v2");
    expect(doc.ext).toBe("DF");
    expect(doc.turno_ext).toBe("DF");
  });

  test("GET /mcp no soportado y método JSON-RPC desconocido devuelve error", async () => {
    const { app, pm } = await env();
    const g = await app.request("http://x/mcp", { method: "GET" });
    expect(g.status).toBe(405);
    const r = await mcp(
      app,
      { jsonrpc: "2.0", id: 9, method: "resources/list" },
      pm.token,
    );
    const j = (await r.json()) as { error?: { code?: number } };
    expect(j.error?.code).toBe(-32601);
  });
});
