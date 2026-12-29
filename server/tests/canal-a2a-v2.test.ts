import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";
import {
  canonRevision,
  canonTarea,
  parseExt,
  type ExtensionesConfig,
  type Firma,
} from "../src/canal/extensiones";

const BOOT = "alta-a2a-v2-prueba";
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

type Llamada = { url: string; init?: RequestInit };

function nuevaApp(
  dir: string,
  opts: {
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
    extensiones?: ExtensionesConfig;
  } = {},
) {
  return createCanalRoutes({
    bootstrap: BOOT,
    store: new ArchivoStore(dir),
    ...(opts.extensiones ? { extensiones: opts.extensiones } : {}),
    webhook: {
      env: opts.env ?? {},
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    },
  });
}

function req(
  app_: ReturnType<typeof createCanalRoutes>,
  metodo: string,
  ruta: string,
  cuerpo?: unknown,
  token?: string,
  headers: Record<string, string> = {},
) {
  return app_.request(ruta, {
    method: metodo,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
}

async function registrar(
  app_: ReturnType<typeof createCanalRoutes>,
  nombre: string,
) {
  const res = await req(app_, "POST", "/api/canal/agentes/registrar", {
    nombre,
    bootstrap: BOOT,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; nombre: string; token: string };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "canal-a2a-v2-"));
  dirs.push(dir);
  const app = nuevaApp(dir);
  return { dir, app };
}

async function staff(
  app: ReturnType<typeof createCanalRoutes>,
  nombres: string[],
) {
  const out: Record<string, { id: string; nombre: string; token: string }> = {};
  for (const n of nombres) out[n] = await registrar(app, n);
  return out;
}

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function pubPem(par: ReturnType<typeof generateKeyPairSync>): string {
  return String(par.publicKey.export({ type: "spki", format: "pem" }));
}

function firmar(
  priv: ReturnType<typeof generateKeyPairSync>["privateKey"],
  agente: string,
  canon: string,
  opts: { nonce?: string; ts?: string; kid?: string } = {},
): Firma {
  const base: Firma = {
    agente,
    alg: "ed25519",
    kid: opts.kid ?? "1",
    ts: opts.ts ?? new Date().toISOString(),
    nonce: opts.nonce ?? randomBytes(12).toString("base64url"),
    valor: "",
  };
  const valor = sign(null, Buffer.from(canon, "utf8"), priv).toString("base64");
  return { ...base, valor };
}

describe("canal A2A v2", () => {
  test("crear v2 con asunto/cc/prioridad/vence, bloques, legacy aditivo y validaciones", async () => {
    const { app } = setup();
    const { alfa, beta, copia } = await staff(app, ["alfa", "beta", "copia"]);
    const secreto =
      "-----BEGIN AGE ENCRYPTED FILE-----\nabc123\n-----END AGE ENCRYPTED FILE-----";
    const adjunto = {
      nombre: "plano.pdf",
      url: "https://storage.example/plano.pdf",
      sha256: "abc123",
      mime: "application/pdf",
    };

    const crea = await req(
      app,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        tarea: "hacer X",
        asunto: "Revisar fixture",
        prioridad: "alta",
        vence: "2027-01-15T00:00:00.000Z",
        cc: [{ para: "copia", ext: "tanya" }],
        secreto,
        relacionado_con: "c-prev-1",
        destino: "dest-x",
        adjuntos: [adjunto],
      },
      alfa.token,
    );
    expect(crea.status).toBe(202);
    const creada = (await crea.json()) as { id: string; estado: string };
    expect(creada.estado).toBe("pendiente");

    const bloquesRes = await req(
      app,
      "GET",
      `/api/canal/tareas/${creada.id}?formato=bloques`,
      undefined,
      copia.token,
    );
    expect(bloquesRes.status).toBe(200);
    const bloques = (await bloquesRes.json()) as Record<string, any>;
    expect(bloques.sobre).toMatchObject({
      id: creada.id,
      de: alfa.id,
      para: beta.id,
      destino: "dest-x",
      asunto: "Revisar fixture",
      prioridad: "alta",
      vence: "2027-01-15T00:00:00.000Z",
      relacionado_con: "c-prev-1",
      cc: [{ para: copia.id, ext: "tanya" }],
    });
    expect(bloques.encargo).toEqual({
      tarea: "hacer X",
      secreto,
      dir: null,
      sesion: null,
      adjuntos: [adjunto],
    });
    expect(bloques.estado).toMatchObject({
      fase: "pendiente",
      turno: beta.id,
      ronda: 0,
      archivada: false,
      verificado_por: null,
    });
    expect(bloques.revisiones).toEqual([]);

    // Forma legacy + campos nuevos aditivos.
    const legado = await req(
      app,
      "GET",
      `/api/canal/tareas/${creada.id}`,
      undefined,
      alfa.token,
    );
    expect(legado.status).toBe(200);
    const doc = (await legado.json()) as Record<string, any>;
    expect(doc).toMatchObject({
      id: creada.id,
      tarea: "hacer X",
      asunto: "Revisar fixture",
      prioridad: "alta",
      vence: "2027-01-15T00:00:00.000Z",
    });

    // Listado compacto incluye a cc como parte, pero sin encargo/secreto/revisiones.
    const listaCc = await req(
      app,
      "GET",
      "/api/canal/tareas",
      undefined,
      copia.token,
    );
    expect(listaCc.status).toBe(200);
    const lc = (await listaCc.json()) as { tareas: Record<string, any>[] };
    expect(lc.tareas.map((t) => t.id)).toContain(creada.id);
    const item = lc.tareas.find((t) => t.id === creada.id)!;
    expect(item.asunto).toBe("Revisar fixture");
    expect(item.fase).toBe("pendiente");
    expect(item.tarea).toBeUndefined();
    expect(item.secreto).toBeUndefined();
    expect(item.revisiones).toBeUndefined();

    // cc no aparece como trabajo en mias; beta sí y sin secreto.
    const miasCc = (await (
      await req(app, "GET", "/api/canal/bandeja/mias", undefined, copia.token)
    ).json()) as { tareas: Record<string, any>[] };
    expect(miasCc.tareas.length).toBe(0);
    const miasBeta = (await (
      await req(app, "GET", "/api/canal/bandeja/mias", undefined, beta.token)
    ).json()) as { tareas: Record<string, any>[] };
    expect(miasBeta.tareas.map((t) => t.id)).toContain(creada.id);
    expect(miasBeta.tareas[0].secreto).toBeUndefined();
    expect(miasBeta.tareas[0].revisiones).toBeUndefined();

    // Validaciones de datos v2.
    for (const malo of [
      { formato: "v2", para: "beta", tarea: "x" },
      { formato: "v2", para: "beta", tarea: "x", asunto: "no" },
      {
        formato: "v2",
        para: "beta",
        tarea: "x",
        asunto: "valido",
        prioridad: "ya",
      },
      {
        formato: "v2",
        para: "beta",
        tarea: "x",
        asunto: "valido",
        vence: "mañana",
      },
      {
        formato: "v2",
        para: "beta",
        tarea: "x",
        asunto: "valido",
        cc: ["nadie"],
      },
      {
        formato: "v2",
        para: "beta",
        tarea: "x",
        asunto: "valido",
        adjuntos: [{ nombre: "x" }],
      },
    ]) {
      const r = await req(app, "POST", "/api/canal/tareas", malo, alfa.token);
      expect(r.status).toBe(400);
    }
  });

  test("ciclo entrega -> fix-pedido -> fix-entrega -> verificacion solo por de, archivo y mias", async () => {
    const { app } = setup();
    const { alfa, beta, copia } = await staff(app, ["alfa", "beta", "copia"]);
    const secreto =
      "-----BEGIN AGE ENCRYPTED FILE-----\nsecreto\n-----END AGE ENCRYPTED FILE-----";
    const crea = await req(
      app,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        tarea: "ciclo completo",
        asunto: "Ciclo de revision",
        prioridad: "urgente",
        cc: [copia.id],
        secreto,
      },
      alfa.token,
    );
    expect(crea.status).toBe(202);
    const { id } = (await crea.json()) as { id: string };

    const mias = async (token: string, historial = false) =>
      (
        (await (
          await req(
            app,
            "GET",
            `/api/canal/bandeja/mias${historial ? "?historial=1" : ""}`,
            undefined,
            token,
          )
        ).json()) as { tareas: Record<string, any>[] }
      ).tareas;
    expect((await mias(alfa.token)).length).toBe(0);
    expect((await mias(beta.token)).map((t) => t.id)).toContain(id);
    expect((await mias(copia.token)).length).toBe(0);

    // B entrega -> revision, turno de A.
    const entrega = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      {
        resumen: "primera entrega",
        adjuntos: [
          {
            nombre: "a.txt",
            url: "https://x/a.txt",
            sha256: "1",
            mime: "text/plain",
          },
        ],
      },
      beta.token,
    );
    expect(entrega.status).toBe(200);
    expect(await entrega.json()).toMatchObject({
      tipo: "entrega",
      ronda: 1,
      fase: "revision",
      turno: alfa.id,
    });
    expect((await mias(beta.token)).length).toBe(0);
    expect((await mias(alfa.token)).map((t) => t.id)).toContain(id);
    expect((await mias(copia.token)).length).toBe(0);

    // A pide fix -> fix, turno de B.
    const fixPed = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "fix-pedido", resumen: "corrige el margen" },
      alfa.token,
    );
    expect(fixPed.status).toBe(200);
    expect(await fixPed.json()).toMatchObject({
      tipo: "fix-pedido",
      ronda: 1,
      fase: "fix",
      turno: beta.id,
    });
    expect((await mias(beta.token)).map((t) => t.id)).toContain(id);
    expect((await mias(alfa.token)).length).toBe(0);

    // B corrige y entrega -> fix-entrega, ronda 2, revision.
    const fixEnt = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "corregido" },
      beta.token,
    );
    expect(fixEnt.status).toBe(200);
    expect(await fixEnt.json()).toMatchObject({
      tipo: "fix-entrega",
      ronda: 2,
      fase: "revision",
      turno: alfa.id,
    });

    // cc no escribe.
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/revisiones`,
          { resumen: "intruso" },
          copia.token,
        )
      ).status,
    ).toBe(403);
    // para no verifica.
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/revisiones`,
          { tipo: "verificacion", resumen: "yo verifico" },
          beta.token,
        )
      ).status,
    ).toBe(403);

    // A verifica y termina.
    const verif = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "verificacion", resumen: "verificado ok" },
      alfa.token,
    );
    expect(verif.status).toBe(200);
    expect(await verif.json()).toMatchObject({
      tipo: "verificacion",
      ronda: 2,
      fase: "terminada",
      turno: null,
    });

    // GET por id sigue funcionando tras archivarse y conserva bloques/revisiones.
    const bloquesRes = await req(
      app,
      "GET",
      `/api/canal/tareas/${id}?formato=bloques`,
      undefined,
      beta.token,
    );
    expect(bloquesRes.status).toBe(200);
    const bloques = (await bloquesRes.json()) as Record<string, any>;
    expect(bloques.estado).toMatchObject({
      fase: "terminada",
      turno: null,
      ronda: 2,
      verificado_por: alfa.id,
      archivada: true,
    });
    expect(typeof bloques.estado.verificada_en).toBe("string");
    expect(typeof bloques.estado.terminada).toBe("string");
    expect(typeof bloques.estado.archivada_en).toBe("string");
    expect(bloques.revisiones.map((r: any) => r.tipo)).toEqual([
      "entrega",
      "fix-pedido",
      "fix-entrega",
      "verificacion",
    ]);
    expect(bloques.revisiones[0].por).toBe(beta.id);
    expect(bloques.revisiones[1].por).toBe(alfa.id);
    expect(bloques.encargo.secreto).toBe(secreto);
    expect(
      (await req(app, "GET", `/api/canal/tareas/${id}`, undefined, alfa.token))
        .status,
    ).toBe(200);

    // Cerrada: nuevas revisiones 409.
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/revisiones`,
          { tipo: "verificacion", resumen: "otra" },
          alfa.token,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/revisiones`,
          { resumen: "otra" },
          beta.token,
        )
      ).status,
    ).toBe(409);

    // mias solo activas; historial trae cerradas (sin secreto/revisiones).
    expect((await mias(alfa.token)).length).toBe(0);
    expect((await mias(beta.token)).length).toBe(0);
    expect((await mias(copia.token, true)).length).toBe(0);
    const histA = await mias(alfa.token, true);
    const histB = await mias(beta.token, true);
    expect(histA.map((t) => t.id)).toContain(id);
    expect(histB.map((t) => t.id)).toContain(id);
    for (const t of [...histA, ...histB]) {
      expect(t.secreto).toBeUndefined();
      expect(t.revisiones).toBeUndefined();
    }
    const listTerminadas = await req(
      app,
      "GET",
      "/api/canal/tareas?fase=terminada",
      undefined,
      alfa.token,
    );
    const lt = (await listTerminadas.json()) as { tareas: { id: string }[] };
    expect(lt.tareas.map((t) => t.id)).toContain(id);
  });

  test("permisos e invalid transitions: de no entrega, para no verifica, 409/400/403", async () => {
    const { app } = setup();
    const { alfa, beta, copia, ajeno } = await staff(app, [
      "alfa",
      "beta",
      "copia",
      "ajeno",
    ]);
    const crea = await req(
      app,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        tarea: "permisos",
        asunto: "Prueba de permisos",
        cc: [copia.id],
      },
      alfa.token,
    );
    const { id } = (await crea.json()) as { id: string };
    const post = (body: unknown, token: string) =>
      req(app, "POST", `/api/canal/tareas/${id}/revisiones`, body, token);

    // de no entrega (403).
    expect(
      (await post({ tipo: "entrega", resumen: "entrego yo" }, alfa.token))
        .status,
    ).toBe(403);
    // para no verifica (403).
    expect(
      (await post({ tipo: "verificacion", resumen: "verifico yo" }, beta.token))
        .status,
    ).toBe(403);
    // cc y terceros no escriben (403); GET tercero 404.
    expect((await post({ resumen: "cc" }, copia.token)).status).toBe(403);
    expect((await post({ resumen: "ajeno" }, ajeno.token)).status).toBe(403);
    expect(
      (await req(app, "GET", `/api/canal/tareas/${id}`, undefined, ajeno.token))
        .status,
    ).toBe(404);

    // A en pendiente no puede pedir fix ni verificar (transición inválida 409).
    expect(
      (await post({ tipo: "fix-pedido", resumen: "fix" }, alfa.token)).status,
    ).toBe(409);
    expect(
      (await post({ tipo: "verificacion", resumen: "ver" }, alfa.token)).status,
    ).toBe(409);
    // Datos faltantes/malos (400).
    expect((await post({ tipo: "verificacion" }, alfa.token)).status).toBe(400);
    expect((await post({ resumen: "x" }, alfa.token)).status).toBe(400);

    // B entrega válido.
    expect((await post({ resumen: "entrega" }, beta.token)).status).toBe(200);
    // B no puede volver a entregar en revision (409).
    expect((await post({ resumen: "otra" }, beta.token)).status).toBe(409);
    // A en revision sin selector -> 400; tipo desconocido -> 400.
    expect((await post({ resumen: "sin tipo" }, alfa.token)).status).toBe(400);
    expect(
      (await post({ tipo: "otro", resumen: "malo" }, alfa.token)).status,
    ).toBe(400);
  });

  test("GET /tareas lista compacta con filtros para/de/fase/asunto/desde/limit y cc", async () => {
    const { app } = setup();
    const { alfa, beta, gamma, copia } = await staff(app, [
      "alfa",
      "beta",
      "gamma",
      "copia",
    ]);
    const crear = async (token: string, body: Record<string, unknown>) => {
      const r = await req(app, "POST", "/api/canal/tareas", body, token);
      expect(r.status).toBe(202);
      await flush(5);
      return ((await r.json()) as { id: string }).id;
    };
    const id1 = await crear(alfa.token, {
      formato: "v2",
      para: "beta",
      tarea: "uno",
      asunto: "Fixture A",
      prioridad: "alta",
      cc: [copia.id],
    });
    const id2 = await crear(alfa.token, {
      formato: "v2",
      para: "gamma",
      tarea: "dos",
      asunto: "Fixture B",
    });
    const id3 = await crear(beta.token, {
      formato: "v2",
      para: "alfa",
      tarea: "tres",
      asunto: "Otra cosa",
    });

    const listar = async (token: string, query = "") => {
      const r = await req(
        app,
        "GET",
        `/api/canal/tareas${query}`,
        undefined,
        token,
      );
      return {
        status: r.status,
        body: (await r.json()) as { tareas: Record<string, any>[] },
      };
    };

    const todas = await listar(alfa.token);
    expect(todas.status).toBe(200);
    expect(todas.body.tareas.map((t) => t.id).sort()).toEqual(
      [id1, id2, id3].sort(),
    );
    expect(todas.body.tareas[0].tarea).toBeUndefined();

    expect(
      (await listar(alfa.token, "?para=beta")).body.tareas.map((t) => t.id),
    ).toEqual([id1]);
    expect(
      (await listar(alfa.token, "?de=alfa")).body.tareas
        .map((t) => t.id)
        .sort(),
    ).toEqual([id1, id2].sort());
    expect(
      (await listar(alfa.token, "?asunto=fixture")).body.tareas
        .map((t) => t.id)
        .sort(),
    ).toEqual([id1, id2].sort());
    expect(
      (await listar(alfa.token, "?fase=pendiente")).body.tareas.length,
    ).toBe(3);
    expect((await listar(alfa.token, "?limit=1")).body.tareas.length).toBe(1);
    expect(
      (await listar(alfa.token, "?desde=2999-01-01T00:00:00.000Z")).body.tareas
        .length,
    ).toBe(0);
    expect((await listar(copia.token)).body.tareas.map((t) => t.id)).toEqual([
      id1,
    ]);
    expect((await listar(alfa.token, "?fase=nope")).status).toBe(400);
    expect((await listar(alfa.token, "?desde=ayer")).status).toBe(400);
    expect((await listar(alfa.token, "?limit=abc")).status).toBe(400);
  });

  test("webhooks CANAL_WEBHOOKS: eventos por transición, copia, sin contenido, id_evento único y reintento", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-a2a-v2-hook-"));
    dirs.push(dir);
    const llamadas: Llamada[] = [];
    const env = {
      CANAL_WEBHOOKS: JSON.stringify({
        alfa: { url: "https://hook.example.invalid/alfa", token: "tok-alfa" },
        beta: { url: "https://hook.example.invalid/beta", token: "tok-beta" },
        copia: {
          url: "https://hook.example.invalid/copia",
          token: "tok-copia",
        },
      }),
    };
    const app = nuevaApp(dir, {
      env,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        llamadas.push({ url: String(url), init });
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    const { alfa, beta, copia } = await staff(app, ["alfa", "beta", "copia"]);
    const todosIdsEvento: string[] = [];
    const bodies = () =>
      llamadas.map(
        (l) =>
          JSON.parse(String(l.init?.body ?? "{}")) as Record<string, unknown>,
      );

    const crea = await req(
      app,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        tarea: "CONTENIDO_TAREA_SECRETA",
        asunto: "Evento asunto",
        prioridad: "alta",
        destino: "dest-x",
        cc: ["copia"],
        secreto: "BLOQUE_AGE_SECRETO",
      },
      alfa.token,
    );
    const { id } = (await crea.json()) as { id: string };
    await flush(60);
    expect(llamadas.length).toBe(2);
    const nueva = llamadas.find((l) => l.url.endsWith("/beta"))!;
    expect((nueva.init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer tok-beta",
    );
    const bodyNueva = JSON.parse(String(nueva.init?.body)) as Record<
      string,
      any
    >;
    expect(bodyNueva).toMatchObject({
      id,
      evento: "tarea_nueva",
      de: "alfa",
      para: "beta",
      estado: "pendiente",
      fase: "pendiente",
      destino: "dest-x",
      asunto: "Evento asunto",
      prioridad: "alta",
      ronda: 0,
    });
    expect(typeof bodyNueva.id_evento).toBe("string");
    expect(bodyNueva.tarea).toBeUndefined();
    expect(bodyNueva.resumen).toBeUndefined();
    expect(bodyNueva.secreto).toBeUndefined();
    const copiaCall = llamadas.find((l) => l.url.endsWith("/copia"))!;
    const bodyCopia = JSON.parse(String(copiaCall.init?.body)) as Record<
      string,
      any
    >;
    expect(bodyCopia.evento).toBe("tarea_copia");
    expect(
      (copiaCall.init?.headers as Record<string, string>).Authorization,
    ).toBe("Bearer tok-copia");
    for (const l of llamadas) {
      const txt = String(l.init?.body ?? "");
      expect(txt).not.toContain("CONTENIDO_TAREA_SECRETA");
      expect(txt).not.toContain("BLOQUE_AGE_SECRETO");
    }
    todosIdsEvento.push(...bodies().map((b) => String(b.id_evento)));

    const ciclo = async (
      token: string,
      body: Record<string, unknown>,
      urlEsperada: string,
      eventoEsperado: string,
      contenidoSecreto: string,
    ) => {
      llamadas.length = 0;
      const r = await req(
        app,
        "POST",
        `/api/canal/tareas/${id}/revisiones`,
        body,
        token,
      );
      expect(r.status).toBe(200);
      await flush(60);
      expect(llamadas.length).toBe(1);
      expect(llamadas[0].url).toBe(urlEsperada);
      const txt = String(llamadas[0].init?.body ?? "");
      expect(txt).not.toContain(contenidoSecreto);
      expect(txt).not.toContain("CONTENIDO_TAREA_SECRETA");
      const evt = JSON.parse(txt) as Record<string, any>;
      expect(evt.evento).toBe(eventoEsperado);
      expect(evt.tarea).toBeUndefined();
      expect(evt.resumen).toBeUndefined();
      expect(evt.secreto).toBeUndefined();
      todosIdsEvento.push(String(evt.id_evento));
      return evt;
    };

    const evtRevision = await ciclo(
      beta.token,
      { resumen: "RESUMEN_ENTREGA_SECRETO" },
      "https://hook.example.invalid/alfa",
      "tarea_revision",
      "RESUMEN_ENTREGA_SECRETO",
    );
    expect(evtRevision).toMatchObject({ fase: "revision", ronda: 1 });

    const evtFix = await ciclo(
      alfa.token,
      { tipo: "fix-pedido", resumen: "FIX_SECRETO" },
      "https://hook.example.invalid/beta",
      "tarea_fix",
      "FIX_SECRETO",
    );
    expect(evtFix).toMatchObject({ fase: "fix", ronda: 1 });

    const evtFixRev = await ciclo(
      beta.token,
      { resumen: "FIX_ENTREGA_SECRETO" },
      "https://hook.example.invalid/alfa",
      "tarea_fix_revision",
      "FIX_ENTREGA_SECRETO",
    );
    expect(evtFixRev).toMatchObject({ fase: "revision", ronda: 2 });

    const evtTerm = await ciclo(
      alfa.token,
      { tipo: "verificacion", resumen: "VERIF_SECRETO" },
      "https://hook.example.invalid/beta",
      "tarea_terminada",
      "VERIF_SECRETO",
    );
    expect(evtTerm).toMatchObject({ fase: "terminada", ronda: 2 });
    expect(new Set(todosIdsEvento).size).toBe(todosIdsEvento.length);

    // Reintento corto con el mismo id_evento si el receptor falla una vez.
    const dir2 = mkdtempSync(join(tmpdir(), "canal-a2a-v2-retry-"));
    dirs.push(dir2);
    const intentos: Llamada[] = [];
    let fallos = 1;
    const env2 = {
      CANAL_WEBHOOKS: JSON.stringify({
        beta: { url: "https://hook.example.invalid/beta", token: "tok-beta" },
      }),
    };
    const app2 = nuevaApp(dir2, {
      env: env2,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        intentos.push({ url: String(url), init });
        if (fallos > 0) {
          fallos -= 1;
          return new Response("fallo", { status: 500 });
        }
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    const a2 = await registrar(app2, "alfa");
    await registrar(app2, "beta");
    const crea2 = await req(
      app2,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        tarea: "reintento",
        asunto: "Reintento corto",
      },
      a2.token,
    );
    expect(crea2.status).toBe(202);
    await flush(700);
    expect(intentos.length).toBe(2);
    const b1 = JSON.parse(String(intentos[0].init?.body)) as Record<
      string,
      any
    >;
    const b2 = JSON.parse(String(intentos[1].init?.body)) as Record<
      string,
      any
    >;
    expect(b1.id_evento).toBe(b2.id_evento);
    expect(b1.evento).toBe("tarea_nueva");
    void copia;
  });

  test("Idempotency-Key: repite mismo {id,estado} sin duplicar por agente", async () => {
    const { app } = setup();
    const { alfa, beta, gamma } = await staff(app, ["alfa", "beta", "gamma"]);
    const body = {
      formato: "v2",
      para: "beta",
      tarea: "idempotente",
      asunto: "Una sola vez",
    };
    const h = { "idempotency-key": "idem-1" };
    const r1 = await req(app, "POST", "/api/canal/tareas", body, alfa.token, h);
    expect(r1.status).toBe(202);
    const b1 = (await r1.json()) as { id: string; estado: string };
    const r2 = await req(app, "POST", "/api/canal/tareas", body, alfa.token, h);
    expect(r2.status).toBe(202);
    expect(await r2.json()).toEqual(b1);

    const mias = (await (
      await req(app, "GET", "/api/canal/bandeja/mias", undefined, beta.token)
    ).json()) as { tareas: { id: string }[] };
    expect(mias.tareas.map((t) => t.id)).toEqual([b1.id]);

    // Misma clave con otro agente no colisiona.
    const r3 = await req(app, "POST", "/api/canal/tareas", body, gamma.token, {
      "idempotency-key": "idem-1",
    });
    expect(r3.status).toBe(202);
    const b3 = (await r3.json()) as { id: string };
    expect(b3.id).not.toBe(b1.id);

    // Otra clave del mismo agente crea otra tarea.
    const r4 = await req(app, "POST", "/api/canal/tareas", body, alfa.token, {
      "idempotency-key": "idem-2",
    });
    const b4 = (await r4.json()) as { id: string };
    expect(b4.id).not.toBe(b1.id);
    expect(
      (
        await req(app, "POST", "/api/canal/tareas", body, alfa.token, {
          "idempotency-key": "clave con espacios",
        })
      ).status,
    ).toBe(400);
  });

  test("revisión firmada Ed25519 cuando CANAL_EXTENSIONES está activo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-a2a-v2-firma-"));
    dirs.push(dir);
    const alfaPriv = generateKeyPairSync("ed25519");
    const betaPriv = generateKeyPairSync("ed25519");
    const config: ExtensionesConfig = {
      roles: {
        alfa: { tanya: { "1": pubPem(alfaPriv) } },
        beta: { aqua: { "1": pubPem(betaPriv) } },
      },
    };
    const app = nuevaApp(dir, { extensiones: config });
    const alfa = await registrar(app, "alfa");
    const beta = await registrar(app, "beta");

    const firmaCreacionMeta: Firma = {
      agente: "tanya",
      alg: "ed25519",
      kid: "1",
      ts: new Date().toISOString(),
      nonce: randomBytes(12).toString("base64url"),
      valor: "",
    };
    const extNorm = parseExt("aqua");
    const canon = canonTarea({
      de: "alfa",
      firma: firmaCreacionMeta,
      para: "beta",
      destino: null,
      ext: "valor" in extNorm ? extNorm.valor : "DF",
      dir: null,
      sesion: null,
      adjuntos: [],
      tarea: "firmada",
    });
    const firmaCreacion = firmar(alfaPriv.privateKey, "tanya", canon, {
      nonce: firmaCreacionMeta.nonce,
      ts: firmaCreacionMeta.ts,
    });
    const crea = await req(
      app,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        tarea: "firmada",
        asunto: "Hilo firmado",
        ext: "aqua",
        firma: firmaCreacion,
      },
      alfa.token,
    );
    expect(crea.status).toBe(202);
    const { id } = (await crea.json()) as { id: string };

    const revisionBody = (resumen: string, firma?: Firma) => ({
      tipo: "entrega",
      resumen,
      ...(firma ? { firma } : {}),
    });
    // Sin firma -> 400.
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/revisiones`,
          revisionBody("sin firma"),
          beta.token,
        )
      ).status,
    ).toBe(400);

    const metaMala: Firma = {
      agente: "aqua",
      alg: "ed25519",
      kid: "1",
      ts: new Date().toISOString(),
      nonce: randomBytes(12).toString("base64url"),
      valor: "",
    };
    const canonMalo = canonRevision({
      de: "beta",
      firma: metaMala,
      id,
      tipo: "entrega",
      ronda: 1,
      resumen: "firma mala",
      adjuntos: [],
    });
    const firmaMala = firmar(alfaPriv.privateKey, "aqua", canonMalo, {
      nonce: metaMala.nonce,
      ts: metaMala.ts,
    });
    expect(
      (
        await req(
          app,
          "POST",
          `/api/canal/tareas/${id}/revisiones`,
          revisionBody("firma mala", firmaMala),
          beta.token,
        )
      ).status,
    ).toBe(403);

    const metaBuena: Firma = {
      agente: "aqua",
      alg: "ed25519",
      kid: "1",
      ts: new Date().toISOString(),
      nonce: randomBytes(12).toString("base64url"),
      valor: "",
    };
    const canonBueno = canonRevision({
      de: "beta",
      firma: metaBuena,
      id,
      tipo: "entrega",
      ronda: 1,
      resumen: "entrega firmada",
      adjuntos: [],
    });
    const firmaBuena = firmar(betaPriv.privateKey, "aqua", canonBueno, {
      nonce: metaBuena.nonce,
      ts: metaBuena.ts,
    });
    const entrega = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      revisionBody("entrega firmada", firmaBuena),
      beta.token,
    );
    expect(entrega.status).toBe(200);
    const entregaBody = (await entrega.json()) as {
      revision: { firma?: { agente?: string; verificado?: boolean } };
    };
    expect(entregaBody.revision.firma?.agente).toBe("aqua");
    expect(entregaBody.revision.firma?.verificado).toBe(true);

    // A firma fix-pedido con su extensión tanya.
    const metaFix: Firma = {
      agente: "tanya",
      alg: "ed25519",
      kid: "1",
      ts: new Date().toISOString(),
      nonce: randomBytes(12).toString("base64url"),
      valor: "",
    };
    const canonFix = canonRevision({
      de: "alfa",
      firma: metaFix,
      id,
      tipo: "fix-pedido",
      ronda: 1,
      resumen: "pide fix firmado",
      adjuntos: [],
    });
    const firmaFix = firmar(alfaPriv.privateKey, "tanya", canonFix, {
      nonce: metaFix.nonce,
      ts: metaFix.ts,
    });
    const fix = await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { tipo: "fix-pedido", resumen: "pide fix firmado", firma: firmaFix },
      alfa.token,
    );
    expect(fix.status).toBe(200);
    const bloques = (await (
      await req(
        app,
        "GET",
        `/api/canal/tareas/${id}?formato=bloques`,
        undefined,
        alfa.token,
      )
    ).json()) as { revisiones: { firma?: { verificado?: boolean } }[] };
    expect(bloques.revisiones.length).toBe(2);
    expect(bloques.revisiones.every((r) => r.firma?.verificado === true)).toBe(
      true,
    );
  });

  test("GET /roles expone ultima_actividad por rol", async () => {
    const { app } = setup();
    const { alfa, beta } = await staff(app, ["alfa", "beta"]);
    await registrar(app, "dormido");
    const crea = await req(
      app,
      "POST",
      "/api/canal/tareas",
      {
        formato: "v2",
        para: "beta",
        tarea: "actividad",
        asunto: "Actividad por rol",
      },
      alfa.token,
    );
    const { id } = (await crea.json()) as { id: string };
    await req(
      app,
      "POST",
      `/api/canal/tareas/${id}/revisiones`,
      { resumen: "entrega" },
      beta.token,
    );
    const rolesRes = await req(app, "GET", "/api/canal/roles");
    expect(rolesRes.status).toBe(200);
    const { roles } = (await rolesRes.json()) as {
      roles: {
        nombre: string;
        ultima_actividad: string | null;
        ultima_fase: string | null;
      }[];
    };
    const a = roles.find((r) => r.nombre === "alfa")!;
    const b = roles.find((r) => r.nombre === "beta")!;
    const d = roles.find((r) => r.nombre === "dormido")!;
    expect(typeof a.ultima_actividad).toBe("string");
    expect(typeof b.ultima_actividad).toBe("string");
    expect(a.ultima_fase).toBe("revision");
    expect(b.ultima_fase).toBe("entrega");
    expect(d.ultima_actividad).toBeNull();
    const alias = await req(app, "GET", "/api/canal/agentes");
    expect(alias.status).toBe(200);
  });
});
