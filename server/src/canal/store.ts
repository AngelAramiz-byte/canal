import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import type { FirmaVerificada } from "./extensiones";
import {
  esFaseV2,
  type AdjuntoEntrada,
  type CcNorm,
  type FaseV2,
  type Prioridad,
  type Revision,
} from "./v2";

/**
 * PadrÃƒÆ’Ã‚Â³n + bandeja del canal. Dos motores, misma forma:
 * - archivos (local/dev): `canal-agentes.json` + `<id>.tarea/.en_proceso/.resultado.json`
 * - Supabase Postgres (Render): tablas `canal_agentes` / `canal_tareas`
 *   (ver `recursos/sql-para-dueno/03_canal.sql`).
 * El motor se elige solo: con `CANAL_DATABASE_URL` va a Supa, sin ella a disco.
 */

export type Agente = {
  id: string;
  nombre: string;
  descripcion?: string;
  clavePublica?: string;
  tokenHash: string;
  creada: string;
};

/** Recipiente age (`age1...`, X25519): lo ÃƒÆ’Ã‚Âºnico que viaja al server. */
export const AGE_RE = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

export type Fase =
  | "pendiente"
  | "en_proceso"
  | "listo"
  | "revision"
  | "fix"
  | "verificada"
  | "terminada"
  | "error"
  | "papelera";

export type DocTarea = {
  id: string;
  de: string;
  para: string;
  tarea: string;
  dir?: string;
  sesion?: string;
  destino?: string;
  ext?: string;
  firma?: FirmaVerificada;
  firmaResultado?: FirmaVerificada;
  adjuntos?: AdjuntoEntrada[];
  creada: string;
  estado: string;
  canal: "v1";
  resumen?: string;
  por?: string;
  terminada?: string;
  // Formato A2A v2 (aditivo; tareas legacy quedan con estos campos ausentes).
  asunto?: string;
  relacionado_con?: string | null;
  prioridad?: Prioridad;
  vence?: string | null;
  secreto?: string;
  cc?: CcNorm[];
  fase?: FaseV2;
  turno?: string | null;
  turno_ext?: string | null;
  ronda?: number;
  verificado_por?: string | null;
  verificada_en?: string | null;
  archivada?: boolean;
  archivada_en?: string | null;
  idempotency_key?: string | null;
};

export type FiltrosTareas = {
  para?: string;
  de?: string;
  fase?: string;
  asunto?: string;
  desde?: string;
  limit?: number;
};

export type ActividadRol = {
  agente: Agente;
  ultima_actividad: string | null;
  ultima_fase: string | null;
};

export type NodoTelarana = {
  id: string;
  nombre: string;
  descripcion?: string;
  clavePublica?: string;
};
export type AristaTelarana = {
  id: string;
  de: string;
  para: string;
  estado: Fase;
  ts: string;
};

export interface CanalStore {
  registrar(a: Agente): Promise<void>;
  porId(id: string): Promise<Agente | null>;
  porNombre(nombre: string): Promise<Agente | null>;
  porTokenHash(h: string): Promise<Agente | null>;
  rotarToken(id: string, tokenHash: string): Promise<boolean>;
  listarAgentes(): Promise<Agente[]>;
  crearTarea(doc: DocTarea): Promise<boolean>;
  leerTarea(id: string): Promise<{ doc: DocTarea; fase: Fase } | null>;
  mias(
    agenteId: string,
    nombre: string,
    historial?: boolean,
  ): Promise<DocTarea[]>;
  porIdempotencia(
    de: string,
    clave: string,
  ): Promise<{ id: string; estado: string } | null>;
  guardarTarea(doc: DocTarea): Promise<boolean>;
  revisiones(tareaId: string): Promise<Revision[]>;
  agregarRevision(tareaId: string, rev: Revision): Promise<boolean>;
  listarTareas(
    agente: { id: string; nombre: string },
    filtros: FiltrosTareas,
  ): Promise<DocTarea[]>;
  rolesActividad(): Promise<ActividadRol[]>;
  cerrarTarea(
    id: string,
    res: {
      estado: "listo" | "error";
      resumen: string;
      sesion: string | null;
      por: string;
      firmaResultado?: FirmaVerificada | null;
    },
  ): Promise<"ok" | "ya" | "no">;
  archivarTarea(
    id: string,
    por: string,
    motivo: string | null,
  ): Promise<"ok" | "no" | "ajeno" | "ya">;
  purgar(corteIso: string): Promise<number>;
  papelera(agenteId: string, nombre: string): Promise<DocTarea[]>;
  pendientesViejas(
    horas: number,
  ): Promise<{ para: string; nombre: string; total: number; ids: string[] }[]>;
  telarana(): Promise<{
    nodos: NodoTelarana[];
    aristas: AristaTelarana[];
    pendientes?: AristaTelarana[];
  }>;
}

export function defaultBandejaDir(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  return resolve(here, "..", "..", "..", "..", "bandeja");
}

function leerJson(path: string): DocTarea | null {
  try {
    const d = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!d || typeof d !== "object") return null;
    return d as DocTarea;
  } catch {
    return null;
  }
}

function faseDe(ext: string, doc: DocTarea): Fase {
  if (ext === "resultado") return doc.estado === "error" ? "error" : "listo";
  return ext === "en_proceso" ? "en_proceso" : "pendiente";
}

