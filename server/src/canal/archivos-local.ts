import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ArchivosLocal } from "./archivos.ts";

/** Driver de disco para dev/tests. Fuera del grafo Edge (node:fs). */
export function crearArchivosLocal(dir: string): ArchivosLocal {
  return {
    async escribir(nombre, bytes) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, nombre), bytes);
    },
    async leer(nombre) {
      return readFileSync(join(dir, nombre));
    },
    existe(nombre) {
      return existsSync(join(dir, nombre));
    },
    async borrar(nombre) {
      try {
        rmSync(join(dir, nombre), { force: true });
      } catch {}
    },
    ruta(nombre) {
      return join(dir, nombre);
    },
  };
}
