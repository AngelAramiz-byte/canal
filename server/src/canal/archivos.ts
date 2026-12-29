import { createHash, randomUUID } from "node:crypto";
import postgres from "postgres";

/**
 * Archivos del canal: los bytes van a Supabase Storage (o al driver local
 * inyectado en dev/tests), y en `canal_tareas.adjuntos` solo viajan
 * referencias `{id, nombre, bytes, sha256}`. Sin node:fs para que el módulo
 * cargue en Supabase Edge. Auth: token de agente; descarga con URL firmada 60 s.
 */

export type Adjunto = {
  id: string;
  nombre: string;
  bytes: number;
  sha256: string;
  tipo: string | null;
};

export type ArchivosLocal = {
  escribir(nombre: string, bytes: Uint8Array): Promise<void> | void;
  leer(nombre: string): Promise<Uint8Array> | Uint8Array;
  existe(nombre: string): boolean | Promise<boolean>;
  borrar(nombre: string): Promise<void> | void;
  ruta?(nombre: string): string;
};

export type ArchivosCfg = {
  url?: string; // https://<ref>.supabase.co
  serviceKey?: string; // service_role
  bucket?: string; // canal
  local?: ArchivosLocal; // dev/tests (Edge no lo usa)
  databaseUrl?: string;
  maxBytes?: number; // tope por archivo (Edge recomienda 10 MB)
};

const MAX_BYTES_DEFAULT = 100 * 1024 * 1024;

function nombreSeguro(n: string): string {
  const base = n.split(/[\\/]/).pop() ?? "archivo";
  return base.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "archivo";
}