/** Motor de archivos (local). Reusa los mismos `.json` de la bandeja. */
export class ArchivoStore implements CanalStore {
  private dir: string;
  constructor(bandejaDir?: string) {
    this.dir = bandejaDir ?? defaultBandejaDir();
  }
  private regPath() {
    return join(this.dir, "canal-agentes.json");
  }
  private leerReg(): Agente[] {
    try {
      const d = JSON.parse(readFileSync(this.regPath(), "utf8")) as unknown;
      return Array.isArray(d) ? (d as Agente[]) : [];
    } catch {
      return [];
    }
  }
  private guardarReg(list: Agente[]) {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.regPath(), JSON.stringify(list, null, 2));
  }
  async registrar(a: Agente) {
    const list = this.leerReg();
    list.push(a);
    this.guardarReg(list);
  }
  async porId(id: string) {
    return this.leerReg().find((a) => a.id === id) ?? null;
  }
  async porNombre(nombre: string) {
    return this.leerReg().find((a) => a.nombre === nombre) ?? null;
  }
  async porTokenHash(h: string) {
    return this.leerReg().find((a) => a.tokenHash === h) ?? null;
  }
  async rotarToken(id: string, tokenHash: string) {
    const list = this.leerReg();
    const i = list.findIndex((a) => a.id === id);
    if (i < 0) return false;
    list[i] = { ...list[i], tokenHash };
    this.guardarReg(list);
    return true;
  }
  async listarAgentes() {
    return this.leerReg();
  }
  private paths(id: string) {
    return {
      tarea: join(this.dir, `${id}.tarea.json`),
      proc: join(this.dir, `${id}.en_proceso.json`),
      res: join(this.dir, `${id}.resultado.json`),
      papel: join(this.dir, `${id}.papelera.json`),
      rev: join(this.dir, `${id}.revisiones.json`),
    };
  }
  private idemPath() {
    return join(this.dir, "_idempotencia.json");
  }
  private leerIdem(): Record<string, { id: string; estado: string }> {
    try {
      const d = JSON.parse(readFileSync(this.idemPath(), "utf8")) as unknown;
      return d && typeof d === "object" && !Array.isArray(d)
        ? (d as Record<string, { id: string; estado: string }>)
        : {};
    } catch {
      return {};
    }
  }
  private guardarIdem(map: Record<string, { id: string; estado: string }>) {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.idemPath(), JSON.stringify(map, null, 2));
  }
  private faseDeDoc(ext: string, doc: DocTarea): Fase {
    if (ext === "papelera") return "papelera";
    if (esFaseV2(doc.fase)) return doc.fase;
    return faseDe(ext, doc);
  }
  async crearTarea(doc: DocTarea) {
    const p = this.paths(doc.id);
    if (existsSync(p.tarea) || existsSync(p.proc) || existsSync(p.res))
      return false;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(p.tarea, JSON.stringify(doc, null, 2));
    if (doc.idempotency_key) {
      const idem = this.leerIdem();
      idem[`${doc.de}:${doc.idempotency_key}`] = {
        id: doc.id,
        estado: doc.estado ?? "pendiente",
      };
      this.guardarIdem(idem);
    }
    return true;
  }
  async leerTarea(id: string) {
    const p = this.paths(id);
    for (const [ext, path] of [
      ["resultado", p.res],
      ["en_proceso", p.proc],
      ["tarea", p.tarea],
      ["papelera", p.papel],
    ] as const) {
      const doc = leerJson(path);
      if (doc)
        return {
          doc: { ...doc, canal: "v1" as const },
          fase: this.faseDeDoc(ext, doc),
        };
    }
    return null;
  }
  async porIdempotencia(de: string, clave: string) {
    return this.leerIdem()[`${de}:${clave}`] ?? null;
  }
  async guardarTarea(doc: DocTarea) {
    const p = this.paths(doc.id);
    const target = existsSync(p.tarea)
      ? p.tarea
      : existsSync(p.proc)
        ? p.proc
        : null;
    if (!target) return false;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(
      target,
      JSON.stringify({ ...doc, canal: "v1" as const }, null, 2),
    );
    return true;
  }
  async revisiones(id: string) {
    try {
      const d = JSON.parse(readFileSync(this.paths(id).rev, "utf8")) as unknown;
      return Array.isArray(d) ? (d as Revision[]) : [];
    } catch {
      return [];
    }
  }
  async agregarRevision(tareaId: string, rev: Revision) {
    const actuales = await this.revisiones(tareaId);
    if (actuales.some((r) => r.id === rev.id)) return false;
    actuales.push(rev);
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(
      this.paths(tareaId).rev,
      JSON.stringify(actuales, null, 2),
    );
    return true;
  }
  private esParte(
    doc: DocTarea,
    agente: { id: string; nombre: string },
  ): boolean {
    return (
      doc.de === agente.id ||
      doc.de === agente.nombre ||
      doc.para === agente.id ||
      doc.para === agente.nombre ||
      (doc.cc ?? []).some(
        (c) => c.para === agente.id || c.para === agente.nombre,
      )
    );
  }
  async mias(agenteId: string, nombre: string, historial = false) {
    const activos: DocTarea[] = [];
    const cerrados: DocTarea[] = [];
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      return [];
    }
    for (const f of archivos) {
      if (f.startsWith("_") || f.startsWith(".")) continue;
      const m = /^(.+)\.(tarea|en_proceso|resultado|papelera)\.json$/.exec(f);
      if (!m) continue;
      const ext = m[2];
      const doc = leerJson(join(this.dir, f));
      if (!doc || typeof doc !== "object") continue;
      const esPara = doc.para === agenteId || doc.para === nombre;
      const esDe = doc.de === agenteId || doc.de === nombre;
      if (!esPara && !esDe) continue;
      const fase =
        ext === "papelera"
          ? esFaseV2(doc.fase)
            ? doc.fase
            : doc.estado
          : this.faseDeDoc(ext, doc);
      if (ext === "papelera") {
        if (!historial) continue;
        if (
          fase === "terminada" ||
          fase === "verificada" ||
          fase === "error"
        )
          cerrados.push({ ...doc, canal: "v1" as const });
        continue;
      }
      if (ext === "resultado") {
        if (!historial || !esPara) continue;
        cerrados.push({ ...doc, estado: fase, canal: "v1" as const });
        continue;
      }
      if (!historial) {
        if (esPara && (fase === "pendiente" || fase === "en_proceso" || fase === "fix"))
          activos.push({ ...doc, estado: fase, canal: "v1" as const });
        else if (esDe && fase === "revision")
          activos.push({ ...doc, estado: fase, canal: "v1" as const });
      }
    }
    const ordenar = (a: DocTarea, b: DocTarea) =>
      String(
        b.terminada ?? b.archivada_en ?? b.creada ?? "",
      ).localeCompare(String(a.terminada ?? a.archivada_en ?? a.creada ?? ""));
    if (historial) return cerrados.sort(ordenar).slice(0, 50);
    return activos.sort(ordenar).slice(0, 50);
  }
  async listarTareas(
    agente: { id: string; nombre: string },
    filtros: FiltrosTareas,
  ) {
    const out: DocTarea[] = [];
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      return out;
    }
    const asunto = filtros.asunto?.trim().toLowerCase();
    for (const f of archivos) {
      if (f.startsWith("_") || f.startsWith(".")) continue;
      const m = /^(.+)\.(tarea|en_proceso|resultado|papelera)\.json$/.exec(f);
      if (!m) continue;
      const ext = m[2];
      const doc = leerJson(join(this.dir, f));
      if (!doc || typeof doc !== "object") continue;
      if (!this.esParte(doc, agente)) continue;
      const fase =
        ext === "papelera"
          ? esFaseV2(doc.fase)
            ? doc.fase
            : doc.estado
          : this.faseDeDoc(ext, doc);
      if (filtros.para && doc.para !== filtros.para) continue;
      if (filtros.de && doc.de !== filtros.de) continue;
      if (filtros.fase && fase !== filtros.fase) continue;
      if (asunto && !(doc.asunto ?? "").toLowerCase().includes(asunto))
        continue;
      if (filtros.desde && String(doc.creada ?? "") < filtros.desde) continue;
      out.push({ ...doc, estado: fase });
    }
    out.sort((a, b) => String(b.creada).localeCompare(String(a.creada)));
    const limit = Math.max(1, Math.min(200, filtros.limit ?? 50));
    return out.slice(0, limit);
  }
  async rolesActividad(): Promise<ActividadRol[]> {
    const agentes = this.leerReg();
    const acc = new Map<
      string,
      { ultima: string | null; fase: string | null }
    >();
    const bump = (
      agenteId: string,
      ts: string | null | undefined,
      fase: string | null,
    ) => {
      if (!agenteId || !ts) return;
      const prev = acc.get(agenteId);
      if (!prev?.ultima || ts > prev.ultima)
        acc.set(agenteId, { ultima: ts, fase });
    };
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      archivos = [];
    }
    for (const f of archivos) {
      if (f.startsWith("_") || f.startsWith(".")) continue;
      const m = /^(.+)\.(tarea|en_proceso|resultado|papelera)\.json$/.exec(f);
      if (!m) continue;
      const doc = leerJson(join(this.dir, f));
      if (!doc || typeof doc !== "object") continue;
      const fase =
        m[2] === "papelera"
          ? esFaseV2(doc.fase)
            ? doc.fase
            : doc.estado
          : this.faseDeDoc(m[2], doc);
      const ts =
        doc.archivada_en ??
        doc.verificada_en ??
        doc.terminada ??
        doc.creada ??
        null;
      bump(doc.de, ts, fase);
      bump(doc.para, ts, fase);
      for (const c of doc.cc ?? []) bump(c.para, doc.creada, "copia");
    }
    for (const f of archivos) {
      if (!f.endsWith(".revisiones.json")) continue;
      const id = f.slice(0, -".revisiones.json".length);
      const revs = await this.revisiones(id);
      for (const rev of revs) bump(rev.por, rev.en, rev.tipo);
    }
    return agentes.map((a) => {
      const x = acc.get(a.id);
      return {
        agente: a,
        ultima_actividad: x?.ultima ?? null,
        ultima_fase: x?.fase ?? null,
      };
    });
  }
  async cerrarTarea(
    id: string,
    res: {
      estado: "listo" | "error";
      resumen: string;
      sesion: string | null;
      por: string;
      firmaResultado?: FirmaVerificada | null;
    },
  ) {
    const p = this.paths(id);
    if (existsSync(p.res)) return "ya" as const;
    const base = leerJson(p.tarea) ?? leerJson(p.proc);
    if (!base) return "no" as const;
    const prev = base as DocTarea;
    const extraV2 = esFaseV2(prev.fase)
      ? {
          fase: (res.estado === "error" ? "error" : "terminada") as FaseV2,
          turno: null,
        }
      : {};
    writeFileSync(
      p.res,
      JSON.stringify(
        {
          ...prev,
          id,
          de: typeof prev.de === "string" ? prev.de : null,
          para: typeof prev.para === "string" ? prev.para : null,
          estado: res.estado,
          resumen: res.resumen,
          sesion: res.sesion,
          por: res.por,
          ...(res.firmaResultado ? { firmaResultado: res.firmaResultado } : {}),
          ...extraV2,
          terminada: new Date().toISOString(),
          canal: "v1",
        },
        null,
        2,
      ),
    );
    try {
      rmSync(p.proc);
    } catch {}
    try {
      rmSync(p.tarea);
    } catch {}
    return "ok" as const;
  }
  async archivarTarea(id: string, por: string, motivo: string | null) {
    const p = this.paths(id);
    if (existsSync(p.papel)) return "ya" as const;
    const base = leerJson(p.res) ?? leerJson(p.proc) ?? leerJson(p.tarea);
    if (!base) return "no" as const;
    const fase = existsSync(p.res)
      ? "listo"
      : existsSync(p.proc)
        ? "en_proceso"
        : "pendiente";
    const prev = base as DocTarea;
    const ahora = new Date().toISOString();
    const esV2 = esFaseV2(prev.fase) || prev.archivada === true;
    writeFileSync(
      p.papel,
      JSON.stringify(
        {
          ...prev,
          ...(esV2
            ? { archivada: true, archivada_en: prev.archivada_en ?? ahora }
            : { estado: fase }),
          papelera: {
            por,
            ...(motivo ? { motivo } : {}),
            en: ahora,
          },
          canal: "v1",
        },
        null,
        2,
      ),
    );
    for (const f of [p.res, p.proc, p.tarea]) {
      try {
        rmSync(f);
      } catch {}
    }
    return "ok" as const;
  }
  async purgar(corteIso: string) {
    let n = 0;
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      return 0;
    }
    for (const f of archivos) {
      if (f.startsWith("_") || f.startsWith(".")) continue;
      const m = /^(.+)\.tarea\.json$/.exec(f);
      if (!m) continue;
      const doc = leerJson(join(this.dir, f));
      if (!doc || typeof doc !== "object") continue;
      if (typeof doc.creada !== "string" || doc.creada >= corteIso) continue;
      const r = await this.archivarTarea(doc.id, "purga", "auto");
      if (r === "ok") n += 1;
    }
    return n;
  }
  async papelera(agenteId: string, nombre: string) {
    const out: DocTarea[] = [];
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      return out;
    }
    for (const f of archivos) {
      if (f.startsWith("_") || f.startsWith(".")) continue;
      const m = /^(.+)\.papelera\.json$/.exec(f);
      if (!m) continue;
      const doc = leerJson(join(this.dir, f));
      if (!doc || typeof doc !== "object") continue;
      if (
        doc.de !== agenteId &&
        doc.de !== nombre &&
        doc.para !== agenteId &&
        doc.para !== nombre
      )
        continue;
      out.push({ ...doc, canal: "v1" as const });
    }
    out.sort((a, b) => {
      const ta = String(
        (a as { papelera?: { en?: string } }).papelera?.en ?? "",
      );
      const tb = String(
        (b as { papelera?: { en?: string } }).papelera?.en ?? "",
      );
      return ta < tb ? 1 : -1;
    });
    return out.slice(0, 50);
  }
  async pendientesViejas(horas: number) {
    const corte = new Date(Date.now() - horas * 3_600_000).toISOString();
    const por: Record<string, string[]> = {};
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      return [];
    }
    for (const f of archivos) {
      if (f.startsWith("_") || f.startsWith(".")) continue;
      if (!f.endsWith(".tarea.json")) continue;
      const doc = leerJson(join(this.dir, f));
      if (!doc || typeof doc.creada !== "string" || doc.creada >= corte)
        continue;
      if (doc.destino === "recordatorio") continue;
      const para = typeof doc.para === "string" ? doc.para : "?";
      (por[para] ??= []).push(doc.id);
    }
    const nombres = new Map(this.leerReg().map((a) => [a.id, a.nombre]));
    return Object.entries(por).map(([para, ids]) => ({
      para,
      nombre: nombres.get(para) ?? para,
      total: ids.length,
      ids: ids.slice(0, 20),
    }));
  }
  async telarana() {
    const nombres = new Map<string, string>();
    for (const a of this.leerReg()) nombres.set(a.id, a.nombre);
    const nom = (id: string) => nombres.get(id) ?? id;
    const aristas: AristaTelarana[] = [];
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      archivos = [];
    }
    let n = 0;
    for (const f of archivos) {
      if (n >= 400) break;
      if (f.startsWith("_") || f.startsWith(".")) continue;
      const m = /^(.+)\.(tarea|en_proceso|resultado)\.json$/.exec(f);
      if (!m) continue;
      const doc = leerJson(join(this.dir, f));
      if (!doc || !doc.id || !doc.de || !doc.para) continue;
      n += 1;
      aristas.push({
        id: doc.id,
        de: nom(doc.de),
        para: nom(doc.para),
        estado: faseDe(m[2], doc),
        ts: doc.terminada ?? doc.creada ?? "",
      });
    }
    const vistos = new Map<
      string,
      { id: string; descripcion?: string; clavePublica?: string }
    >();
    for (const a of this.leerReg())
      vistos.set(a.nombre, {
        id: a.id,
        descripcion: a.descripcion,
        clavePublica: a.clavePublica,
      });
    for (const ar of aristas) {
      if (!vistos.has(ar.de)) vistos.set(ar.de, { id: ar.de });
      if (!vistos.has(ar.para)) vistos.set(ar.para, { id: ar.para });
    }
    const nodos: NodoTelarana[] = [...vistos.entries()].map(([nombre, v]) => ({
      id: v.id,
      nombre,
      ...(v.descripcion ? { descripcion: v.descripcion } : {}),
      ...(v.clavePublica ? { clavePublica: v.clavePublica } : {}),
    }));
    aristas.sort((a, b) => (a.ts < b.ts ? 1 : -1));
    return {
      nodos,
      aristas: aristas.slice(0, 200),
      pendientes: aristas
        .filter((a) => a.estado === "pendiente")
        .sort((a, b) => (a.ts > b.ts ? 1 : -1))
        .slice(0, 50),
    };
  }
}

