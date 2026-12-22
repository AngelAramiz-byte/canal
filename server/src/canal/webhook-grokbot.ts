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

/**
 * Dispara el webhook hacia Grok Bot sin bloquear la respuesta del canal.
 * Desactivado si faltan GROKBOT_WEBHOOK_URL o GROKBOT_WEBHOOK_TOKEN.
 */
export function dispararWebhookGrokbot(
  datos: WebhookDatos,
  opciones: WebhookOpciones = {},
): void {
  const env = opciones.env ?? process.env;
  const url = (env.GROKBOT_WEBHOOK_URL ?? "").trim();
  const token = (env.GROKBOT_WEBHOOK_TOKEN ?? "").trim();
  if (!url || !token) return;
  const hacerFetch = opciones.fetch ?? globalThis.fetch;
  if (typeof hacerFetch !== "function") {
    console.warn(`[canal/webhook] fetch no disponible (evento=${datos.evento})`);
    return;
  }

  void (async () => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      opciones.timeoutMs ?? 5000,
    );
    try {
      const res = await hacerFetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          id: datos.id,
          evento: datos.evento,
          de: datos.de,
          para: datos.para,
          estado: datos.estado,
          destino: datos.destino,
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
        `[canal/webhook] fallo de envío (evento=${datos.evento}, ${nombre})`,
      );
    } finally {
      clearTimeout(timer);
    }
  })();
}
