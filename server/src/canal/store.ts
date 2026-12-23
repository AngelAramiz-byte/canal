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

/**
 * PadrÃƒÂ³n + bandeja del canal. Dos motores, misma forma:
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

/** Recipiente age (`age1...`, X25519): lo ÃƒÂºnico que viaja al server. */
export const AGE_RE = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

export type Fase = "pendiente" | "en_proceso" | "listo" | "error" | "papelera";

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
  adjuntos?: string[];
  creada: string;
  estado: string;
  canal: "v1";
  resumen?: string;
  por?: string;
  terminada?: string;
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
  mias(agenteId: string, nombre: string): Promise<DocTarea[]>;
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
    };
  }
  async crearTarea(doc: DocTarea) {
    const p = this.paths(doc.id);
    if (existsSync(p.tarea) || existsSync(p.proc) || existsSync(p.res))
      return false;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(p.tarea, JSON.stringify(doc, null, 2));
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
          fase: (ext === "papelera" ? "papelera" : faseDe(ext, doc)) as Fase,
        };
    }
    return null;
  }
  async mias(agenteId: string, nombre: string) {
    const out: DocTarea[] = [];
    let archivos: string[] = [];
    try {
      archivos = readdirSync(this.dir);
    } catch {
      return out;
    }
    for (const f of archivos) {
      if (f.startsWith("_") || f.startsWith(".")) continue;
      const m = /^(.+)\.(tarea|en_proceso|resultado)\.json$/.exec(f);
      if (!m) continue;
      const doc = leerJson(join(this.dir, f));
      if (!doc || typeof doc !== "object") continue;
      if (doc.para !== agenteId && doc.para !== nombre) continue;
      out.push({ ...doc, estado: faseDe(m[2], doc) });
    }
    out.sort((a, b) => (a.creada < b.creada ? 1 : -1));
    return out.slice(0, 50);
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
    writeFileSync(
      p.res,
      JSON.stringify(
        {
          id,
          de: typeof prev.de === "string" ? prev.de : null,
          para: typeof prev.para === "string" ? prev.para : null,
          estado: res.estado,
          resumen: res.resumen,
          sesion: res.sesion,
          por: res.por,
          ...(typeof prev.destino === "string" && prev.destino
            ? { destino: prev.destino }
            : {}),
          ...(typeof prev.ext === "string" && prev.ext
            ? { ext: prev.ext }
            : {}),
          ...(prev.firma ? { firma: prev.firma } : {}),
          ...(res.firmaResultado ? { firmaResultado: res.firmaResultado } : {}),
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
    writeFileSync(
      p.papel,
      JSON.stringify(
        {
          ...(base as object),
          estado: fase,
          papelera: {
            por,
            ...(motivo ? { motivo } : {}),
            en: new Date().toISOString(),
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

/** Motor Supabase Postgres (Render). ConexiÃƒÂ³n perezosa: no toca la BD al arrancar. */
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
      await sql`insert into canal_tareas (id, de, para, tarea, dir, sesion, destino, adjuntos, ext, firma, estado, creada)
        values (${doc.id}, ${doc.de}, ${doc.para}, ${doc.tarea},
          ${doc.dir ?? null}, ${doc.sesion ?? null}, ${doc.destino ?? null},
          ${doc.adjuntos?.length ? JSON.stringify(doc.adjuntos) : null}::jsonb,
          ${doc.ext ?? null},
          ${doc.firma ? JSON.stringify(doc.firma) : null}::jsonb,
          'pendiente', ${doc.creada})`;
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
      await sql`select id, de, para, tarea, dir, sesion, destino, estado,
        resumen, por, creada, terminada, adjuntos, ext, firma,
        firma_resultado as "firmaResultado", null as papelera
        from canal_tareas where id = ${id} limit 1`;
    let r = rows[0] as unknown as
      | (DocTarea & { papelera?: unknown })
      | undefined;
    if (r)
      return { doc: { ...r, canal: "v1" as const }, fase: r.estado as Fase };
    const pr =
      await sql`select id, de, para, tarea, dir, sesion, destino, estado,
        resumen, por, creada, terminada, ext, firma,
        firma_resultado as "firmaResultado", papelera
        from canal_papelera where id = ${id} limit 1`;
    r = pr[0] as unknown as (DocTarea & { papelera?: unknown }) | undefined;
    if (!r) return null;
    return { doc: { ...r, canal: "v1" as const }, fase: "papelera" as Fase };
  }
  async mias(agenteId: string, nombre: string) {
    const sql = this.con();
    const rows =
      await sql`select id, de, para, tarea, dir, sesion, destino, estado,
        resumen, por, creada, terminada, adjuntos, ext, firma,
        firma_resultado as "firmaResultado" from canal_tareas
      where para = ${agenteId} or para::text = ${nombre}
      order by creada desc limit 50`;
    return (rows as unknown as DocTarea[]).map((r) => ({
      ...r,
      canal: "v1" as const,
    }));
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
        firma_resultado = ${res.firmaResultado ? JSON.stringify(res.firmaResultado) : null}::jsonb
        where id = ${id}`;
    return "ok" as const;
  }
  async archivarTarea(id: string, por: string, motivo: string | null) {
    const sql = this.con();
    const rows =
      await sql`select id, de, para, tarea, dir, sesion, destino, estado, resumen, por, creada, terminada,
        ext, firma, firma_resultado as "firmaResultado"
        from canal_tareas where id = ${id} limit 1`;
    const t = rows[0] as unknown as DocTarea | undefined;
    if (!t) {
      const enPapel =
        await sql`select id from canal_papelera where id = ${id} limit 1`;
      if (enPapel.length > 0) return "ya" as const;
      return "no" as const;
    }
    await sql.begin(async (tx) => {
      await tx`insert into canal_papelera (id, de, para, tarea, dir, sesion, destino, estado, resumen, por, creada, terminada, ext, firma, firma_resultado, archivada_por, motivo)
        values (${t.id}, ${t.de}, ${t.para}, ${t.tarea}, ${t.dir ?? null}, ${t.sesion ?? null}, ${t.destino ?? null},
          ${t.estado}, ${t.resumen ?? null}, ${t.por ?? null}, ${t.creada}, ${t.terminada ?? null},
          ${t.ext ?? null}, ${t.firma ? JSON.stringify(t.firma) : null}::jsonb,
          ${t.firmaResultado ? JSON.stringify(t.firmaResultado) : null}::jsonb,
          ${por}, ${motivo})`;
      await tx`delete from canal_tareas where id = ${id}`;
    });
    return "ok" as const;
  }
  async purgar(corteIso: string) {
    const sql = this.con();
    const viejas =
      await sql`select id from canal_tareas where estado = 'pendiente' and creada < ${corteIso} limit 200`;
    let n = 0;
    for (const r of viejas as unknown as { id: string }[]) {
      const f = await this.archivarTarea(r.id, "purga", "auto");
      if (f === "ok") n += 1;
    }
    return n;
  }
  async papelera(agenteId: string, nombre: string) {
    const sql = this.con();
    const rows =
      await sql`select id, de, para, tarea, dir, sesion, destino, estado,
        resumen, por, creada, terminada,
        json_build_object('por', archivada_por, 'motivo', motivo, 'en', archivada_en) as papelera
        from canal_papelera where de = ${agenteId} or de::text = ${nombre} or para = ${agenteId} or para::text = ${nombre}
      order by archivada_en desc limit 50`;
    return (rows as unknown as DocTarea[]).map((r) => ({
      ...r,
      canal: "v1" as const,
    }));
  }
  async pendientesViejas(horas: number) {
    const sql = this.con();
    const corte = new Date(Date.now() - horas * 3_600_000).toISOString();
    const rows =
      (await sql`select t.para::text as para, coalesce(a.nombre, t.para::text) as nombre,
        count(*)::int as total, (array_agg(t.id order by t.creada asc))[1:20] as ids
      from canal_tareas t left join canal_agentes a on a.id = t.para
      where t.estado = 'pendiente' and t.creada < ${corte}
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
    const descrip = new Map(
      agentes.map((a) => [a.nombre, a.descripcion ?? undefined]),
    );
    const claves = new Map(
      agentes.map((a) => [a.nombre, a.clavePublica ?? undefined]),
    );
    const nom = (id: string) => nombres.get(id) ?? id;
    const tareas =
      (await sql`select t.id, d.nombre as de, p.nombre as para, t.estado,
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
      where t.estado = 'pendiente' order by t.creada asc limit 50`;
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
