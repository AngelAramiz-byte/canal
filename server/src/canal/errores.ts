const CODIGOS_TRANSITORIOS = new Set([
  "57014", // query_canceled (statement_timeout)
  "55P03", // lock_not_available (lock_timeout)
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "53300", // too_many_connections
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "08000",
  "08003",
  "08006",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_POSTGRES_CONNECTION_CLOSED",
]);

export function esErrorTransitorio(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; cause?: unknown } | null;
  const code = e?.code ? String(e.code).toUpperCase() : "";
  if (CODIGOS_TRANSITORIOS.has(code)) return true;
  const msg = String(e?.message ?? err ?? "");
  if (
    /timeout|timed out|query_canceled|connection (closed|terminated)|terminating connection|ECONNRESET|ECONNREFUSED|socket hang up|write EPIPE/i.test(
      msg,
    )
  )
    return true;
  return e?.cause ? esErrorTransitorio(e.cause) : false;
}

export function esErrorDuplicado(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code === "23505") return true;
  return /duplicate key|duplicado|unique constraint/i.test(
    String(e?.message ?? err ?? ""),
  );
}

export function errorTimeoutConsulta(ms: number): Error {
  const e = new Error(`timeout de consulta (${ms}ms)`) as Error & {
    code?: string;
  };
  e.code = "57014";
  return e;
}
