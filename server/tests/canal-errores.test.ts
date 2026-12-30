import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";

const BOOT = "alta-errores-canal";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

function req(
  app: ReturnType<typeof createCanalRoutes>,
  metodo: string,
  ruta: string,
  cuerpo?: unknown,
  token?: string,
  extra: Record<string, string> = {},
) {
  return app.request(ruta, {
    method: metodo,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "user-agent": "test-node-client",
      ...extra,
    },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
}

async function registrar(
  app: ReturnType<typeof createCanalRoutes>,
  nombre: string,
) {
  const r = await req(app, "POST", "/api/canal/agentes/registrar", {
    nombre,
    bootstrap: BOOT,
  });
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; nombre: string; token: string };
}

class StoreQueFalla extends ArchivoStore {
  descartes = 0;
  override async leerTarea(_id: string): Promise<never> {
    throw new Error("timeout simulado de consulta");
  }
  override async mias(): Promise<never> {
    throw new Error("timeout simulado de consulta");
  }
  override async descartarConexion() {
    this.descartes += 1;
  }
}

describe("canal: errores de BD y bandeja resumida", () => {
  test("bandeja/mias pagina, trunca tarea y valida limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-errores-"));
    dirs.push(dir);
    const app = createCanalRoutes({
      bootstrap: BOOT,
      store: new ArchivoStore(dir),
      webhook: { env: {} },
    });
    const alfa = await registrar(app, "alfa");
    const beta = await registrar(app, "beta");
    for (let i = 0; i < 3; i += 1) {
      const r = await req(
        app,
        "POST",
        "/api/canal/tareas",
        { formato: "v2", asunto: `Prueba ${i}`, para: "beta", tarea: "x".repeat(1500), destino: `procesar-beta` },
        alfa.token,
      );
      expect(r.status).toBe(202);
    }
    const res = await req(
      app,
      "GET",
      "/api/canal/bandeja/mias?limit=2",
      undefined,
      beta.token,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tareas: { tarea: string }[];
      total: number;
      limit: number;
      hay_mas: boolean;
    };
    expect(body.tareas.length).toBe(2);
    expect(body.total).toBe(3);
    expect(body.limit).toBe(2);
    expect(body.hay_mas).toBe(true);
    expect(body.tareas[0].tarea.length).toBeLessThanOrEqual(600);
    expect(
      (
        await req(
          app,
          "GET",
          "/api/canal/bandeja/mias?limit=abc",
          undefined,
          beta.token,
        )
      ).status,
    ).toBe(400);
  });

  test("GET tarea y mias devuelven 503 y descartan conexion ante error de BD", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-errores-"));
    dirs.push(dir);
    const base = createCanalRoutes({
      bootstrap: BOOT,
      store: new ArchivoStore(dir),
      webhook: { env: {} },
    });
    const alfa = await registrar(base, "alfa");
    const beta = await registrar(base, "beta");
    const cr = await req(
      base,
      "POST",
      "/api/canal/tareas",
      { para: "beta", tarea: "algo" },
      alfa.token,
    );
    const { id } = (await cr.json()) as { id: string };

    const store = new StoreQueFalla(dir);
    const rota = createCanalRoutes({
      bootstrap: BOOT,
      store,
      webhook: { env: {} },
    });
    const det = await req(
      rota,
      "GET",
      `/api/canal/tareas/${id}`,
      undefined,
      beta.token,
    );
    expect(det.status).toBe(503);
    expect(det.headers.get("retry-after")).toBe("2");
    expect(((await det.json()) as { error: string }).error).toContain("Error");
    const mias = await req(
      rota,
      "GET",
      "/api/canal/bandeja/mias",
      undefined,
      beta.token,
    );
    expect(mias.status).toBe(503);
    expect(mias.headers.get("retry-after")).toBe("2");
    expect(((await mias.json()) as { tareas?: unknown }).tareas).toBeUndefined();
    expect(store.descartes).toBeGreaterThanOrEqual(2);
  });

  test("POST /tareas acepta idempotency_key en body y no duplica", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-errores-"));
    dirs.push(dir);
    const app = createCanalRoutes({
      bootstrap: BOOT,
      store: new ArchivoStore(dir),
      webhook: { env: {} },
    });
    const alfa = await registrar(app, "alfa");
    const beta = await registrar(app, "beta");
    const r1 = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { formato: "v2", asunto: "Idempotencia body", para: "beta", tarea: "solo una vez", idempotency_key: "body-key-1" },
      alfa.token,
    );
    const r2 = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { formato: "v2", asunto: "Idempotencia body", para: "beta", tarea: "solo una vez", idempotency_key: "body-key-1" },
      alfa.token,
    );
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    const j1 = (await r1.json()) as { id: string };
    const j2 = (await r2.json()) as { id: string };
    expect(j2.id).toBe(j1.id);
    const mias = await req(
      app,
      "GET",
      "/api/canal/bandeja/mias",
      undefined,
      beta.token,
    );
    const body = (await mias.json()) as { tareas: { id: string }[] };
    expect(body.tareas.filter((t) => t.id === j1.id).length).toBe(1);
  });

  test("POST /revisiones es idempotente con la misma clave (incluso tras cerrar)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-errores-"));
    dirs.push(dir);
    const app = createCanalRoutes({
      bootstrap: BOOT,
      store: new ArchivoStore(dir),
      webhook: { env: {} },
    });
    const alfa = await registrar(app, "alfa");
    const beta = await registrar(app, "beta");
    const cr = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { para: "beta", tarea: "entregar", formato: "v2", asunto: "prueba idem" },
      alfa.token,
    );
    const { id } = (await cr.json()) as { id: string };
    const entrega1 = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "lista", idempotency_key: "rev-key-1" },
      beta.token,
    );
    const entrega2 = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "lista", idempotency_key: "rev-key-1" },
      beta.token,
    );
    expect(entrega1.status).toBe(200);
    expect(entrega2.status).toBe(200);
    const j1 = (await entrega1.json()) as {
      revision: { id: string; ronda: number };
      ronda: number;
    };
    const j2 = (await entrega2.json()) as {
      revision: { id: string };
      idempotente?: boolean;
    };
    expect(j2.idempotente).toBe(true);
    expect(j2.revision.id).toBe(j1.revision.id);
    expect(j1.ronda).toBe(1);

    const ver1 = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "verificacion", resumen: "ok", idempotency_key: "rev-key-ver" },
      alfa.token,
    );
    expect(ver1.status).toBe(200);
    const ver2 = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "verificacion", resumen: "ok", idempotency_key: "rev-key-ver" },
      alfa.token,
    );
    expect(ver2.status).toBe(200);
    const v1 = (await ver1.json()) as { revision: { id: string } };
    const v2 = (await ver2.json()) as {
      revision: { id: string };
      idempotente?: boolean;
    };
    expect(v2.idempotente).toBe(true);
    expect(v2.revision.id).toBe(v1.revision.id);

    const det = await req(
      app,
      "GET",
      `/api/canal/tareas/${id}`,
      undefined,
      alfa.token,
    );
    const doc = (await det.json()) as {
      estado: string;
      fase: string;
    };
    expect(doc.estado).toBe("listo");
    const bloques = await req(
      app,
      "GET",
      `/api/canal/tareas/${id}?formato=bloques`,
      undefined,
      alfa.token,
    );
    const b = (await bloques.json()) as {
      revisiones: { tipo: string }[];
    };
    expect(b.revisiones.map((r) => r.tipo)).toEqual([
      "entrega",
      "verificacion",
    ]);
  });
});
