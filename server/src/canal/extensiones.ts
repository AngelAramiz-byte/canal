import { Buffer } from "node:buffer";
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { entornoCanal } from "./env.ts";

/**
 * Extensiones por rol (subagentes) y firma Ed25519 del agente que crea/cierra.
 *
 * Forma de CANAL_EXTENSIONES (JSON; públicas, no secretas):
 * {
 *   "roles": {
 *     "grokbot": {
 *       "aqua": { "1": "<PEM o base64 raw Ed25519>" },
 *       "tanya": { "1": "..." },
 *       "tanya/pyme_OP": {}
 *     }
 *   }
 * }
 * DF (principal/default) es implícito y no se registra.
 * La extensión destino `ext` sale de ese mapa; `firma.agente` debe ser
 * una extensión simple (sin "/") con clave para el `kid` usado.
 */
export type ExtensionesConfig = {
  roles: Record<string, Record<string, Record<string, string>>>;
};

export type Firma = {
  agente: string;
  alg: "ed25519";
  kid: string;
  ts: string;
  nonce: string;
  valor: string;
};

export type FirmaVerificada = Firma & { verificado: true };

const EXT_SEG_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const FIRMA_AGENTE_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const FIRMA_KID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;
export const VENTANA_FIRMA_MS = 5 * 60_000;

export function parseExt(
  valor: unknown,
): { valor: string } | { error: string } {
  if (valor === undefined || valor === null) return { valor: "DF" };
  if (typeof valor !== "string") return { error: "ext debe ser texto." };
  const v = valor.trim();
  if (!v) return { valor: "DF" };
  if (v.toUpperCase() === "DF") return { valor: "DF" };
  if (v.length > 80) return { error: "ext demasiado larga." };
  const partes = v.split("/");
  if (partes.length > 8) return { error: "ext con demasiados niveles." };
  for (const p of partes) {
    if (!EXT_SEG_RE.test(p) || p === "." || p === "..")
      return {
        error: "ext inválida (usa letras, números, _, ., - y / entre agentes).",
      };
    if (p.toUpperCase() === "DF")
      return { error: "DF es reservado y no puede ir en ext compuesta." };
  }
  return { valor: v };
}

export function parseFirmaAgente(
  valor: unknown,
): { valor: string } | { error: string } {
  if (typeof valor !== "string") return { error: "firma.agente requerido." };
  const v = valor.trim();
  if (!v) return { error: "firma.agente requerido." };
  if (v.toUpperCase() === "DF")
    return { error: "firma.agente no puede ser DF." };
  if (v.includes("/"))
    return { error: "firma.agente debe ser un solo agente (sin /)." };
  if (!FIRMA_AGENTE_RE.test(v) || v === "." || v === "..")
    return { error: "firma.agente inválido." };
  return { valor: v };
}

export function parseFirmaObjeto(
  valor: unknown,
): { firma: Firma } | { error: string } {
  if (!valor || typeof valor !== "object" || Array.isArray(valor))
    return {
      error: "firma requerida (objeto con agente, alg, kid, ts, nonce, valor).",
    };
  const o = valor as Record<string, unknown>;
  const ag = parseFirmaAgente(o.agente);
  if ("error" in ag) return ag;
  if (o.alg !== "ed25519") return { error: "firma.alg debe ser ed25519." };
  if (typeof o.kid !== "string" || !FIRMA_KID_RE.test(o.kid.trim()))
    return { error: "firma.kid inválido." };
  if (typeof o.ts !== "string" || !Number.isFinite(Date.parse(o.ts)))
    return { error: "firma.ts debe ser fecha ISO válida." };
  if (typeof o.nonce !== "string" || !NONCE_RE.test(o.nonce))
    return { error: "firma.nonce inválido (8-128 base64url)." };
  if (typeof o.valor !== "string" || !o.valor.trim())
    return { error: "firma.valor requerido (firma Ed25519 base64)." };
  return {
    firma: {
      agente: ag.valor,
      alg: "ed25519",
      kid: o.kid.trim(),
      ts: o.ts,
      nonce: o.nonce,
      valor: o.valor.trim(),
    },
  };
}

export function firmaVigente(
  firma: Pick<Firma, "ts">,
  ahora = Date.now(),
): boolean {
  const t = Date.parse(firma.ts);
  return Number.isFinite(t) && Math.abs(ahora - t) <= VENTANA_FIRMA_MS;
}

/** Payload canónico de creación de tarea (JSON compacto de arreglo, orden fijo). */
export function canonTarea(d: {
  de: string;
  firma: Firma;
  para: string;
  destino: string | null;
  ext: string;
  dir: string | null;
  sesion: string | null;
  adjuntos: unknown[];
  tarea: string;
}): string {
  return JSON.stringify([
    "canal-v1",
    "tarea",
    d.de,
    d.firma.agente,
    d.firma.alg,
    d.firma.kid,
    d.firma.ts,
    d.firma.nonce,
    d.para,
    d.destino,
    d.ext,
    d.dir,
    d.sesion,
    d.adjuntos,
    d.tarea,
  ]);
}

