import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";
import {
  canonResultado,
  canonTarea,
  parseExt,
  type ExtensionesConfig,
  type Firma,
} from "../src/canal/extensiones";
import { resolverWebhook } from "../src/canal/webhook-grokbot";

const BOOT = "alta-de-prueba-ext";

type FirmaDoc = { agente?: string; verificado?: boolean };
type DocPrueba = Record<string, unknown> & {
  ext?: string;
  estado?: string;
  firma?: FirmaDoc;
  firmaResultado?: FirmaDoc;
};

function pubPem(par: ReturnType<typeof generateKeyPairSync>): string {
  return String(par.publicKey.export({ type: "spki", format: "pem" }));
}

function app(
  dir: string,
  config: ExtensionesConfig,
  llamadas: { url: string; init?: RequestInit }[],
) {
  const env = {
    GROKBOT_WEBHOOK_URL: "https://hook.example.invalid/base",
    GROKBOT_WEBHOOK_TOKEN: "tok-base",
    GROKBOT_WEBHOOK_EXTENSIONS: JSON.stringify({
      aqua: { url: "https://hook.example.invalid/aqua", token: "tok-aqua" },
      tanya: { url: "https://hook.example.invalid/tanya", token: "tok-tanya" },
      "tanya/pyme_OP": {
        url: "https://hook.example.invalid/grupo",
        token: "tok-grupo",
      },
    }),
  };
  return createCanalRoutes({
    bootstrap: BOOT,
    store: new ArchivoStore(dir),
    extensiones: config,
    webhook: {
      env,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        llamadas.push({ url: String(url), init });
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    },
  });
}

function req(
  app_: ReturnType<typeof createCanalRoutes>,
  metodo: string,
  ruta: string,
  cuerpo?: unknown,
  token?: string,
) {
  return app_.request(ruta, {
    method: metodo,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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

const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));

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

function tareaFirmada(params: {
  priv: ReturnType<typeof generateKeyPairSync>["privateKey"];
  firmaAgente: string;
  de: string;
  para: string;
  destino?: string;
  ext?: string;
  tarea: string;
  nonce?: string;
  ts?: string;
  kid?: string;
}): Record<string, unknown> {
  const extParsed = parseExt(params.ext);
  const extNorm = "valor" in extParsed ? extParsed.valor : "DF";
  const meta: Firma = {
    agente: params.firmaAgente,
    alg: "ed25519",
    kid: params.kid ?? "1",
    ts: params.ts ?? new Date().toISOString(),
    nonce: params.nonce ?? randomBytes(12).toString("base64url"),
    valor: "",
  };
  const canon = canonTarea({
    de: params.de,
    firma: meta,
    para: params.para,
    destino: params.destino ?? null,
    ext: extNorm,
    dir: null,
    sesion: null,
    adjuntos: [],
    tarea: params.tarea.trim(),
  });
  const firma = firmar(params.priv, params.firmaAgente, canon, {
    nonce: meta.nonce,
    ts: meta.ts,
    kid: meta.kid,
  });
  return {
    formato: "v2",
    asunto: "Prueba extensiones",
    para: params.para,
    tarea: params.tarea,
    ...(params.destino ? { destino: params.destino } : {}),
    ...(params.ext !== undefined ? { ext: params.ext } : {}),
    firma,
  };
}

function resultadoFirmado(params: {
  priv: ReturnType<typeof generateKeyPairSync>["privateKey"];
  firmaAgente: string;
  de: string;
  id: string;
  estado?: "listo" | "error";
  resumen: string;
  sesion?: string | null;
  confirmaAdjuntos?: boolean;
  nonce?: string;
  ts?: string;
}) {
  const estado = params.estado ?? "listo";
  const firmaBase: Firma = {
    agente: params.firmaAgente,
    alg: "ed25519",
    kid: "1",
    ts: params.ts ?? new Date().toISOString(),
    nonce: params.nonce ?? randomBytes(12).toString("base64url"),
    valor: "",
  };
  const canon = canonResultado({
    de: params.de,
    firma: firmaBase,
    id: params.id,
    estado,
    resumen: params.resumen,
    sesion: params.sesion ?? null,
    confirmaAdjuntos: params.confirmaAdjuntos === true,
  });
  const firma = firmar(params.priv, params.firmaAgente, canon, {
    nonce: firmaBase.nonce,
    ts: firmaBase.ts,
  });
  return {
    estado,
    resumen: params.resumen,
    ...(params.sesion ? { sesion: params.sesion } : {}),
    ...(params.confirmaAdjuntos !== undefined
      ? { confirma_adjuntos: params.confirmaAdjuntos }
      : {}),
    firma,
  };
}

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "canal-ext-"));
  dirs.push(dir);
  const opencodePriv = generateKeyPairSync("ed25519");
  const grokPriv = generateKeyPairSync("ed25519");
  const config: ExtensionesConfig = {
    roles: {
      opencode: {
        tanya: { "1": pubPem(opencodePriv) },
        pyme_OP: { "1": pubPem(opencodePriv) },
      },
      grokbot: {
        aqua: { "1": pubPem(grokPriv) },
        tanya: {},
        "tanya/pyme_OP": {},
      },
    },
  };
  const llamadas: { url: string; init?: RequestInit }[] = [];
  const a = app(dir, config, llamadas);
  return { a, dir, llamadas, opencodePriv, grokPriv, config };
}

