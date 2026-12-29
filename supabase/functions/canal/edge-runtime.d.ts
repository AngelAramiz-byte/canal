// Tipo del runtime de Supabase Edge (no viene en la lib estándar de Deno).
declare const EdgeRuntime: {
  waitUntil(promise: Promise<unknown>): void;
};