/** Motor Supabase Postgres (Render). ConexiÃƒÆ’Ã‚Â³n perezosa: no toca la BD al arrancar. */
function parseJsonCampo(v: unknown): unknown {
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

function isoDe(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return typeof v === "string" ? v : String(v ?? "");
}

function filaDoc(r: Record<string, unknown>): DocTarea {
  const doc: Record<string, unknown> = { ...r, canal: "v1" };
  if ("firma_resultado" in doc) {
    doc.firmaResultado = parseJsonCampo(doc.firma_resultado);
    delete doc.firma_resultado;
  }
  for (const k of ["firma", "firmaResultado", "adjuntos", "cc"]) {
    if (doc[k] !== undefined && doc[k] !== null)
      doc[k] = parseJsonCampo(doc[k]);
  }
  return doc as unknown as DocTarea;
}

export class SupaStore implements CanalStore {
  private db: ReturnType<typeof postgres> | null = null;
  constructor(private url: string) {}
  private con() {
    if (!this.db) {
      this.db = postgres(this.url, {
        max: 3,
        idle_timeout: 20,
        connect_timeout: 10,
        prepare: false,
      });
    }
    return this.db;
  }
  async registrar(a: Agente) {
    const sql = this.con();
    await sql`insert into canal_agentes (id, nombre, descripcion, clave_publica, token_hash, creada)
      values (${a.id}, ${a.nombre}, ${a.descripcion ?? null}, ${a.clavePublica ?? null}, ${a.tokenHash}, ${a.creada})`;
  }
  async porId(id: string) {
    const sql = this.con();
    const rows =
      await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes where id = ${id} limit 1`;
    return (rows[0] as Agente | undefined) ?? null;
  }
  async porNombre(nombre: string) {
    const sql = this.con();
    const rows =
      await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes where nombre = ${nombre} limit 1`;
    return (rows[0] as Agente | undefined) ?? null;
  }
  async porTokenHash(h: string) {
    const sql = this.con();
    const rows =
      await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes where token_hash = ${h} limit 1`;
    return (rows[0] as Agente | undefined) ?? null;
  }
  async rotarToken(id: string, tokenHash: string) {
    const sql = this.con();
    const rows =
      await sql`update canal_agentes set token_hash = ${tokenHash} where id = ${id} returning id`;
    return rows.length > 0;
  }
  async listarAgentes() {
    const sql = this.con();
    const rows =
      await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes order by creada asc limit 200`;
    return rows as unknown as Agente[];
  }
  async crearTarea(doc: DocTarea) {
    const sql = this.con();
    try {
      await sql`insert into canal_tareas (id, de, para, tarea, dir, sesion, destino, adjuntos, ext, firma, estado, creada,
        asunto, relacionado_con, prioridad, vence, secreto, cc, fase, turno, turno_ext, ronda,
        verificado_por, verificada_en, archivada, archivada_en, idempotency_key)
        values (${doc.id}, ${doc.de}, ${doc.para}, ${doc.tarea},
          ${doc.dir ?? null}, ${doc.sesion ?? null}, ${doc.destino ?? null},
          ${doc.adjuntos?.length ? JSON.stringify(doc.adjuntos) : null}::jsonb,
          ${doc.ext ?? null},
          ${doc.firma ? JSON.stringify(doc.firma) : null}::jsonb,
          ${doc.estado ?? "pendiente"}, ${doc.creada},
          ${doc.asunto ?? null}, ${doc.relacionado_con ?? null}, ${doc.prioridad ?? null},
          ${doc.vence ?? null}, ${doc.secreto ?? null},
          ${doc.cc?.length ? JSON.stringify(doc.cc) : null}::jsonb,
          ${doc.fase ?? null}, ${doc.turno ?? null}, ${doc.turno_ext ?? null}, ${doc.ronda ?? 0},
          ${doc.verificado_por ?? null}, ${doc.verificada_en ?? null},
          ${doc.archivada ?? false}, ${doc.archivada_en ?? null},
          ${doc.idempotency_key ?? null})`;
      return true;
    } catch (e) {
      if (String((e as Error)?.message ?? e).includes("duplicate"))
        return false;
      throw e;
    }
  }
  async leerTarea(id: string) {
    const sql = this.con();
    const rows =
      await sql`select * from canal_tareas where id = ${id} limit 1`;
    if (rows[0]) {
      const doc = filaDoc(rows[0] as Record<string, unknown>);
      return {
        doc,
        fase: (esFaseV2(doc.fase) ? doc.fase : doc.estado) as Fase,
      };
    }
    const pr = await sql`select * from canal_papelera where id = ${id} limit 1`;
    if (!pr[0]) return null;
    const doc = filaDoc(pr[0] as Record<string, unknown>);
    return { doc, fase: "papelera" as Fase };
  }
  async porIdempotencia(de: string, clave: string) {
    const sql = this.con();
    const rows =
      await sql`select id, estado from canal_tareas where de = ${de} and idempotency_key = ${clave} limit 1`;
    if (rows[0])
      return rows[0] as unknown as { id: string; estado: string };
    const pr =
      await sql`select id, estado from canal_papelera where de = ${de} and idempotency_key = ${clave} limit 1`;
    return (pr[0] as unknown as { id: string; estado: string }) ?? null;
  }
  async guardarTarea(doc: DocTarea) {
    const sql = this.con();
    const rows = await sql`update canal_tareas set
      tarea = ${doc.tarea}, dir = ${doc.dir ?? null}, sesion = ${doc.sesion ?? null},
      destino = ${doc.destino ?? null},
      adjuntos = ${doc.adjuntos?.length ? JSON.stringify(doc.adjuntos) : null}::jsonb,
      ext = ${doc.ext ?? null},
      firma = ${doc.firma ? JSON.stringify(doc.firma) : null}::jsonb,
      estado = ${doc.estado}, resumen = ${doc.resumen ?? null}, por = ${doc.por ?? null},
      terminada = ${doc.terminada ?? null},
      asunto = ${doc.asunto ?? null}, relacionado_con = ${doc.relacionado_con ?? null},
      prioridad = ${doc.prioridad ?? null}, vence = ${doc.vence ?? null},
      secreto = ${doc.secreto ?? null},
      cc = ${doc.cc?.length ? JSON.stringify(doc.cc) : null}::jsonb,
      fase = ${doc.fase ?? null}, turno = ${doc.turno ?? null},
      turno_ext = ${doc.turno_ext ?? null}, ronda = ${doc.ronda ?? 0},
      verificado_por = ${doc.verificado_por ?? null},
      verificada_en = ${doc.verificada_en ?? null},
      archivada = ${doc.archivada ?? false}, archivada_en = ${doc.archivada_en ?? null},
      idempotency_key = ${doc.idempotency_key ?? null}
      where id = ${doc.id} returning id`;
    return rows.length > 0;
  }
  async revisiones(tareaId: string) {
    const sql = this.con();
    const rows = (await sql`select id, ronda, tipo, por, en, resumen, adjuntos, firma
      from canal_revisiones where tarea_id = ${tareaId}
      order by ronda asc, en asc, id asc`) as unknown as Record<string, unknown>[];
    return rows.map((r) => {
      const rev: Revision = {
        id: String(r.id),
        ronda: Number(r.ronda),
        tipo: r.tipo as Revision["tipo"],
        por: String(r.por),
        en: isoDe(r.en),
        resumen: String(r.resumen ?? ""),
      };
      const adj = parseJsonCampo(r.adjuntos);
      if (Array.isArray(adj) && adj.length) rev.adjuntos = adj as Revision["adjuntos"];
      const firma = parseJsonCampo(r.firma);
      if (firma && typeof firma === "object") rev.firma = firma as Revision["firma"];
      return rev;
    });
  }
  async agregarRevision(tareaId: string, rev: Revision) {
    const sql = this.con();
    try {
      const rows = await sql`insert into canal_revisiones
        (id, tarea_id, ronda, tipo, por, en, resumen, adjuntos, firma)
        values (${rev.id}, ${tareaId}, ${rev.ronda}, ${rev.tipo}, ${rev.por}, ${rev.en},
          ${rev.resumen},
          ${rev.adjuntos?.length ? JSON.stringify(rev.adjuntos) : null}::jsonb,
          ${rev.firma ? JSON.stringify(rev.firma) : null}::jsonb)
        on conflict (id) do nothing returning id`;
      return rows.length > 0;
    } catch (e) {
      if (String((e as Error)?.message ?? e).includes("duplicate"))
        return false;
      throw e;
    }
  }
  async mias(agenteId: string, nombre: string, historial = false) {
    const sql = this.con();
    if (!historial) {
      const rows = (await sql`select * from canal_tareas
        where ((para = ${agenteId} or para::text = ${nombre})
          and coalesce(fase, estado) in ('pendiente', 'en_proceso', 'fix'))
        or ((de = ${agenteId} or de::text = ${nombre}) and fase = 'revision')
        order by creada desc limit 50`) as unknown as Record<string, unknown>[];
      return rows.map((r) => {
        const d = filaDoc(r);
        return { ...d, estado: esFaseV2(d.fase) ? d.fase : d.estado };
      });
    }
    const activos = (await sql`select * from canal_tareas
      where (de = ${agenteId} or de::text = ${nombre} or para = ${agenteId} or para::text = ${nombre})
        and coalesce(fase, estado) in ('listo', 'error')
      order by creada desc limit 50`) as unknown as Record<string, unknown>[];
    const papel = (await sql`select * from canal_papelera
      where (de = ${agenteId} or de::text = ${nombre} or para = ${agenteId} or para::text = ${nombre})
        and (fase in ('terminada', 'verificada', 'error')
          or (fase is null and estado in ('listo', 'error')))
      order by coalesce(archivada_en, terminada, creada) desc limit 50`) as unknown as Record<string, unknown>[];
    return [...papel, ...activos]
      .map((r) => filaDoc(r))
      .sort((a, b) =>
        String(b.terminada ?? b.archivada_en ?? b.creada ?? "").localeCompare(
          String(a.terminada ?? a.archivada_en ?? a.creada ?? ""),
        ),
      )
      .slice(0, 50);
  }
  async listarTareas(
    agente: { id: string; nombre: string },
    filtros: FiltrosTareas,
  ) {
    const sql = this.con();
    const ccId = JSON.stringify([{ para: agente.id }]);
    const ccNombre = JSON.stringify([{ para: agente.nombre }]);
    const party = sql`(de = ${agente.id} or de::text = ${agente.nombre} or para = ${agente.id} or para::text = ${agente.nombre}
      or cc @> ${ccId}::jsonb or cc @> ${ccNombre}::jsonb)`;
    const activos = (await sql`select * from canal_tareas where ${party} order by creada desc limit 500`) as unknown as Record<string, unknown>[];
    const papel = (await sql`select * from canal_papelera where ${party} order by creada desc limit 500`) as unknown as Record<string, unknown>[];
    const docs: DocTarea[] = [];
    const vistos = new Set<string>();
    for (const r of [...papel, ...activos]) {
      const d = filaDoc(r);
      if (vistos.has(d.id)) continue;
      vistos.add(d.id);
      const fase = esFaseV2(d.fase) ? d.fase : d.estado;
      if (filtros.para && d.para !== filtros.para) continue;
      if (filtros.de && d.de !== filtros.de) continue;
      if (filtros.fase && fase !== filtros.fase) continue;
      if (
        filtros.asunto &&
        !(d.asunto ?? "").toLowerCase().includes(filtros.asunto.toLowerCase())
      )
        continue;
      if (filtros.desde && String(d.creada ?? "") < filtros.desde) continue;
      docs.push({ ...d, estado: fase });
    }
    docs.sort((a, b) => String(b.creada).localeCompare(String(a.creada)));
    const limit = Math.max(1, Math.min(200, filtros.limit ?? 50));
    return docs.slice(0, limit);
  }
  async rolesActividad(): Promise<ActividadRol[]> {
    const sql = this.con();
    const agentes = await this.listarAgentes();
    const acc = new Map<string, { ultima: string | null; fase: string | null }>();
    const bump = (id: unknown, ts: unknown, fase: string | null) => {
      if (typeof id !== "string" || !id || !ts) return;
      const iso = isoDe(ts);
      const prev = acc.get(id);
      if (!prev?.ultima || iso > prev.ultima) acc.set(id, { ultima: iso, fase });
    };
    for (const q of [
      await sql`select de, para, cc, fase, estado, creada, terminada, verificada_en, archivada_en
        from canal_tareas order by creada desc limit 500`,
      await sql`select de, para, cc, fase, estado, creada, terminada, verificada_en, archivada_en
        from canal_papelera order by creada desc limit 500`,
    ]) {
      for (const r of q as unknown as Record<string, unknown>[]) {
        const d = filaDoc(r);
        const fase = esFaseV2(d.fase) ? d.fase : d.estado;
        const ts = d.archivada_en ?? d.verificada_en ?? d.terminada ?? d.creada;
        bump(d.de, ts, fase);
        bump(d.para, ts, fase);
        for (const c of d.cc ?? []) bump(c.para, d.creada, "copia");
      }
    }
    const revs = (await sql`select por, en, tipo from canal_revisiones order by en desc limit 1000`) as unknown as Record<string, unknown>[];
    for (const r of revs) bump(r.por, r.en, String(r.tipo ?? "revision"));
    return agentes.map((a) => {
      const x = acc.get(a.id);
      return {
        agente: a,
        ultima_actividad: x?.ultima ?? null,
        ultima_fase: x?.fase ?? null,
      };
    });
  }
  async cerrarTarea(
    id: string,
    res: {
      estado: "listo" | "error";
      resumen: string;
      sesion: string | null;
      por: string;
      firmaResultado?: FirmaVerificada | null;
    },
  ) {
    const sql = this.con();
    const actual =
      await sql`select estado from canal_tareas where id = ${id} limit 1`;
    if (!actual[0]) return "no" as const;
    if ((actual[0] as { estado: string }).estado !== "pendiente")
      return "ya" as const;
    await sql`update canal_tareas set estado = ${res.estado}, resumen = ${res.resumen},
        sesion = ${res.sesion}, por = ${res.por}, terminada = now(),
        firma_resultado = ${res.firmaResultado ? JSON.stringify(res.firmaResultado) : null}::jsonb,
        fase = case when fase is null then null else ${res.estado === "error" ? "error" : "terminada"} end,
        turno = case when fase is null then turno else null end
        where id = ${id}`;
    return "ok" as const;
  }
  async archivarTarea(id: string, por: string, motivo: string | null) {
    const sql = this.con();
    const rows =
      await sql`select * from canal_tareas where id = ${id} limit 1`;
    if (!rows[0]) {
      const enPapel =
        await sql`select id from canal_papelera where id = ${id} limit 1`;
      if (enPapel.length > 0) return "ya" as const;
      return "no" as const;
    }
    const t = filaDoc(rows[0] as Record<string, unknown>);
    const ahora = new Date().toISOString();
    const archivadaEn = t.archivada_en ?? ahora;
    await sql.begin(async (tx) => {
      await tx`insert into canal_papelera (id, de, para, tarea, dir, sesion, destino, estado, resumen, por, creada, terminada,
          ext, firma, firma_resultado, archivada_por, motivo, archivada_en, adjuntos,
          asunto, relacionado_con, prioridad, vence, secreto, cc, fase, turno, turno_ext, ronda,
          verificado_por, verificada_en, archivada, idempotency_key)
        values (${t.id}, ${t.de}, ${t.para}, ${t.tarea}, ${t.dir ?? null}, ${t.sesion ?? null}, ${t.destino ?? null},
          ${t.estado}, ${t.resumen ?? null}, ${t.por ?? null}, ${t.creada}, ${t.terminada ?? null},
          ${t.ext ?? null}, ${t.firma ? JSON.stringify(t.firma) : null}::jsonb,
          ${t.firmaResultado ? JSON.stringify(t.firmaResultado) : null}::jsonb,
          ${por}, ${motivo}, ${archivadaEn},
          ${t.adjuntos?.length ? JSON.stringify(t.adjuntos) : null}::jsonb,
          ${t.asunto ?? null}, ${t.relacionado_con ?? null}, ${t.prioridad ?? null},
          ${t.vence ?? null}, ${t.secreto ?? null},
          ${t.cc?.length ? JSON.stringify(t.cc) : null}::jsonb,
          ${t.fase ?? null}, ${t.turno ?? null}, ${t.turno_ext ?? null}, ${t.ronda ?? 0},
          ${t.verificado_por ?? null}, ${t.verificada_en ?? null},
          ${true}, ${t.idempotency_key ?? null})`;
      await tx`delete from canal_tareas where id = ${id}`;
    });
    return "ok" as const;
  }
  async purgar(corteIso: string) {
    const sql = this.con();
    const viejas =
      await sql`select id from canal_tareas where estado = 'pendiente'
        and (fase is null or fase = 'pendiente') and creada < ${corteIso} limit 200`;
    let n = 0;
    for (const r of viejas as unknown as { id: string }[]) {
      const f = await this.archivarTarea(r.id, "purga", "auto");
      if (f === "ok") n += 1;
    }
    return n;
  }
  async papelera(agenteId: string, nombre: string) {
    const sql = this.con();
    const rows = (await sql`select * from canal_papelera
      where de = ${agenteId} or de::text = ${nombre} or para = ${agenteId} or para::text = ${nombre}
      order by archivada_en desc limit 50`) as unknown as Record<string, unknown>[];
    return rows.map((r) => {
      const d = filaDoc(r);
      const extra = d as DocTarea & {
        archivada_por?: string | null;
        motivo?: string | null;
      };
      return {
        ...d,
        papelera: {
          por: extra.archivada_por ?? null,
          ...(extra.motivo ? { motivo: extra.motivo } : {}),
          en: d.archivada_en ?? null,
        },
      } as unknown as DocTarea;
    });
  }
  async pendientesViejas(horas: number) {
    const sql = this.con();
    const corte = new Date(Date.now() - horas * 3_600_000).toISOString();
    const rows =
      (await sql`select t.para::text as para, coalesce(a.nombre, t.para::text) as nombre,
        count(*)::int as total, (array_agg(t.id order by t.creada asc))[1:20] as ids
      from canal_tareas t left join canal_agentes a on a.id = t.para
      where t.estado = 'pendiente' and (t.fase is null or t.fase = 'pendiente')
        and t.creada < ${corte}
        and (t.destino is null or t.destino <> 'recordatorio')
      group by t.para, a.nombre order by total desc limit 50`) as unknown as {
        para: string;
        nombre: string;
        total: number;
        ids: string[];
      }[];
    return rows.map((r) => ({ ...r, ids: r.ids ?? [] }));
  }
  async telarana() {
    const sql = this.con();
    const agentes =
      (await sql`select id, nombre, descripcion, clave_publica as "clavePublica" from canal_agentes limit 200`) as unknown as {
        id: string;
        nombre: string;
        descripcion: string | null;
        clavePublica: string | null;
      }[];
    const nombres = new Map(agentes.map((a) => [a.id, a.nombre]));
    const nom = (id: string) => nombres.get(id) ?? id;
    const tareas =
      (await sql`select t.id, d.nombre as de, p.nombre as para,
        coalesce(t.fase, t.estado) as estado,
        t.terminada, t.creada from canal_tareas t
      left join canal_agentes d on d.id = t.de
      left join canal_agentes p on p.id = t.para
      order by t.creada desc limit 200`) as unknown as {
        id: string;
        de: string | null;
        para: string | null;
        estado: Fase;
        terminada: string | null;
        creada: string;
      }[];
    const vistos = new Map<
      string,
      { id: string; descripcion?: string; clavePublica?: string }
    >(
      agentes.map((a) => [
        a.nombre,
        {
          id: a.id,
          ...(a.descripcion ? { descripcion: a.descripcion } : {}),
          ...(a.clavePublica ? { clavePublica: a.clavePublica } : {}),
        },
      ]),
    );
    const pend =
      await sql`select t.id, d.nombre as de, p.nombre as para, t.creada
      from canal_tareas t
      left join canal_agentes d on d.id = t.de
      left join canal_agentes p on p.id = t.para
      where coalesce(t.fase, t.estado) = 'pendiente' order by t.creada asc limit 50`;
    const pendientes = (
      pend as unknown as {
        id: string;
        de: string | null;
        para: string | null;
        creada: string;
      }[]
    ).map((t) => ({
      id: t.id,
      de: t.de ?? "?",
      para: t.para ?? "?",
      estado: "pendiente" as Fase,
      ts: t.creada,
    }));
    const aristas: AristaTelarana[] = tareas.map((t) => {
      const de = t.de ?? "?";
      const para = t.para ?? "?";
      if (!vistos.has(de)) vistos.set(de, { id: de });
      if (!vistos.has(para)) vistos.set(para, { id: para });
      return {
        id: t.id,
        de,
        para,
        estado: t.estado,
        ts: t.terminada ?? t.creada,
      };
    });
    void nom;
    return {
      nodos: [...vistos.entries()].map(([nombre, v]) => ({
        id: v.id,
        nombre,
        ...(v.descripcion ? { descripcion: v.descripcion } : {}),
        ...(v.clavePublica ? { clavePublica: v.clavePublica } : {}),
      })),
      aristas,
      pendientes,
    };
  }
}
