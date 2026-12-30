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
import type { FirmaVerificada } from "./extensiones.ts";
import { filtrarTareas } from "./filtro-tareas.ts";
import type {
  ActividadRol,
  Agente,
  AristaTelarana,
  CanalStore,
  DocTarea,
  Fase,
  FiltrosTareas,
  NodoTelarana,
} from "./store.ts";
import { esFaseV2, type FaseV2, type Revision } from "./v2.ts";

/**
 * Motor de archivos (local/dev/tests). Aislado de store.ts para que el
 * runtime Edge nunca importe node:fs.
 */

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
          doc: { ...doc, canal: (doc.canal ?? "v1") as "v1" | "v2" },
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
      JSON.stringify({ ...doc, canal: (doc.canal ?? "v1") as "v1" | "v2" }, null, 2),
    );
    return true;
  }
  async restaurarTarea(doc: DocTarea) {
    const p = this.paths(doc.id);
    if (existsSync(p.tarea) || existsSync(p.proc) || existsSync(p.res))
      return false;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(
      p.tarea,
      JSON.stringify({ ...doc, canal: (doc.canal ?? "v1") as "v1" | "v2" }, null, 2),
    );
    try {
      rmSync(p.papel);
    } catch {}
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
    if (
      rev.idempotency_key &&
      actuales.some(
        (r) => r.por === rev.por && r.idempotency_key === rev.idempotency_key,
      )
    )
      return false;
    actuales.push(rev);
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.paths(tareaId).rev, JSON.stringify(actuales, null, 2));
    return true;
  }
  async revisionPorIdempotencia(por: string, clave: string) {
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      return null;
    }
    for (const f of archivos) {
      if (!f.endsWith(".revisiones.json")) continue;
      const tareaId = f.slice(0, -".revisiones.json".length);
      const revs = await this.revisiones(tareaId);
      const rev = revs.find(
        (r) => r.por === por && r.idempotency_key === clave,
      );
      if (rev) return { tareaId, rev };
    }
    return null;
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
        if (fase === "terminada" || fase === "verificada" || fase === "error")
          cerrados.push({ ...doc, canal: (doc.canal ?? "v1") as "v1" | "v2" });
        continue;
      }
      if (ext === "resultado") {
        if (!historial || !esPara) continue;
        cerrados.push({ ...doc, estado: fase, canal: (doc.canal ?? "v1") as "v1" | "v2" });
        continue;
      }
      if (!historial) {
        if (
          esPara &&
          (fase === "pendiente" || fase === "en_proceso" || fase === "fix")
        )
          activos.push({ ...doc, estado: fase, canal: (doc.canal ?? "v1") as "v1" | "v2" });
        else if (esDe && fase === "revision")
          activos.push({ ...doc, estado: fase, canal: (doc.canal ?? "v1") as "v1" | "v2" });
      }
    }
    const ordenar = (a: DocTarea, b: DocTarea) =>
      String(b.terminada ?? b.archivada_en ?? b.creada ?? "").localeCompare(
        String(a.terminada ?? a.archivada_en ?? a.creada ?? ""),
      );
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
      out.push({ ...doc, estado: fase });
    }
    return filtrarTareas(out, filtros);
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
          canal: (prev.canal ?? "v1") as "v1" | "v2",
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
          canal: (prev.canal ?? "v1") as "v1" | "v2",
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
      out.push({ ...doc, canal: (doc.canal ?? "v1") as "v1" | "v2" });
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
      if (!por[para]) por[para] = [];
      por[para].push(doc.id);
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
      if (!doc?.id || !doc?.de || !doc?.para) continue;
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