/** Payload canónico de cierre/resultado. */
export function canonResultado(d: {
  de: string;
  firma: Firma;
  id: string;
  estado: "listo" | "error";
  resumen: string;
  sesion: string | null;
  confirmaAdjuntos: boolean;
}): string {
  return JSON.stringify([
    "canal-v1",
    "resultado",
    d.de,
    d.firma.agente,
    d.firma.alg,
    d.firma.kid,
    d.firma.ts,
    d.firma.nonce,
    d.id,
    d.estado,
    d.resumen,
    d.sesion,
    d.confirmaAdjuntos ? 1 : 0,
  ]);
}

/** Payload canónico de una revisión A2A v2 (entrega/fix/verificación). */
export function canonRevision(d: {
  de: string;
  firma: Firma;
  id: string;
  tipo: string;
  ronda: number;
  resumen: string;
  adjuntos: unknown[];
}): string {
  return JSON.stringify([
    "canal-v1",
    "revision",
    d.de,
    d.firma.agente,
    d.firma.alg,
    d.firma.kid,
    d.firma.ts,
    d.firma.nonce,
    d.id,
    d.tipo,
    d.ronda,
    d.resumen,
    d.adjuntos,
  ]);
}

const clavesCache = new Map<string, KeyObject | null>();

function publicaKey(valor: string): KeyObject | null {
  const cache = clavesCache.get(valor);
  if (cache !== undefined) return cache;
  try {
    const t = valor.trim();
    let k: KeyObject;
    if (t.includes("BEGIN PUBLIC KEY")) {
      k = createPublicKey(t);
    } else {
      const raw = Buffer.from(t, "base64");
      if (raw.length !== 32) throw new Error("raw no Ed25519");
      const prefijo = Buffer.from("302a300506032b6570032100", "hex");
      k = createPublicKey({
        key: Buffer.concat([prefijo, raw]),
        format: "der",
        type: "spki",
      });
    }
    clavesCache.set(valor, k);
    return k;
  } catch {
    clavesCache.set(valor, null);
    return null;
  }
}

function rolExtensiones(
  cfg: ExtensionesConfig,
  agente: { id: string; nombre: string },
): Record<string, Record<string, string>> | null {
  return cfg.roles[agente.nombre] ?? cfg.roles[agente.id] ?? null;
}

export function extPermitida(
  cfg: ExtensionesConfig,
  destino: { id: string; nombre: string },
  ext: string,
): boolean {
  if (ext === "DF") return true;
  const exts = rolExtensiones(cfg, destino);
  return !!exts && Object.hasOwn(exts, ext);
}

export function verificarFirma(
  cfg: ExtensionesConfig,
  agente: { id: string; nombre: string },
  firma: Firma,
  mensaje: string,
): { ok: true } | { ok: false; error: string } {
  const exts = rolExtensiones(cfg, agente);
  const claves = exts?.[firma.agente];
  const publica = claves?.[firma.kid];
  if (!publica)
    return { ok: false, error: "firma de agente no registrada para este rol." };
  const key = publicaKey(publica);
  if (!key) return { ok: false, error: "clave pública de firma inválida." };
  let valida = false;
  try {
    valida = verify(
      null,
      Buffer.from(mensaje, "utf8"),
      key,
      Buffer.from(firma.valor, "base64"),
    );
  } catch {
    valida = false;
  }
  if (!valida) return { ok: false, error: "firma Ed25519 inválida." };
  return { ok: true };
}

export function parseExtensionesConfig(
  valor: unknown,
): ExtensionesConfig | null {
  if (!valor || typeof valor !== "object" || Array.isArray(valor)) return null;
  const rolesRaw = (valor as Record<string, unknown>).roles;
  if (!rolesRaw || typeof rolesRaw !== "object" || Array.isArray(rolesRaw))
    return null;
  const roles: Record<string, Record<string, Record<string, string>>> = {};
  for (const [rol, extsRaw] of Object.entries(
    rolesRaw as Record<string, unknown>,
  )) {
    if (!extsRaw || typeof extsRaw !== "object" || Array.isArray(extsRaw))
      return null;
    const exts: Record<string, Record<string, string>> = {};
    for (const [ext, clavesRaw] of Object.entries(
      extsRaw as Record<string, unknown>,
    )) {
      if (
        !clavesRaw ||
        typeof clavesRaw !== "object" ||
        Array.isArray(clavesRaw)
      )
        return null;
      const claves: Record<string, string> = {};
      for (const [kid, pub] of Object.entries(
        clavesRaw as Record<string, unknown>,
      )) {
        if (typeof pub !== "string" || !pub.trim()) return null;
        claves[kid] = pub.trim();
      }
      exts[ext] = claves;
    }
    roles[rol] = exts;
  }
  return { roles };
}

export function cargarExtensionesEnv(
  env: Record<string, string | undefined> = entornoCanal(),
): ExtensionesConfig | undefined {
  const raw = (env.CANAL_EXTENSIONES ?? "").trim();
  if (!raw) return undefined;
  try {
    const parsed = parseExtensionesConfig(JSON.parse(raw));
    if (!parsed) {
      console.warn(
        "[canal/extensiones] CANAL_EXTENSIONES con forma inválida; queda desactivado",
      );
      return undefined;
    }
    return parsed;
  } catch {
    console.warn(
      "[canal/extensiones] CANAL_EXTENSIONES JSON inválido; queda desactivado",
    );
    return undefined;
  }
}
