import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";
import {
  GROKBOT_ID,
  esGrokbot,
  type WebhookOpciones,
} from "../src/canal/webhook-grokbot";

const BOOT = "alta-de-prueba";
const HOOK_ENV = {
  GROKBOT_WEBHOOK_URL: "https://hook.example.invalid/canal",
  GROKBOT_WEBHOOK_TOKEN: "token-de-prueba",
};

type Llamada = { url: string; init?: RequestInit };

function app(
  bandejaDir: string,
  webhook?: WebhookOpciones,
): ReturnType<typeof createCanalRoutes> {
  return createCanalRoutes({
    bootstrap: BOOT,
    store: new ArchivoStore(bandejaDir),
    webhook,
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
  return (await res.json()) as { id: string; nombre: string; token: string };
}

function webhookSimulado(
  llamadas: Llamada[],
  opciones: {
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    fetch?: typeof fetch;
  } = {},
): WebhookOpciones {
  return {
    env: opciones.env ?? HOOK_ENV,
    timeoutMs: opciones.timeoutMs,
    fetch:
      opciones.fetch ??
      ((async (url: string | URL | Request, init?: RequestInit) => {
        llamadas.push({ url: String(url), init });
        return new Response("ok", { status: 200 });
      }) as typeof fetch),
  };
}

const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("canal webhook grokbot", () => {
  test("reconoce id fijo y nombre grokbot", () => {
    expect(esGrokbot(GROKBOT_ID)).toBe(true);
    expect(esGrokbot(GROKBOT_ID.toUpperCase())).toBe(true);
    expect(esGrokbot("grokbot")).toBe(true);
    expect(esGrokbot("openbot-vm")).toBe(false);
    expect(esGrokbot(null)).toBe(false);
  });

  test("tarea_nueva: dispara solo metadatos al crear tarea para grokbot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-hook-"));
    try {
      const llamadas: Llamada[] = [];
      const a = app(dir, webhookSimulado(llamadas));
      const g = await registrar(a, "grokbot");
      const o = await registrar(a, "opencode");
      const res = await req(
        a,
        "POST",
        "/api/canal/tareas",
        {
          para: "grokbot",
          tarea: "CONTENIDO_SECRETO_TAREA",
          destino: "canal-x",
        },
        o.token,
      );
      expect(res.status).toBe(202);
      const tarea = (await res.json()) as { id: string };
      await flush();

      expect(llamadas.length).toBe(1);
      expect(llamadas[0].url).toBe(HOOK_ENV.GROKBOT_WEBHOOK_URL);
      expect(llamadas[0].init?.method).toBe("POST");
      const headers = llamadas[0].init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe(
        `Bearer ${HOOK_ENV.GROKBOT_WEBHOOK_TOKEN}`,
      );
      expect(headers["Content-Type"]).toBe("application/json");
      const texto = String(llamadas[0].init?.body ?? "");
      const cuerpo = JSON.parse(texto) as Record<string, unknown>;
      expect(cuerpo).toEqual({
        id: tarea.id,
        evento: "tarea_nueva",
        de: "opencode",
        para: "grokbot",
        estado: "pendiente",
        destino: "canal-x",
      });
      expect(texto).not.toContain("CONTENIDO_SECRETO_TAREA");
      expect(texto).not.toContain('"tarea"');
      expect(texto).not.toContain("resumen");
      void g;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tarea_terminada: dispara con listo y con error si la creó grokbot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-hook-"));
    try {
      const llamadas: Llamada[] = [];
      const a = app(dir, webhookSimulado(llamadas));
      const g = await registrar(a, "grokbot");
      const o = await registrar(a, "opencode");

      for (const estado of ["listo", "error"] as const) {
        llamadas.length = 0;
        const crea = await req(
          a,
          "POST",
          "/api/canal/tareas",
          { para: "opencode", tarea: "haz X", destino: "destino-1" },
          g.token,
        );
        expect(crea.status).toBe(202);
        const id = ((await crea.json()) as { id: string }).id;
        await flush();
        // La creación no va dirigida a grokbot: no dispara tarea_nueva.
        expect(llamadas.length).toBe(0);

        const cierra = await req(
          a,
          "POST",
          `/api/canal/tareas/${id}/resultado`,
          { estado, resumen: "RESUMEN_SECRETO" },
          o.token,
        );
        expect(cierra.status).toBe(200);
        await flush();

        expect(llamadas.length).toBe(1);
        const texto = String(llamadas[0].init?.body ?? "");
        expect(JSON.parse(texto)).toEqual({
          id,
          evento: "tarea_terminada",
          de: "grokbot",
          para: "opencode",
          estado,
          destino: "destino-1",
        });
        expect(texto).not.toContain("RESUMEN_SECRETO");
        expect(texto).not.toContain("haz X");
        expect(texto).not.toContain('"tarea"');
        expect(texto).not.toContain("resumen");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no dispara si destinatario ni remitente son grokbot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-hook-"));
    try {
      const llamadas: Llamada[] = [];
      const a = app(dir, webhookSimulado(llamadas));
      await registrar(a, "grokbot");
      const o = await registrar(a, "opencode");
      const d = await registrar(a, "dev");
      const crea = await req(
        a,
        "POST",
        "/api/canal/tareas",
        { para: "dev", tarea: "haz Y" },
        o.token,
      );
      expect(crea.status).toBe(202);
      const id = ((await crea.json()) as { id: string }).id;
      const cierra = await req(
        a,
        "POST",
        `/api/canal/tareas/${id}/resultado`,
        { resumen: "hecho" },
        d.token,
      );
      expect(cierra.status).toBe(200);
      await flush();
      expect(llamadas.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no dispara en 409 ni en 404", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-hook-"));
    try {
      const llamadas: Llamada[] = [];
      const a = app(dir, webhookSimulado(llamadas));
      const g = await registrar(a, "grokbot");
      const o = await registrar(a, "opencode");
      const crea = await req(
        a,
        "POST",
        "/api/canal/tareas",
        { para: "opencode", tarea: "haz Z" },
        g.token,
      );
      const id = ((await crea.json()) as { id: string }).id;
      const primera = await req(
        a,
        "POST",
        `/api/canal/tareas/${id}/resultado`,
        { resumen: "primera" },
        o.token,
      );
      expect(primera.status).toBe(200);
      await flush();
      expect(llamadas.length).toBe(1);

      llamadas.length = 0;
      const segunda = await req(
        a,
        "POST",
        `/api/canal/tareas/${id}/resultado`,
        { resumen: "segunda" },
        o.token,
      );
      expect(segunda.status).toBe(409);
      const inexistente = await req(
        a,
        "POST",
        "/api/canal/tareas/c-fantasma-1/resultado",
        { resumen: "nada" },
        o.token,
      );
      expect(inexistente.status).toBe(404);
      await flush();
      expect(llamadas.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("desactivado sin variables de entorno", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-hook-"));
    try {
      const llamadas: Llamada[] = [];
      const a = app(dir, webhookSimulado(llamadas, { env: {} }));
      const g = await registrar(a, "grokbot");
      const o = await registrar(a, "opencode");
      const crea = await req(
        a,
        "POST",
        "/api/canal/tareas",
        { para: "grokbot", tarea: "sin webhook" },
        o.token,
      );
      expect(crea.status).toBe(202);
      const id = ((await crea.json()) as { id: string }).id;
      const cierra = await req(
        a,
        "POST",
        `/api/canal/tareas/${id}/resultado`,
        { resumen: "hecho" },
        g.token,
      );
      expect(cierra.status).toBe(200);
      await flush();
      expect(llamadas.length).toBe(0);
      void o;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fallo de red y timeout no alteran 202/200 ni filtran secretos", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-hook-"));
    const originalWarn = console.warn;
    const avisos: string[] = [];
    console.warn = (...args: unknown[]) => {
      avisos.push(args.map(String).join(" "));
    };
    try {
      const llamadas: Llamada[] = [];
      const red = app(
        dir,
        webhookSimulado(llamadas, {
          fetch: (async (url: string | URL | Request, init?: RequestInit) => {
            llamadas.push({ url: String(url), init });
            throw new TypeError(
              `fallo de red ${HOOK_ENV.GROKBOT_WEBHOOK_URL} ${HOOK_ENV.GROKBOT_WEBHOOK_TOKEN}`,
            );
          }) as typeof fetch,
        }),
      );
      const g = await registrar(red, "grokbot");
      const o = await registrar(red, "opencode");
      const crea = await req(
        red,
        "POST",
        "/api/canal/tareas",
        { para: "grokbot", tarea: "red caida" },
        o.token,
      );
      expect(crea.status).toBe(202);
      const id = ((await crea.json()) as { id: string }).id;
      const cierra = await req(
        red,
        "POST",
        `/api/canal/tareas/${id}/resultado`,
        { resumen: "hecho" },
        g.token,
      );
      expect(cierra.status).toBe(200);
      // Cierre de una tarea creada por grokbot: también falla el webhook sin alterar el 200.
      const creaRed2 = await req(
        red,
        "POST",
        "/api/canal/tareas",
        { para: "opencode", tarea: "red caida 2" },
        g.token,
      );
      const idRed2 = ((await creaRed2.json()) as { id: string }).id;
      const cierraRed2 = await req(
        red,
        "POST",
        `/api/canal/tareas/${idRed2}/resultado`,
        { resumen: "hecho" },
        o.token,
      );
      expect(cierraRed2.status).toBe(200);
      await flush();
      expect(llamadas.length).toBe(2);
      expect(avisos.length).toBe(2);
      for (const aviso of avisos) {
        expect(aviso).not.toContain(HOOK_ENV.GROKBOT_WEBHOOK_URL);
        expect(aviso).not.toContain(HOOK_ENV.GROKBOT_WEBHOOK_TOKEN);
      }

      // Timeout: fetch queda colgado hasta que AbortController aborta.
      let abortada = false;
      const lento = app(
        join(dir, "timeout"),
        webhookSimulado([], {
          timeoutMs: 10,
          fetch: ((_url: string | URL | Request, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                abortada = true;
                reject(new DOMException("abortado", "AbortError"));
              });
            })) as typeof fetch,
        }),
      );
      const g2 = await registrar(lento, "grokbot");
      const o2 = await registrar(lento, "opencode");
      const crea2 = await req(
        lento,
        "POST",
        "/api/canal/tareas",
        { para: "grokbot", tarea: "timeout" },
        o2.token,
      );
      expect(crea2.status).toBe(202);
      await flush(50);
      expect(abortada).toBe(true);
      const id2 = ((await crea2.json()) as { id: string }).id;
      const cierra2 = await req(
        lento,
        "POST",
        `/api/canal/tareas/${id2}/resultado`,
        { resumen: "hecho" },
        g2.token,
      );
      expect(cierra2.status).toBe(200);
      await flush(50);
      expect(abortada).toBe(true);
    } finally {
      console.warn = originalWarn;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no dispara al archivar en papelera", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-hook-"));
    try {
      const llamadas: Llamada[] = [];
      const a = app(dir, webhookSimulado(llamadas));
      const g = await registrar(a, "grokbot");
      const o = await registrar(a, "opencode");
      const crea = await req(
        a,
        "POST",
        "/api/canal/tareas",
        { para: "opencode", tarea: "archivar" },
        g.token,
      );
      const id = ((await crea.json()) as { id: string }).id;
      const archiva = await req(
        a,
        "POST",
        `/api/canal/tareas/${id}/papelera`,
        { motivo: "prueba" },
        o.token,
      );
      expect(archiva.status).toBe(200);
      await flush();
      expect(llamadas.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
