import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";

const BOOT = "alta-v2-cierre";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

function nuevaApp(dir: string) {
  return createCanalRoutes({
    bootstrap: BOOT,
    store: new ArchivoStore(dir),
    webhook: { env: {} },
  });
}
function req(
  app: ReturnType<typeof createCanalRoutes>,
  metodo: string,
  ruta: string,
  cuerpo?: unknown,
  token?: string,
) {
  return app.request(ruta, {
    method: metodo,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
}
type Rol = { id: string; nombre: string; token: string };
async function staff(app: ReturnType<typeof createCanalRoutes>, nombres: string[]) {
  const out: Record<string, Rol> = {};
  for (const n of nombres) {
    const r = await req(app, "POST", "/api/canal/agentes/registrar", {
      nombre: n,
      bootstrap: BOOT,
    });
    expect(r.status).toBe(201);
    out[n] = (await r.json()) as Rol;
  }
  return out;
}

describe("canal v2: ext/canal y cierre por revisiones", () => {
  test("guarda ext, turno_ext y canal=v2; bloquea /resultado en v2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-v2-cierre-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta } = await staff(app, ["alfa", "beta"]);
    const cr = await req(
      app,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        ext: "tanya",
        asunto: "Prueba ext v2",
        tarea: "haz algo",
      },
      alfa.token,
    );
    expect(cr.status).toBe(202);
    const { id } = (await cr.json()) as { id: string };
    const detalle = (await (
      await req(app, "GET", `/api/canal/tareas/${id}`, undefined, alfa.token)
    ).json()) as Record<string, unknown>;
    expect(detalle.canal).toBe("v2");
    expect(detalle.ext).toBe("tanya");
    expect(detalle.turno_ext).toBe("tanya");
    const bloques = (await (
      await req(
        app,
        "GET",
        `/api/canal/tareas/${id}?formato=bloques`,
        undefined,
        alfa.token,
      )
    ).json()) as Record<string, any>;
    expect(bloques.sobre.canal).toBe("v2");
    expect(bloques.sobre.ext).toBe("tanya");
    expect(bloques.estado.turno_ext).toBe("tanya");

    const legacyClose = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/resultado`,
      { estado: "listo", resumen: "atajo" },
      beta.token,
    );
    expect(legacyClose.status).toBe(409);

    const entrega = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "entrega ok" },
      beta.token,
    );
    expect(entrega.status).toBe(200);
    const estadoEntrega = (await entrega.json()) as {
      tipo: string;
      fase: string;
      turno: string;
    };
    expect(estadoEntrega.tipo).toBe("entrega");
    expect(estadoEntrega.fase).toBe("revision");
    expect(estadoEntrega.turno).toBe(alfa.id);

    const verif = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "verificacion", resumen: "visto bueno" },
      alfa.token,
    );
    expect(verif.status).toBe(200);
    expect(((await verif.json()) as { fase: string }).fase).toBe("terminada");
    const final = (await (
      await req(app, "GET", `/api/canal/tareas/${id}`, undefined, alfa.token)
    ).json()) as Record<string, unknown>;
    expect(final.canal).toBe("v2");
    const bloquesFinal = (await (
      await req(
        app,
        "GET",
        `/api/canal/tareas/${id}?formato=bloques`,
        undefined,
        alfa.token,
      )
    ).json()) as Record<string, any>;
    expect(bloquesFinal.estado.fase).toBe("terminada");
    expect(bloquesFinal.revisiones.map((r: any) => r.tipo)).toEqual([
      "entrega",
      "verificacion",
    ]);
  });

  test("POST legacy se rechaza 400 con guia v2; ext/turno_ext DF por omision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-v2-cierre-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa } = await staff(app, ["alfa", "omega"]);
    const legacy = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { para: "omega", destino: "procesar-omega", tarea: "legacy" },
      alfa.token,
    );
    expect(legacy.status).toBe(400);
    const err = ((await legacy.json()) as { error: string }).error;
    expect(err).toContain('formato:"v2"');
    expect(err).toContain("asunto");
    const sinAsunto = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { formato: "v2", para: "omega", tarea: "sin asunto" },
      alfa.token,
    );
    expect(sinAsunto.status).toBe(400);
    expect(((await sinAsunto.json()) as { error: string }).error).toContain("asunto");

    const ok = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { formato: "v2", asunto: "Default DF", para: "omega", tarea: "haz algo" },
      alfa.token,
    );
    expect(ok.status).toBe(202);
    const { id } = (await ok.json()) as { id: string };
    const detalle = (await (
      await req(app, "GET", `/api/canal/tareas/${id}`, undefined, alfa.token)
    ).json()) as Record<string, unknown>;
    expect(detalle.canal).toBe("v2");
    expect(detalle.ext).toBe("DF");
    expect(detalle.turno_ext).toBe("DF");
  });

  test("ciclo fix: entrega -> fix-pedido -> fix-entrega -> verificacion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-v2-cierre-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta } = await staff(app, ["alfa", "beta"]);
    const cr = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { formato: "v2", asunto: "Ciclo fix", para: "beta", tarea: "haz algo" },
      alfa.token,
    );
    const { id } = (await cr.json()) as { id: string };
    const entrega = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "entrega 1" },
      beta.token,
    );
    expect(entrega.status).toBe(200);
    const fix = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "fix-pedido", resumen: "falta algo" },
      alfa.token,
    );
    expect(fix.status).toBe(200);
    expect(((await fix.json()) as { fase: string }).fase).toBe("fix");
    const reentrega = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "corregido" },
      beta.token,
    );
    expect(reentrega.status).toBe(200);
    expect(((await reentrega.json()) as { tipo: string; fase: string }).tipo).toBe("fix-entrega");
    const verif = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "verificacion", resumen: "ok" },
      alfa.token,
    );
    expect(verif.status).toBe(200);
    const bloques = (await (
      await req(
        app,
        "GET",
        `/api/canal/tareas/${id}?formato=bloques`,
        undefined,
        alfa.token,
      )
    ).json()) as { estado: { fase: string }; revisiones: { tipo: string }[] };
    expect(bloques.estado.fase).toBe("terminada");
    expect(bloques.revisiones.map((r) => r.tipo)).toEqual([
      "entrega",
      "fix-pedido",
      "fix-entrega",
      "verificacion",
    ]);
  });

  test("legacy abierta sigue cerrando por /resultado", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-v2-cierre-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta } = await staff(app, ["alfa", "beta"]);
    const id = "c-legacy-abierta-1";
    await new ArchivoStore(dir).crearTarea({
      id,
      de: alfa.id,
      para: beta.id,
      tarea: "legacy abierta",
      creada: new Date().toISOString(),
      estado: "pendiente",
      canal: "v1",
    });
    const detalle = (await (
      await req(app, "GET", `/api/canal/tareas/${id}`, undefined, alfa.token)
    ).json()) as Record<string, unknown>;
    expect(detalle.canal).toBe("v1");
    const cierre = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/resultado`,
      { estado: "listo", resumen: "ok" },
      beta.token,
    );
    expect(cierre.status).toBe(200);
  });
});
