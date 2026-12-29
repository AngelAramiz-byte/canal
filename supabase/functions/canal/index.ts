/// <reference path="./edge-runtime.d.ts" />

import { Hono } from "hono";
import { normalizarPeticionCanal } from "../../../server/src/canal/edge-adapter.ts";
import { cargarExtensionesEnv } from "../../../server/src/canal/extensiones.ts";
import { cargarSecretos } from "../../../server/src/canal/infisical.ts";
import { createCanalRoutes } from "../../../server/src/canal/routes.ts";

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
  fetch: (request: Request) => app.fetch(normalizarPeticionCanal(request)),
};
