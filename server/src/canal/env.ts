/** Env portable Bun/Deno stable sin depender del namespace NodeJS. */
export function entornoCanal(): Record<string, string | undefined> {
  const g = globalThis as {
    process?: { env?: Record<string, string | undefined> };
  };
  return g.process?.env ?? {};
}
