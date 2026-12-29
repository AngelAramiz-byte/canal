import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";

const BOOT = "alta-gestion-prueba";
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
async function personal(app: ReturnType<typeof createCanalRoutes>, nombres: string[]) {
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
async function crear(
  app: ReturnType<typeof createCanalRoutes>,
  token: string,
  body: Record<string, unknown>,
) {
  const r = await req(app, "POST", "/api/canal/tareas", body, token);
  expect(r.status).toBe(202);
  return ((await r.json()) as { id: string }).id;
}
const flush = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe("gestión de hilos", () => {
  test("tomar pasa a en_proceso y permite entregar desde ahí", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-gestion-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta } = await personal(app, ["alfa", "beta"]);
    const id = await crear(app, alfa.token, {
      formato: "v2",
      para: "beta",
      asunto: "Tomar tarea",
      tarea: "haz algo",
    });
    expect(
      (await req(app, "POST", `/api/canal/tareas/${id}/tomar`, {}, alfa.token))
        .status,
    ).toBe(403);
    const t = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/tomar`,
      {},
      beta.token,
    );
    expect(t.status).toBe(200);
    expect(((await t.json()) as { fase: string }).fase).toBe("en_proceso");
    const mias = (await (
      await req(app, "GET", "/api/canal/bandeja/mias", undefined, beta.token)
    ).json()) as { tareas: { id: string; estado: string }[] };
    expect(mias.tareas.find((x) => x.id === id)?.estado).toBe("en_proceso");
    const lista = (await (
      await req(app, "GET", "/api/canal/tareas?fase=en_proceso", undefined, beta.token)
    ).json()) as { tareas: { id: string }[] };
    expect(lista.tareas.map((x) => x.id)).toContain(id);
    const ent = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "entrega desde en_proceso" },
      beta.token,
    );
    expect(ent.status).toBe(200);
    expect(((await ent.json()) as { tipo: string }).tipo).toBe("entrega");
  });

  test("cancelar, reabrir activa y reabrir desde papelera", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-gestion-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta } = await personal(app, ["alfa", "beta"]);
    const id = await crear(app, alfa.token, {
      formato: "v2",
      para: "beta",
      asunto: "Cancelable",
      tarea: "haz algo",
    });
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/cancelar`,
          { motivo: "no va" },
          beta.token,
        )
      ).status,
    ).toBe(403);
    const c = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/cancelar`,
      { motivo: "no va" },
      alfa.token,
    );
    expect(c.status).toBe(200);
    const reab = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/reabrir`,
      { motivo: "sí va" },
      alfa.token,
    );
    expect(reab.status).toBe(200);
    expect(((await reab.json()) as { fase: string }).fase).toBe("pendiente");
    // entrega + verificación -> papelera; reabrir restaura
    await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "listo" },
      beta.token,
    );
    const ver = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "verificacion", resumen: "ok" },
      alfa.token,
    );
    expect(ver.status).toBe(200);
    expect(
      (
        await req(app, "GET", `/api/canal/tareas/${id}`, undefined, alfa.token)
      ).status,
    ).toBe(200);
    const reab2 = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/reabrir`,
      { motivo: "nuevo alcance" },
      alfa.token,
    );
    expect(reab2.status).toBe(200);
    const bloques = (await (
      await req(
        app,
        "GET",
        `/api/canal/tareas/${id}?formato=bloques`,
        undefined,
        alfa.token,
      )
    ).json()) as {
      estado: { fase: string };
      revisiones: { tipo: string }[];
    };
    expect(bloques.estado.fase).toBe("pendiente");
    expect(bloques.revisiones.map((r) => r.tipo)).toContain("reabierto");
    expect(bloques.revisiones.map((r) => r.tipo)).toContain("cancelacion");
  });

  test("reasignar y editar cc", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-gestion-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta, gamma, delta } = await personal(app, [
      "alfa",
      "beta",
      "gamma",
      "delta",
    ]);
    const id = await crear(app, alfa.token, {
      formato: "v2",
      para: "beta",
      asunto: "Reasignable",
      tarea: "haz algo",
      cc: [gamma.id],
    });
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/reasignar`,
          { para: "delta" },
          beta.token,
        )
      ).status,
    ).toBe(403);
    const re = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/reasignar`,
      { para: "delta", motivo: "carga" },
      alfa.token,
    );
    expect(re.status).toBe(200);
    const miasDelta = (await (
      await req(app, "GET", "/api/canal/bandeja/mias", undefined, delta.token)
    ).json()) as { tareas: { id: string }[] };
    expect(miasDelta.tareas.map((x) => x.id)).toContain(id);
    const cc = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/cc`,
      { agregar: [{ para: "beta" }], quitar: ["gamma"] },
      alfa.token,
    );
    expect(cc.status).toBe(200);
    const ccBody = (await cc.json()) as { cc: { para: string }[] };
    expect(ccBody.cc.map((c) => c.para)).toEqual([beta.id]);
    expect(
      (
        await req(app, "GET", `/api/canal/tareas/${id}`, undefined, gamma.token)
      ).status,
    ).toBe(404);
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/cc`,
          { agregar: ["gamma"] },
          beta.token,
        )
      ).status,
    ).toBe(403);
  });

  test("comentario no cambia fase y cc no puede comentar", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-gestion-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta, gamma } = await personal(app, ["alfa", "beta", "gamma"]);
    const id = await crear(app, alfa.token, {
      formato: "v2",
      para: "beta",
      asunto: "Con comentarios",
      tarea: "haz algo",
      cc: [gamma.id],
    });
    const c1 = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/comentarios`,
      { resumen: "voy a la mitad" },
      beta.token,
    );
    expect(c1.status).toBe(201);
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/comentarios`,
          { resumen: "me meto" },
          gamma.token,
        )
      ).status,
    ).toBe(403);
    const c2 = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/comentarios`,
      { resumen: "enterado" },
      alfa.token,
    );
    expect(c2.status).toBe(201);
    const bloques = (await (
      await req(
        app,
        "GET",
        `/api/canal/tareas/${id}?formato=bloques`,
        undefined,
        alfa.token,
      )
    ).json()) as {
      estado: { fase: string };
      revisiones: { tipo: string; resumen: string }[];
    };
    expect(bloques.estado.fase).toBe("pendiente");
    expect(bloques.revisiones.map((r) => r.tipo)).toEqual([
      "comentario",
      "comentario",
    ]);
  });

  test("filtros de listado, cursor, búsqueda y alertas", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-gestion-"));
    dirs.push(dir);
    const app = nuevaApp(dir);
    const { alfa, beta } = await personal(app, ["alfa", "beta"]);
    const idA = await crear(app, alfa.token, {
      formato: "v2",
      para: "beta",
      asunto: "Urgente vencida",
      tarea: "revisar contrato",
      prioridad: "urgente",
      vence: "2020-01-01T00:00:00.000Z",
    });
    await flush(5);
    const idB = await crear(app, alfa.token, {
      formato: "v2",
      para: "beta",
      asunto: "Normal por vencer",
      tarea: "otra cosa",
      prioridad: "normal",
      vence: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await flush(5);
    const idC = await crear(app, alfa.token, {
      formato: "v2",
      para: "beta",
      asunto: "Baja sin vence",
      tarea: "texto único zzz",
      prioridad: "baja",
    });
    const listar = async (q: string) =>
      (await (
        await req(app, "GET", `/api/canal/tareas${q}`, undefined, alfa.token)
      ).json()) as { tareas: { id: string; vencida: boolean }[]; next_cursor: string | null };
    expect((await listar("?prioridad=urgente")).tareas.map((t) => t.id)).toEqual([
      idA,
    ]);
    const venc = await listar("?vencidas=1");
    expect(venc.tareas.map((t) => t.id)).toEqual([idA]);
    expect(venc.tareas[0].vencida).toBe(true);
    expect((await listar("?q=zzz")).tareas.map((t) => t.id)).toEqual([idC]);
    expect((await listar("?hasta=2020-01-01T00:00:00.000Z")).tareas).toEqual([]);
    const p1 = await listar("?limit=2");
    expect(p1.tareas.length).toBe(2);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = await listar(
      `?limit=2&cursor=${encodeURIComponent(p1.next_cursor!)}`,
    );
    expect(p2.tareas.map((t) => t.id)).toEqual([idA]);
    const al = (await (
      await req(app, "GET", "/api/canal/alertas?horas=2", undefined, beta.token)
    ).json()) as {
      vencidas: { id: string }[];
      por_vencer: { id: string }[];
      prioritarias: { id: string }[];
    };
    expect(al.vencidas.map((t) => t.id)).toEqual([idA]);
    expect(al.por_vencer.map((t) => t.id)).toEqual([idB]);
    expect(al.prioritarias.map((t) => t.id)).toEqual([idA]);
  });
});
