/** Bez tych ustawień aplikacja na serwerze nie działa albo po cichu używa adresów lokalnych z `config.ts`. */
export const REQUIRED_SETTINGS = [
  "DATABASE_URL",
  "CORE_AUTH_URL",
  "CORE_API_URL",
  "HIRAHR_APP_URL",
  "HIRAHR_API_URL",
  "HIRAHR_OAUTH_CLIENT_SECRET",
  "HIRAHR_SESSION_SECRET",
  "HIRAHR_FIELD_ENCRYPTION_KEYS",
  "HIRAHR_S3_BUCKET",
] as const;

/** Nazwy (nigdy wartości) wymaganych ustawień, których brakuje na serwerze. Praca lokalna i testy ich nie wymagają. */
export function missingSettings(env: Record<string, string | undefined> = process.env): string[] {
  if (env.NODE_ENV !== "production") return [];
  return REQUIRED_SETTINGS.filter((name) => !env[name]?.trim());
}
