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

  test("legacy sigue cerrando por /resultado y canal=v1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-v2-cierre-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta } = await staff(app, ["alfa", "beta"]);
    const cr = await req(
      app,
      "POST",
      "/api/canal/tareas",
      { para: "beta", tarea: "legacy" },
      alfa.token,
    );
    const { id } = (await cr.json()) as { id: string };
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