describe("extensiones y firma Ed25519 del canal", () => {
  test("tarea firmada con ext de grupo se guarda y rutea al webhook de la extensión", async () => {
    const { a, llamadas, opencodePriv } = setup();
    const opencode = await registrar(a, "opencode");
    await registrar(a, "grokbot");

    const body = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      destino: "procesar-grokbot",
      ext: "tanya/pyme_OP",
      tarea: "haz algo",
    });
    const res = await req(a, "POST", "/api/canal/tareas", body, opencode.token);
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    await flush();

    const leida = await req(
      a,
      "GET",
      `/api/canal/tareas/${id}`,
      undefined,
      opencode.token,
    );
    expect(leida.status).toBe(200);
    const doc = (await leida.json()) as DocPrueba;
    expect(doc.ext).toBe("tanya/pyme_OP");
    expect(doc.firma.agente).toBe("tanya");
    expect(doc.firma.verificado).toBe(true);

    expect(llamadas.length).toBe(1);
    expect(llamadas[0].url).toBe("https://hook.example.invalid/grupo");
    const headers = llamadas[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok-grupo");
    const enviado = JSON.parse(String(llamadas[0].init?.body ?? "")) as Record<
      string,
      unknown
    >;
    expect(enviado.ext).toBe("tanya/pyme_OP");
    expect(enviado.firma).toBe("tanya");
    expect(String(llamadas[0].init?.body)).not.toContain("haz algo");
  });

  test("ext vacío o DF usa el destino principal DF y el webhook base; la firma sigue explícita", async () => {
    const { a, llamadas, opencodePriv } = setup();
    const opencode = await registrar(a, "opencode");
    await registrar(a, "grokbot");
    for (const ext of [undefined, "DF", "df", ""]) {
      llamadas.length = 0;
      const body = tareaFirmada({
        priv: opencodePriv.privateKey,
        firmaAgente: "tanya",
        de: "opencode",
        para: "grokbot",
        destino: "procesar-grokbot",
        ...(ext !== undefined ? { ext } : {}),
        tarea: `haz ${String(ext)}`,
      });
      const res = await req(
        a,
        "POST",
        "/api/canal/tareas",
        body,
        opencode.token,
      );
      expect(res.status).toBe(202);
      const { id } = (await res.json()) as { id: string };
      await flush();
      const doc = (await (
        await req(
          a,
          "GET",
          `/api/canal/tareas/${id}`,
          undefined,
          opencode.token,
        )
      ).json()) as DocPrueba;
      expect(doc.ext).toBe("DF");
      expect(doc.firma.agente).toBe("tanya");
      expect(llamadas.length).toBe(1);
      expect(llamadas[0].url).toBe("https://hook.example.invalid/base");
    }
  });

  test("firma obligatoria: rechaza ausente, DF, ext desconocida y ext compuesta con DF", async () => {
    const { a, opencodePriv } = setup();
    const opencode = await registrar(a, "opencode");
    await registrar(a, "grokbot");

    const sinFirma = await req(
      a,
      "POST",
      "/api/canal/tareas",
      { formato: "v2", asunto: "Sin firma", para: "grokbot", tarea: "sin firma" },
      opencode.token,
    );
    expect(sinFirma.status).toBe(400);

    const df = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "DF",
      de: "opencode",
      para: "grokbot",
      tarea: "x",
    });
    expect(
      (await req(a, "POST", "/api/canal/tareas", df, opencode.token)).status,
    ).toBe(400);

    const extDesconocida = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      ext: "noexiste",
      tarea: "x",
    });
    expect(
      (
        await req(
          a,
          "POST",
          "/api/canal/tareas",
          extDesconocida,
          opencode.token,
        )
      ).status,
    ).toBe(400);

    const extDf = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      ext: "DF/aqua",
      tarea: "x",
    });
    expect(
      (await req(a, "POST", "/api/canal/tareas", extDf, opencode.token)).status,
    ).toBe(400);
  });

  test("firma inválida, alterada, vencida y replay de nonce", async () => {
    const { a, opencodePriv } = setup();
    const opencode = await registrar(a, "opencode");
    await registrar(a, "grokbot");
    const otra = generateKeyPairSync("ed25519");

    const conOtraClave = tareaFirmada({
      priv: otra.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      tarea: "x",
    });
    expect(
      (await req(a, "POST", "/api/canal/tareas", conOtraClave, opencode.token))
        .status,
    ).toBe(403);

    const alterada = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      tarea: "original",
    });
    alterada.tarea = "alterada";
    expect(
      (await req(a, "POST", "/api/canal/tareas", alterada, opencode.token))
        .status,
    ).toBe(403);

    const vencida = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      tarea: "x",
      ts: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    expect(
      (await req(a, "POST", "/api/canal/tareas", vencida, opencode.token))
        .status,
    ).toBe(400);

    const nonce = randomBytes(12).toString("base64url");
    const una = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      tarea: "replay",
      nonce,
    });
    expect(
      (await req(a, "POST", "/api/canal/tareas", una, opencode.token)).status,
    ).toBe(202);
    expect(
      (await req(a, "POST", "/api/canal/tareas", una, opencode.token)).status,
    ).toBe(409);
  });

  test("cierre firmado: exige firma del agente ejecutor y conserva origen para el resultado", async () => {
    const { a, dir, llamadas, opencodePriv, grokPriv } = setup();
    const opencode = await registrar(a, "opencode");
    const grokbot = await registrar(a, "grokbot");

    // 1) Tarea hacia grokbot con extensión: el cierre firmado por el ejecutor
    const body = tareaFirmada({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      para: "grokbot",
      destino: "procesar-grokbot",
      ext: "aqua",
      tarea: "encargo",
    });
    const id = "c-ext-legacy-1";
    await new ArchivoStore(dir).crearTarea({
      id,
      de: opencode.id,
      para: grokbot.id,
      tarea: "encargo",
      destino: "procesar-grokbot",
      ext: "aqua",
      firma: body.firma as Firma,
      creada: new Date().toISOString(),
      estado: "pendiente",
      canal: "v1",
    });
    llamadas.length = 0;

    const sinFirma = await req(
      a,
      "POST",
      `/api/canal/tareas/${id}/resultado`,
      { resumen: "hecho" },
      grokbot.token,
    );
    expect(sinFirma.status).toBe(400);

    const firmaMala = resultadoFirmado({
      priv: opencodePriv.privateKey,
      firmaAgente: "aqua",
      de: "grokbot",
      id,
      resumen: "hecho",
    });
    expect(
      (
        await req(
          a,
          "POST",
          `/api/canal/tareas/${id}/resultado`,
          firmaMala,
          grokbot.token,
        )
      ).status,
    ).toBe(403);

    const cierre = resultadoFirmado({
      priv: grokPriv.privateKey,
      firmaAgente: "aqua",
      de: "grokbot",
      id,
      resumen: "hecho",
      estado: "listo",
    });
    const cierra = await req(
      a,
      "POST",
      `/api/canal/tareas/${id}/resultado`,
      cierre,
      grokbot.token,
    );
    expect(cierra.status).toBe(200);
    await flush();

    const doc = (await (
      await req(a, "GET", `/api/canal/tareas/${id}`, undefined, opencode.token)
    ).json()) as DocPrueba;
    expect(doc.estado).toBe("listo");
    expect(doc.firma.agente).toBe("tanya");
    expect(doc.firmaResultado.agente).toBe("aqua");
    expect(doc.firmaResultado.verificado).toBe(true);
    expect(doc.ext).toBe("aqua");
    // El cierre de una tarea enviada POR opencode no dispara webhook de grokbot.
    expect(llamadas.length).toBe(0);

    // 2) Tarea enviada POR grokbot, firmada por su extensión aqua: al cerrarla,
    // el aviso de terminado va al webhook de la firma (aqua), no al base.
    const body2 = tareaFirmada({
      priv: grokPriv.privateKey,
      firmaAgente: "aqua",
      de: "grokbot",
      para: "opencode",
      destino: "procesar-opencode",
      tarea: "trabajo desde grokbot",
    });
    const id2 = "c-ext-legacy-2";
    await new ArchivoStore(dir).crearTarea({
      id: id2,
      de: grokbot.id,
      para: opencode.id,
      tarea: "trabajo desde grokbot",
      destino: "procesar-opencode",
      ext: "DF",
      firma: body2.firma as Firma,
      creada: new Date().toISOString(),
      estado: "pendiente",
      canal: "v1",
    });
    llamadas.length = 0;

    const cierre2 = resultadoFirmado({
      priv: opencodePriv.privateKey,
      firmaAgente: "tanya",
      de: "opencode",
      id: id2,
      resumen: "terminado por opencode",
    });
    const cierra2 = await req(
      a,
      "POST",
      `/api/canal/tareas/${id2}/resultado`,
      cierre2,
      opencode.token,
    );
    expect(cierra2.status).toBe(200);
    await flush();

    expect(llamadas.length).toBe(1);
    expect(llamadas[0].url).toBe("https://hook.example.invalid/aqua");
    const evt = JSON.parse(String(llamadas[0].init?.body ?? "")) as Record<
      string,
      unknown
    >;
    expect(evt.evento).toBe("tarea_terminada");
    expect(evt.ext).toBe("DF");
    expect(evt.firma).toBe("aqua");
  });

  test("resolverWebhook: DF usa base, extensión configurada usa su URL y desconocida no cae a base", () => {
    const env = {
      GROKBOT_WEBHOOK_URL: "http://base",
      GROKBOT_WEBHOOK_TOKEN: "tb",
      GROKBOT_WEBHOOK_EXTENSIONS: JSON.stringify({
        aqua: { url: "http://aqua", token: "ta" },
        "tanya/pyme_OP": { url: "http://grupo", token: "tg" },
      }),
    };
    expect(resolverWebhook({ evento: "tarea_nueva", ext: "DF" }, env)).toEqual({
      url: "http://base",
      token: "tb",
    });
    expect(
      resolverWebhook({ evento: "tarea_nueva", ext: "aqua" }, env),
    ).toEqual({
      url: "http://aqua",
      token: "ta",
    });
    expect(
      resolverWebhook({ evento: "tarea_nueva", ext: "tanya/pyme_OP" }, env),
    ).toEqual({ url: "http://grupo", token: "tg" });
    expect(
      resolverWebhook({ evento: "tarea_nueva", ext: "nadie" }, env),
    ).toBeNull();
    expect(
      resolverWebhook({ evento: "tarea_terminada", firma: "nadie" }, env),
    ).toBeNull();
  });
});
