import { entornoCanal } from "./env.ts";

export const GROKBOT_ID = "438b74ea-ea8d-47bc-a416-7064aa4a5845";
export const GROKBOT_NOMBRE = "grokbot";

export type WebhookEvento = "tarea_nueva" | "tarea_terminada";

export type WebhookDatos = {
  id: string;
  evento: WebhookEvento;
  de: string;
  para: string;
  estado: "pendiente" | "listo" | "error";
  destino: string | null;
  ext?: string | null;
  firma?: string | null;
};

export type WebhookOpciones = {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
};

/** Reconoce a Grok Bot por su id fijo o por su nombre. */
export function esGrokbot(valor: string | null | undefined): boolean {
  const v = (valor ?? "").trim().toLowerCase();
  return v === GROKBOT_ID || v === GROKBOT_NOMBRE;
}

type DestinoHook = { url: string; token: string };

/**
 * Elige URL/token del webhook:
 * - DF / vacío => GROKBOT_WEBHOOK_URL/TOKEN (principal).
 * - tarea_nueva => extensión destino `ext`.
 * - tarea_terminada => `firma` (agente que creó la tarea).
 * - extensiones en GROKBOT_WEBHOOK_EXTENSIONS (JSON ext -> {url, token}).
 */
export function resolverWebhook(
  datos: Pick<WebhookDatos, "evento" | "ext" | "firma">,
  env: Record<string, string | undefined>,
): DestinoHook | null {
  const base: DestinoHook = {
    url: (env.GROKBOT_WEBHOOK_URL ?? "").trim(),
    token: (env.GROKBOT_WEBHOOK_TOKEN ?? "").trim(),
  };
  const clave =
    (datos.evento === "tarea_nueva" ? datos.ext : datos.firma) ?? "";
  const k = clave.trim();
  if (!k || k.toUpperCase() === "DF") {
    return base.url && base.token ? base : null;
  }
  const raw = (env.GROKBOT_WEBHOOK_EXTENSIONS ?? "").trim();
  if (!raw) return null;
  try {
    const mapa = JSON.parse(raw) as unknown;
    if (!mapa || typeof mapa !== "object" || Array.isArray(mapa)) return null;
    const entrada = (mapa as Record<string, unknown>)[k];
    if (!entrada || typeof entrada !== "object" || Array.isArray(entrada))
      return null;
    const o = entrada as Record<string, unknown>;
    const url = typeof o.url === "string" ? o.url.trim() : "";
    const token = typeof o.token === "string" ? o.token.trim() : "";
    return url && token ? { url, token } : null;
  } catch {
    return null;
  }
}

/**
 * Dispara el webhook hacia Grok Bot sin bloquear la respuesta del canal.
 * Desactivado si no hay destino configurado para el evento/extensión.
 */
export function dispararWebhookGrokbot(
  datos: WebhookDatos,
  opciones: WebhookOpciones = {},
): void {
  return dispararWebhookGrokbotLegacy(datos, opciones);
}

function dispararWebhookGrokbotLegacy(
  datos: WebhookDatos,
  opciones: WebhookOpciones = {},
): void {
  const env = opciones.env ?? entornoCanal();
  const destino = resolverWebhook(datos, env);
  if (!destino) {
    if (
      (datos.ext && datos.ext.toUpperCase() !== "DF") ||
      (datos.evento === "tarea_terminada" &&
        datos.firma &&
        datos.firma.toUpperCase() !== "DF")
    ) {
      console.warn(
        `[canal/webhook] extension sin webhook configurado (evento=${datos.evento})`,
      );
    }
    return;
  }
  const hacerFetch = opciones.fetch ?? globalThis.fetch;
  if (typeof hacerFetch !== "function") {
    console.warn(
      `[canal/webhook] fetch no disponible (evento=${datos.evento})`,
    );
    return;
  }

  enSegundoPlano(
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        opciones.timeoutMs ?? 5000,
      );
      try {
        const res = await hacerFetch(destino.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${destino.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            id: datos.id,
            evento: datos.evento,
            de: datos.de,
            para: datos.para,
            estado: datos.estado,
            destino: datos.destino,
            ...(datos.ext ? { ext: datos.ext } : {}),
            ...(datos.firma ? { firma: datos.firma } : {}),
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          console.warn(
            `[canal/webhook] respuesta ${res.status} (evento=${datos.evento})`,
          );
        }
      } catch (e) {
        // Solo el nombre del error: nunca la URL, el token ni las cabeceras.
        const nombre = (e as Error)?.name ?? "Error";
        console.warn(
          `[canal/webhook] fallo de envio (evento=${datos.evento}, ${nombre})`,
        );
      } finally {
        clearTimeout(timer);
      }
    })(),
  );
}

export type EventoCanal =
  | "tarea_nueva"
  | "tarea_copia"
  | "tarea_revision"
  | "tarea_fix"
  | "tarea_fix_revision"
  | "tarea_lista"
  | "tarea_terminada"
  | "tarea_comentario";

export type DatosEventoCanal = {
  id: string;
  evento: EventoCanal;
  de: string;
  para: string;
  estado: string;
  fase?: string | null;
  destino: string | null;
  ext?: string | null;
  firma?: string | null;
  ronda?: number | null;
  asunto?: string | null;
  prioridad?: string | null;
  vence?: string | null;
  turno?: string | null;
};

export type RolWebhook = { id?: string | null; nombre: string };

type EntradaRolHook = DestinoHook & {
  extensions?: Record<string, DestinoHook>;
};

