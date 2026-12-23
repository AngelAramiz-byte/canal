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
  const env = opciones.env ?? process.env;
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

  void (async () => {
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
  })();
}
