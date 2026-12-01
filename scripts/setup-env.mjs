#!/usr/bin/env node
/**
 * Ustawienia do pracy lokalnej:
 * - apps/web/.env.local: sekret sesji, baza (rola aplikacji), adresy MonoriseCore i sekret klienta
 *   hirahr-web z Core (z pliku, który zapisuje `pnpm oauth:seed` w MonoriseCore),
 * - packages/db/.env: baza dla migracji (właściciel tabel).
 * Istniejących wartości nie zmienia: dopisuje tylko brakujące.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const coreSecretsFile =
  process.env.CORE_OAUTH_SECRETS_FILE ?? join(root, "../MonoriseCore/apps/auth/.data/oauth-clients.json");
const hasCoreSecretsFile = existsSync(coreSecretsFile);
const coreSecret = hasCoreSecretsFile ? (JSON.parse(readFileSync(coreSecretsFile, "utf8"))["hirahr-web"] ?? "") : "";

function ensure(file, header, values) {
  const path = join(root, file);
  const current = existsSync(path) ? readFileSync(path, "utf8") : `${header}\n`;
  const present = new Set(current.split("\n").map((line) => line.split("=")[0]?.trim()));
  const added = Object.entries(values).filter(([key]) => !present.has(key));
  if (added.length) {
    const text = `${current.replace(/\n*$/, "\n")}${added.map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
    writeFileSync(path, text, { mode: 0o600 });
  }
  console.log(added.length ? `${file}: dopisano ${added.map(([key]) => key).join(", ")}` : `${file}: bez zmian`);
  return path;
}

ensure("apps/web/.env.local", "# Tylko lokalnie. Nigdy nie commituj tego pliku.", {
  HIRAHR_SESSION_SECRET: randomBytes(32).toString("base64url"),
  HIRAHR_APP_URL: "http://hirahr.localhost:3600",
  HIRAHR_API_URL: "http://hira.localhost:3600",
  DATABASE_URL: "postgresql://hira_hr_app:hira_hr_app@localhost:5437/hira_hr",
  CORE_AUTH_URL: "http://localhost:3100",
  CORE_API_URL: "http://localhost:3200",
  HIRAHR_OAUTH_CLIENT_ID: "hirahr-web",
  HIRAHR_OAUTH_CLIENT_SECRET: coreSecret,
  // Klucz szyfrujący dane wrażliwe (PESEL, rachunek, wynagrodzenie) tylko do pracy lokalnej, ADR-0104
  HIRAHR_FIELD_ENCRYPTION_KEYS: `local1:${randomBytes(32).toString("base64")}`,
  // Lokalny magazyn plików MinIO na akta osobowe (pnpm storage:up), etap 3
  HIRAHR_S3_ENDPOINT: "http://127.0.0.1:9038",
  HIRAHR_S3_REGION: "eu-central-1",
  HIRAHR_S3_BUCKET: "hira-hr-documents",
  HIRAHR_S3_FORCE_PATH_STYLE: "true",
  HIRAHR_S3_ACCESS_KEY_ID: "hira_hr_storage",
  HIRAHR_S3_SECRET_ACCESS_KEY: "hira_hr_storage_local",
});
ensure("packages/db/.env", "# Tylko lokalnie: właściciel tabel, do migracji.", {
  DATABASE_URL: "postgresql://hira_hr_owner:hira_hr_owner@localhost:5437/hira_hr",
});
if (!hasCoreSecretsFile) {
  console.log(
    `Nie znaleziono pliku sekretów OAuth Core: ${coreSecretsFile}\n` +
      "Jeśli repozytorium (albo git worktree) nie leży obok MonoriseCore, wskaż plik przez CORE_OAUTH_SECRETS_FILE:\n" +
      "  CORE_OAUTH_SECRETS_FILE=/sciezka/do/MonoriseCore/apps/auth/.data/oauth-clients.json pnpm setup:env\n" +
      "Wcześniej uruchom `pnpm oauth:seed` w MonoriseCore (i usuń pusty HIRAHR_OAUTH_CLIENT_SECRET z apps/web/.env.local).",
  );
} else if (!coreSecret) {
  console.log(
    "Brak sekretu klienta hirahr-web: uruchom `pnpm oauth:seed` w MonoriseCore, potem jeszcze raz `pnpm setup:env`\n" +
      "(albo usuń pusty wpis HIRAHR_OAUTH_CLIENT_SECRET z apps/web/.env.local, żeby skrypt mógł go dopisać).",
  );
}