export function crearArchivos(cfg: ArchivosCfg) {
  const bucket = cfg.bucket?.trim() || "canal";
  const remoto = !!(cfg.url && cfg.serviceKey);
  const maxBytes = cfg.maxBytes ?? MAX_BYTES_DEFAULT;
  let db: ReturnType<typeof postgres> | null = null;
  const con = () => {
    if (!db) {
      if (!cfg.databaseUrl) throw new Error("sin databaseUrl");
      db = postgres(cfg.databaseUrl, {
        max: 2,
        idle_timeout: 20,
        connect_timeout: 10,
        prepare: false,
      });
    }
    return db;
  };

  async function subir(
    bytes: Uint8Array,
    nombre: string,
    tipo: string | null,
    agenteId: string,
  ): Promise<Adjunto> {
    if (bytes.byteLength === 0) throw new Error("archivo vacío");
    if (bytes.byteLength > maxBytes)
      throw new Error(
        `archivo demasiado grande (${Math.round(bytes.byteLength / 1048576)} MB); tope ${Math.round(maxBytes / 1048576)} MB`,
      );
    const safe = nombreSeguro(nombre);
    const id = randomUUID();
    const path = `${agenteId}/${id}-${safe}`;
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    if (remoto) {
      const r = await fetch(
        `${cfg.url}/storage/v1/object/${bucket}/${encodeURI(path)}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${cfg.serviceKey}`,
            apikey: cfg.serviceKey!,
            "content-type": tipo || "application/octet-stream",
            "x-upsert": "false",
          },
          body: bytes as unknown as BodyInit,
          signal: AbortSignal.timeout(120_000),
        },
      );
      if (!r.ok) {
        const detalle = (await r.text().catch(() => "")).slice(0, 200);
        throw new Error(`storage ${r.status}: ${detalle}`);
      }
    } else {
      if (!cfg.local) throw new Error("archivos locales no configurados");
      await cfg.local.escribir(`${id}-${safe}`, bytes);
    }

    const adj: Adjunto = {
      id,
      nombre: safe,
      bytes: bytes.byteLength,
      sha256,
      tipo: tipo ?? null,
    };
    const sql = con();
    await sql`insert into canal_archivos (id, nombre, bytes, sha256, bucket_path, tipo, subido_por)
      values (${id}::uuid, ${adj.nombre}, ${adj.bytes}, ${adj.sha256}, ${path}, ${adj.tipo}, ${agenteId}::uuid)`;
    return adj;
  }

  async function urlFirmada(
    id: string,
  ): Promise<{ adj: Adjunto; url: string }> {
    const sql = con();
    const rows =
      await sql`select id::text, nombre, bytes::int as bytes, sha256, bucket_path, tipo
      from canal_archivos where id = ${id}::uuid limit 1`;
    const r = rows[0] as
      | {
          id: string;
          nombre: string;
          bytes: number;
          sha256: string;
          bucket_path: string;
          tipo: string | null;
        }
      | undefined;
    if (!r) throw new Error("no existe ese archivo");

    if (remoto) {
      const s = await fetch(
        `${cfg.url}/storage/v1/object/sign/${bucket}/${encodeURI(r.bucket_path)}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${cfg.serviceKey}`,
            apikey: cfg.serviceKey!,
            "content-type": "application/json",
          },
          body: JSON.stringify({ expiresIn: 60 }),
          signal: AbortSignal.timeout(20_000),
        },
      );
      if (!s.ok) throw new Error(`storage sign ${s.status}`);
      const j = (await s.json()) as { signedURL?: string };
      if (!j.signedURL) throw new Error("sin URL firmada");
      return {
        adj: {
          id: r.id,
          nombre: r.nombre,
          bytes: r.bytes,
          sha256: r.sha256,
          tipo: r.tipo,
        },
        url: `${cfg.url}/storage/v1${j.signedURL.startsWith("/") ? "" : "/"}${j.signedURL}`,
      };
    }

    if (!cfg.local) throw new Error("archivos locales no configurados");
    const archivo = `${r.id}-${r.nombre}`;
    if (!(await cfg.local.existe(archivo)))
      throw new Error("archivo ausente en disco");
    return {
      adj: {
        id: r.id,
        nombre: r.nombre,
        bytes: r.bytes,
        sha256: r.sha256,
        tipo: r.tipo,
      },
      url: `file://${cfg.local.ruta?.(archivo) ?? archivo}`,
    };
  }

  async function leerLocal(
    id: string,
  ): Promise<{ datos: Uint8Array; adj: Adjunto }> {
    const sql = con();
    const rows =
      await sql`select id::text, nombre, bytes::int as bytes, sha256, tipo
      from canal_archivos where id = ${id}::uuid limit 1`;
    const r = rows[0] as
      | {
          id: string;
          nombre: string;
          bytes: number;
          sha256: string;
          tipo: string | null;
        }
      | undefined;
    if (!r) throw new Error("no existe ese archivo");
    if (!cfg.local) throw new Error("archivos locales no configurados");
    return {
      datos: await cfg.local.leer(`${r.id}-${r.nombre}`),
      adj: {
        id: r.id,
        nombre: r.nombre,
        bytes: r.bytes,
        sha256: r.sha256,
        tipo: r.tipo,
      },
    };
  }

  async function purgar(dias: number): Promise<number> {
    const sql = con();
    const corte = new Date(Date.now() - dias * 86_400_000).toISOString();
    const viejos =
      await sql`select id::text, bucket_path from canal_archivos where creada < ${corte} limit 500`;
    let n = 0;
    for (const r of viejos as unknown as {
      id: string;
      bucket_path: string;
    }[]) {
      try {
        if (remoto) {
          await fetch(
            `${cfg.url}/storage/v1/object/${bucket}/${encodeURI(r.bucket_path)}`,
            {
              method: "DELETE",
              headers: {
                authorization: `Bearer ${cfg.serviceKey}`,
                apikey: cfg.serviceKey!,
              },
              signal: AbortSignal.timeout(20_000),
            },
          );
        } else if (cfg.local) {
          await cfg.local.borrar(r.bucket_path.split("/").pop() ?? "");
        }
        await sql`delete from canal_archivos where id = ${r.id}::uuid`;
        n += 1;
      } catch {}
    }
    return n;
  }

  async function borrar(id: string): Promise<boolean> {
    const sql = con();
    const rows =
      await sql`select bucket_path from canal_archivos where id = ${id}::uuid limit 1`;
    const r = rows[0] as { bucket_path: string } | undefined;
    if (!r) return false;
    if (remoto) {
      const d = await fetch(
        `${cfg.url}/storage/v1/object/${bucket}/${encodeURI(r.bucket_path)}`,
        {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${cfg.serviceKey}`,
            apikey: cfg.serviceKey!,
          },
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!d.ok && d.status !== 404)
        throw new Error(`storage delete ${d.status}`);
    } else if (cfg.local) {
      await cfg.local.borrar(r.bucket_path.split("/").pop() ?? "");
    }
    await sql`delete from canal_archivos where id = ${id}::uuid`;
    return true;
  }

  async function estado(): Promise<"ok" | "error" | "sin-config"> {
    if (!remoto) return cfg.local ? "ok" : "sin-config";
    try {
      const r = await fetch(`${cfg.url}/storage/v1/bucket/${bucket}`, {
        headers: {
          authorization: `Bearer ${cfg.serviceKey}`,
          apikey: cfg.serviceKey!,
        },
        signal: AbortSignal.timeout(8_000),
      });
      return r.ok ? "ok" : "error";
    } catch {
      return "error";
    }
  }

  return {
    subir,
    urlFirmada,
    leerLocal,
    purgar,
    borrar,
    estado,
    remoto,
    bucket,
    MAX_BYTES: maxBytes,
  };
}

export type Archivos = ReturnType<typeof crearArchivos>;
