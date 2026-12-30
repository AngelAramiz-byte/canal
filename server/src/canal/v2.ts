import type { Firma, FirmaVerificada } from "./extensiones.ts";

/** Formato de hilo A2A v2 (obligatorio para tareas nuevas). */

export const FASES_V2 = [
  "pendiente",
  "en_proceso",
  "revision",
  "fix",
  "verificada",
  "terminada",
  "error",
] as const;
export type FaseV2 = (typeof FASES_V2)[number];

export const PRIORIDADES = ["baja", "normal", "alta", "urgente"] as const;
export type Prioridad = (typeof PRIORIDADES)[number];

export const TIPOS_REVISION = [
  "entrega",
  "fix-pedido",
  "fix-entrega",
  "verificacion",
  // Gestión de hilo: no cambian de fase, quedan solo como historial.
  "comentario",
  "reasignacion",
  "reabierto",
  "cancelacion",
] as const;
export type TipoRevision = (typeof TIPOS_REVISION)[number];

export type CcNorm = { para: string; ext?: string };

export type AdjuntoV2 = {
  nombre: string;
  url: string;
  sha256: string;
  mime: string;
};

export type AdjuntoEntrada = string | AdjuntoV2;

export type Revision = {
  id: string;
  ronda: number;
  tipo: TipoRevision;
  por: string;
  en: string;
  resumen: string;
  adjuntos?: AdjuntoV2[];
  firma?: FirmaVerificada | Firma;
  idempotency_key?: string | null;
};

export function esFaseV2(valor: unknown): valor is FaseV2 {
  return (
    typeof valor === "string" && (FASES_V2 as readonly string[]).includes(valor)
  );
}

export function esPrioridad(valor: unknown): valor is Prioridad {
  return (
    typeof valor === "string" &&
    (PRIORIDADES as readonly string[]).includes(valor)
  );
}

export function esTipoRevision(valor: unknown): valor is TipoRevision {
  return (
    typeof valor === "string" &&
    (TIPOS_REVISION as readonly string[]).includes(valor)
  );
}

function textoAdjunto(valor: unknown): string | null {
  if (typeof valor === "string") return valor.trim();
  if (valor === undefined || valor === null) return "";
  return null;
}

/** Acepta ids legacy (uuid) o el shape fijo {nombre,url,sha256,mime}. */
export function parseAdjuntosV2(
  valor: unknown,
): { adjuntos: AdjuntoEntrada[] } | { error: string } {
  if (valor === undefined || valor === null) return { adjuntos: [] };
  if (!Array.isArray(valor))
    return {
      error:
        "adjuntos debe ser una lista de ids de archivo (uuid) u objetos {nombre,url,sha256,mime}.",
    };
  if (valor.length > 20) return { error: "adjuntos máximo 20." };
  const adjuntos: AdjuntoEntrada[] = [];
  for (const item of valor) {
    if (typeof item === "string") {
      if (!/^[0-9a-f-]{36}$/.test(item))
        return {
          error:
            "adjuntos debe ser una lista de ids de archivo (uuid) u objetos {nombre,url,sha256,mime}.",
        };
      adjuntos.push(item);
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item))
      return {
        error:
          "adjuntos debe ser una lista de ids de archivo (uuid) u objetos {nombre,url,sha256,mime}.",
      };
    const o = item as Record<string, unknown>;
    const nombre = textoAdjunto(o.nombre);
    const url = textoAdjunto(o.url);
    const sha256 = textoAdjunto(o.sha256);
    const mime = textoAdjunto(o.mime);
    if (
      nombre === null ||
      url === null ||
      sha256 === null ||
      mime === null ||
      !nombre ||
      !url
    )
      return {
        error:
          "adjuntos debe ser una lista de ids de archivo (uuid) u objetos {nombre,url,sha256,mime}.",
      };
    adjuntos.push({ nombre, url, sha256, mime });
  }
  return { adjuntos };
}

export function normalizarAdjunto(a: AdjuntoEntrada): AdjuntoV2 {
  if (typeof a === "string")
    return {
      nombre: "",
      url: `/api/canal/archivos/${a}`,
      sha256: "",
      mime: "",
    };
  return { nombre: a.nombre, url: a.url, sha256: a.sha256, mime: a.mime };
}

export function adjuntosFijos(
  adjuntos: AdjuntoEntrada[] | undefined,
): AdjuntoV2[] {
  return (adjuntos ?? []).map(normalizarAdjunto);
}
