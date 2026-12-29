import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { crearArchivos } from "../src/canal/archivos";
import {
  normalizarPathCanal,
  normalizarPeticionCanal,
} from "../src/canal/edge-adapter";
import { createCanalRoutes } from "../src/canal/routes";
import { ArchivoStore } from "../src/canal/store-archivo";
import { dispararWebhookRol } from "../src/canal/webhook-grokbot";

const BOOT = "alta-edge-prueba";

describe("canal edge adapter: normalización de path", () => {
  test("quita el prefijo /functions/v1/canal y conserva rutas ya normalizadas", () => {
    expect(normalizarPathCanal("/functions/v1/canal")).toBe("/");
    expect(normalizarPathCanal("/functions/v1/canal/")).toBe("/");
    expect(normalizarPathCanal("/functions/v1/canal/health")).toBe("/health");
    expect(normalizarPathCanal("/functions/v1/canal/mcp")).toBe("/mcp");
    expect(normalizarPathCanal("/functions/v1/canal/api/canal/salud")).toBe(
      "/api/canal/salud",
    );
    expect(normalizarPathCanal("/health")).toBe("/health");
    expect(normalizarPathCanal("/canal/health")).toBe("/health");
    expect(normalizarPathCanal("/canal")).toBe("/");
    expect(normalizarPathCanal("/api/canal/tareas/c-1")).toBe(
      "/api/canal/tareas/c-1",
    );
    // No confundir otro slug que empiece igual.
    expect(normalizarPathCanal("/functions/v1/canalizado/health")).toBe(
      "/functions/v1/canalizado/health",
    );
  });

  test("reescribe URL y conserva método, query, headers y body", async () => {
    const original = new Request(
      "https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/api/canal/tareas?formato=bloques&limit=5",
      {
        method: "POST",
        headers: {
          authorization: "Bearer cb_token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ para: "beta", asunto: "hola" }),
      },
    );
    const normalizada = normalizarPeticionCanal(original);
    expect(normalizada.url).toBe(
      "https://snhyrpcovzpiffprxagi.supabase.co/api/canal/tareas?formato=bloques&limit=5",
    );
    expect(normalizada.method).toBe("POST");
    expect(normalizada.headers.get("authorization")).toBe("Bearer cb_token");
    expect(await normalizada.text()).toBe(
      JSON.stringify({ para: "beta", asunto: "hola" }),
    );
  });

  test("sin prefijo devuelve la misma Request", () => {
    const r = new Request("https://x.supabase.co/health");
    expect(normalizarPeticionCanal(r)).toBe(r);
  });

  test("Hono responde /api/canal/salud y /mcp bajo el prefijo Edge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canal-edge-"));
    try {
      const app = createCanalRoutes({
        bootstrap: BOOT,
        store: new ArchivoStore(dir),
      });
      const salud = await app.fetch(
        normalizarPeticionCanal(
          new Request(
            "https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/api/canal/salud",
          ),
        ),
      );
      expect(salud.status).toBe(200);
      expect(((await salud.json()) as { ok: boolean }).ok).toBe(true);

      const mcp = await app.fetch(
        normalizarPeticionCanal(
          new Request(
            "https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal/mcp",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
            },
          ),
        ),
      );
      expect(mcp.status).toBe(401);
      expect(mcp.headers.get("www-authenticate") ?? "").toContain("Bearer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("canal edge compat: webhooks y límites", () => {
  test("webhook por rol usa EdgeRuntime.waitUntil si existe", async () => {
    const pendientes: Promise<unknown>[] = [];
    const g = globalThis as { EdgeRuntime?: unknown };
    const prev = g.EdgeRuntime;
    g.EdgeRuntime = {
      waitUntil(p: Promise<unknown>) {
        pendientes.push(p);
      },
    };
    let llamadas = 0;
    try {
      dispararWebhookRol(
        {
          id: "c-edge-1",
          evento: "tarea_nueva",
          de: "alfa",
          para: "beta",
          estado: "pendiente",
          destino: null,
        },
        { id: "b", nombre: "beta" },
        {
          env: {
            CANAL_WEBHOOKS: JSON.stringify({
              beta: { url: "https://hook.example.invalid/x", token: "tok" },
            }),
          },
          fetch: (async () => {
            llamadas += 1;
            return new Response("ok");
          }) as typeof fetch,
        },
      );
      expect(pendientes.length).toBe(1);
      await pendientes[0];
      expect(llamadas).toBe(1);
    } finally {
      g.EdgeRuntime = prev;
    }
  });

  test("webhook legacy también usa EdgeRuntime.waitUntil", async () => {
    const pendientes: Promise<unknown>[] = [];
    const g = globalThis as { EdgeRuntime?: unknown };
    const prev = g.EdgeRuntime;
    g.EdgeRuntime = {
      waitUntil(p: Promise<unknown>) {
        pendientes.push(p);
      },
    };
    let llamadas = 0;
    try {
      dispararWebhookRol(
        {
          id: "c-edge-2",
          evento: "tarea_nueva",
          de: "alfa",
          para: "grokbot",
          estado: "pendiente",
          destino: null,
        },
        { id: "g", nombre: "grokbot" },
        {
          env: {
            GROKBOT_WEBHOOK_URL: "https://hook.example.invalid/legacy",
            GROKBOT_WEBHOOK_TOKEN: "tok",
          },
          fetch: (async () => {
            llamadas += 1;
            return new Response("ok");
          }) as typeof fetch,
        },
      );
      expect(pendientes.length).toBe(1);
      await pendientes[0];
      expect(llamadas).toBe(1);
    } finally {
      g.EdgeRuntime = prev;
    }
  });

  test("crearArchivos respeta maxBytes y estado sin storage/local", async () => {
    const arch = crearArchivos({ maxBytes: 4 });
    expect(arch.MAX_BYTES).toBe(4);
    await expect(
      arch.subir(
        new Uint8Array(5),
        "x.bin",
        null,
        "00000000-0000-0000-0000-000000000000",
      ),
    ).rejects.toThrow("tope");
    expect(await arch.estado()).toBe("sin-config");
    const conLocal = crearArchivos({
      local: {
        escribir() {},
        leer() {
          return new Uint8Array();
        },
        existe() {
          return true;
        },
        borrar() {},
      },
    });
    expect(await conLocal.estado()).toBe("ok");
  });
});
