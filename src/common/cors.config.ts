export function resolveAllowedOrigins(): string[] {
  const port = Number(process.env.PORT ?? 3006);
  return (process.env.CORS_ORIGIN ?? `http://localhost:${port},http://127.0.0.1:${port}`)
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}