function parseWebhooksCanal(
  env: Record<string, string | undefined>,
): Record<string, EntradaRolHook> | null {
  const raw = (env.CANAL_WEBHOOKS ?? "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    const out: Record<string, EntradaRolHook> = {};
    for (const [rol, valor] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!valor || typeof valor !== "object" || Array.isArray(valor)) continue;
      const o = valor as Record<string, unknown>;
      const url = typeof o.url === "string" ? o.url.trim() : "";
      const token = typeof o.token === "string" ? o.token.trim() : "";
      if (!url || !token) continue;
      const entrada: EntradaRolHook = { url, token };
      if (
        o.extensions &&
        typeof o.extensions === "object" &&
        !Array.isArray(o.extensions)
      ) {
        const exts: Record<string, DestinoHook> = {};
        for (const [ext, v] of Object.entries(
          o.extensions as Record<string, unknown>,
        )) {
          if (!v || typeof v !== "object" || Array.isArray(v)) continue;
          const e = v as Record<string, unknown>;
          const u = typeof e.url === "string" ? e.url.trim() : "";
          const t = typeof e.token === "string" ? e.token.trim() : "";
          if (u && t) exts[ext] = { url: u, token: t };
        }
        if (Object.keys(exts).length) entrada.extensions = exts;
      }
      out[rol] = entrada;
    }
    return out;
  } catch {
    console.warn(
      "[canal/webhook] CANAL_WEBHOOKS JSON inválido; queda desactivado",
    );
    return null;
  }
}

export function resolverWebhookRol(
  rol: RolWebhook,
  extObjetivo: string | null | undefined,
  env: Record<string, string | undefined>,
): DestinoHook | null {
  const mapa = parseWebhooksCanal(env);
  if (!mapa) return null;
  const nombre = rol.nombre.trim();
  const id = (rol.id ?? "").trim();
  const entrada =
    mapa[nombre] ?? (id ? mapa[id] : undefined) ?? mapa[nombre.toLowerCase()];
  if (!entrada) return null;
  const k = (extObjetivo ?? "").trim();
  if (k && k.toUpperCase() !== "DF" && entrada.extensions?.[k])
    return entrada.extensions[k];
  return { url: entrada.url, token: entrada.token };
}

function enSegundoPlano(p: Promise<void>) {
  const g = globalThis as {
    EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void };
    waitUntil?: (promise: Promise<unknown>) => void;
  };
  const wu =
    typeof g.EdgeRuntime?.waitUntil === "function"
      ? g.EdgeRuntime.waitUntil.bind(g.EdgeRuntime)
      : g.waitUntil;
  if (typeof wu === "function") {
    try {
      wu(p);
      return;
    } catch {}
  }
  void p.catch(() => {});
}

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function enviarConReintentos(
  hacerFetch: typeof fetch,
  destino: DestinoHook,
  cuerpo: Record<string, unknown>,
  evento: string,
  timeoutMs: number | undefined,
): Promise<void> {
  const intentos = 3;
  for (let i = 0; i < intentos; i += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? 5000);
    try {
      const res = await hacerFetch(destino.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${destino.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cuerpo),
        signal: controller.signal,
      });
      if (res.ok) return;
      if (i === intentos - 1)
        console.warn(
          `[canal/webhook] respuesta ${res.status} (evento=${evento})`,
        );
    } catch (e) {
      if (i === intentos - 1) {
        const nombre = (e as Error)?.name ?? "Error";
        console.warn(
          `[canal/webhook] fallo de envio (evento=${evento}, ${nombre})`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
    if (i < intentos - 1) await espera(100 * (i + 1));
  }
}

/**
 * Aviso push generalizado por rol: usa CANAL_WEBHOOKS y cae al webhook
 * legacy de GrokBot (mismo body exacto de siempre) si no hay entrada nueva.
 * No bloquea la respuesta HTTP; reintenta corto con el mismo id_evento.
 */
export function dispararWebhookRol(
  datos: DatosEventoCanal,
  rol: RolWebhook,
  opciones: WebhookOpciones & { targetExt?: string | null } = {},
): void {
  const env = opciones.env ?? entornoCanal();
  const destino = resolverWebhookRol(rol, opciones.targetExt, env);
  if (destino) {
    const hacerFetch = opciones.fetch ?? globalThis.fetch;
    if (typeof hacerFetch !== "function") {
      console.warn(
        `[canal/webhook] fetch no disponible (evento=${datos.evento})`,
      );
      return;
    }
    const cuerpo: Record<string, unknown> = {
      id: datos.id,
      evento: datos.evento,
      de: datos.de,
      para: datos.para,
      estado: datos.estado,
      fase: datos.fase ?? datos.estado,
      destino: datos.destino ?? null,
      ext: datos.ext ?? null,
      firma: datos.firma ?? null,
      ronda: datos.ronda ?? null,
      asunto: datos.asunto ?? null,
      prioridad: datos.prioridad ?? null,
      vence: datos.vence ?? null,
      turno: datos.turno ?? null,
      id_evento: crypto.randomUUID(),
    };
    enSegundoPlano(
      enviarConReintentos(
        hacerFetch,
        destino,
        cuerpo,
        datos.evento,
        opciones.timeoutMs,
      ),
    );
    return;
  }
  const esGrok = esGrokbot(rol.id ?? "") || esGrokbot(rol.nombre);
  if (
    esGrok &&
    (datos.evento === "tarea_nueva" || datos.evento === "tarea_terminada")
  ) {
    const estadoLegacy =
      datos.estado === "terminada" || datos.estado === "verificada"
        ? "listo"
        : datos.estado;
    dispararWebhookGrokbotLegacy(
      {
        id: datos.id,
        evento: datos.evento,
        de: datos.de,
        para: datos.para,
        estado: estadoLegacy as WebhookDatos["estado"],
        destino: datos.destino,
        ...(datos.ext ? { ext: datos.ext } : {}),
        ...(datos.firma ? { firma: datos.firma } : {}),
      },
      opciones,
    );
  }
}
