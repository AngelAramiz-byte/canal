import { Hono } from "hono";
import { crearArchivosLocal } from "./archivos-local.ts";
import { createCanalRoutes } from "./routes.ts";
import { cargarSecretos } from "./infisical.ts";
import { cargarExtensionesEnv } from "./extensiones.ts";

/**
 * Entrada del servicio slim (Render free): solo el canal bot-a-bot.
 * Sin app, sin navegador, sin postgres embebido.
 * Secretos: env directo o Infisical (fallback); la BD es Supabase.
 * Archivos: Supabase Storage con service key (o disco si no hay).
 * Escucha en 0.0.0.0:$PORT (inyectado por Render).
 */

const sec = await cargarSecretos();
console.info(`secretos: ${sec.fuente ?? "env"}`);
const supabaseUrl = (sec.supabaseUrl ?? process.env.SUPABASE_URL ?? "").trim();
const supabaseServiceKey = (
  sec.supabaseServiceKey ??
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  process.env.SUPABASE_SERVICE_KEY ??
  ""
).trim();

const app = new Hono();
const extensiones = cargarExtensionesEnv(process.env);
app.get("/", (context) => context.redirect("/api/canal/salud"));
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
    archivosLocal: crearArchivosLocal("canal-archivos"),
    ...(extensiones ? { extensiones } : {}),
  }),
);

const port = Number(process.env.PORT ?? "3001") || 3001;
export default {
  port,
  hostname: "0.0.0.0",
  fetch: app.fetch,
};
