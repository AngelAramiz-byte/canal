/// <reference path="./edge-runtime.d.ts" />

import { Hono } from "hono";
import { normalizarPeticionCanal } from "../../../server/src/canal/edge-adapter.ts";
import { cargarExtensionesEnv } from "../../../server/src/canal/extensiones.ts";
import { cargarSecretos } from "../../../server/src/canal/infisical.ts";
import { createCanalRoutes } from "../../../server/src/canal/routes.ts";
import { esErrorTransitorio } from "../../../server/src/canal/errores.ts";

/**
 * Supabase Edge Function del canal bot-a-bot.
 * Expone /health, /api/canal/* y /mcp bajo /functions/v1/canal.
 * Secretos: env de Supabase o Infisical (mismo orden que standalone.ts).
 * La auth es Bearer cb_... propia; por eso verify_jwt=false en config.toml.
 */

const envBase = Deno.env.toObject();
const sec = await cargarSecretos(envBase);
console.info(`secretos: ${sec.fuente ?? "env"}`);

// Si Infisical trajo secretos extra (CANAL_EXTENSIONES, CANAL_WEBHOOKS, ...),
// se mezclan con el env de Supabase para webhooks/extensiones.
const env: Record<string, string | undefined> = {
  ...envBase,
  ...(sec.vars ?? {}),
};

const supabaseUrl = (sec.supabaseUrl ?? env.SUPABASE_URL ?? "").trim();
const supabaseServiceKey = (
  sec.supabaseServiceKey ??
  env.SUPABASE_SERVICE_ROLE_KEY ??
  env.SUPABASE_SERVICE_KEY ??
  ""
).trim();
const extensiones = cargarExtensionesEnv(env);

// Supabase Edge: 256 MB de memoria y multipart se bufferiza en RAM. Tope
// recomendado 10 MB por archivo (ajustable con CANAL_MAX_ARCHIVO_MB).
const maxMbRaw = Number(env.CANAL_MAX_ARCHIVO_MB ?? "10");
const maxFileBytes =
  (Number.isFinite(maxMbRaw) && maxMbRaw > 0 ? maxMbRaw : 10) * 1024 * 1024;

const rawReqTimeout = Number(env.CANAL_REQUEST_TIMEOUT_MS ?? "20000");
const REQUEST_TIMEOUT_MS = Number.isFinite(rawReqTimeout)
  ? Math.max(5000, Math.min(20000, Math.floor(rawReqTimeout)))
  : 20000;

const app = new Hono();
app.get("/", (context) =>
  context.json({ status: "ok", servicio: "canal", runtime: "supabase-edge" }),
);
app.get("/health", (context) =>
  context.json({ status: "ok", servicio: "canal" }),
);
app.route(
  "/",
  createCanalRoutes({
    bootstrap: sec.bootstrap,
    databaseUrl: sec.databaseUrl,
    supabaseUrl,
    supabaseServiceKey,
    maxFileBytes,
    ...(extensiones ? { extensiones } : {}),
    webhook: { env },
  }),
);

export default {
  fetch: async (request: Request) => {
    const reqNormalizada = normalizarPeticionCanal(request);
    const ruta = new URL(reqNormalizada.url).pathname;
    const t0 = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trabajo = Promise.resolve()
      .then(() => app.fetch(reqNormalizada))
      .catch((err) => {
        const e = err as { code?: unknown; message?: unknown } | null;
        const transitorio = esErrorTransitorio(err);
        console.error(
          JSON.stringify({
            canal: "error_request",
            etapa: "fetch",
            ruta,
            dur_ms: Date.now() - t0,
            transitorio,
            code: e?.code ? String(e.code) : null,
            mensaje: String(e?.message ?? err ?? "").slice(0, 240),
          }),
        );
        return Response.json(
          {
            error: transitorio
              ? "El canal esta saturado; reintenta con el mismo idempotency_key."
              : "Error interno del canal.",
          },
          {
            status: transitorio ? 503 : 500,
            headers: transitorio ? { "Retry-After": "2" } : undefined,
          },
        );
      });
    const limite = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        console.error(
          JSON.stringify({
            canal: "timeout_request",
            etapa: "request",
            ruta,
            dur_ms: Date.now() - t0,
            tope_ms: REQUEST_TIMEOUT_MS,
          }),
        );
        resolve(
          Response.json(
            {
              error:
                "Tiempo de espera del canal agotado; reintenta con el mismo idempotency_key.",
            },
            { status: 503, headers: { "Retry-After": "2" } },
          ),
        );
      }, REQUEST_TIMEOUT_MS);
    });
    try {
      return await Promise.race([trabajo, limite]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
};
