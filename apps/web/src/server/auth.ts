import "server-only";
import {
  AuthError,
  AuthUnavailableError,
  bearerToken,
  type AuthContext,
  type SupportAccess,
} from "@monorise-team/auth";
import { createWebAuth, type Session, type WebAuth } from "@monorise-team/auth/next";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import type { Actor } from "@hirahr/db";
import { createLocalJWKSet } from "jose";
import { ApiFailure, authFailure } from "./api";
import { recordAuditEntry } from "./audit-log";
import { config } from "./config";
import { ROUTES, SUPPORT_ROUTES } from "./routes";
import { sessionStore } from "./sessions";

let instance: WebAuth | undefined;

/**
 * Logowanie przez MonoriseCore (ADR-0104): przeglądarka przez BFF z sesją w bazie HiraHR (ADR-0050)
 * oraz obsługa tokenu Bearer z Core w nagłówku Authorization. Tworzone przy pierwszym użyciu,
 * żeby build działał bez sekretów.
 */
export function getAuth(): WebAuth {
  instance ??= createWebAuth({
    issuer: config.coreAuthUrl,
    clientId: config.oauthClientId,
    clientSecret: config.oauthClientSecret || undefined,
    appUrl: config.appUrl,
    // Pierwsze API to HiraHR (tokeny sesji), drugie Core API (dane osoby i firmy).
    resources: [config.apiUrl, config.coreApiUrl],
    secret: config.sessionSecrets,
    store: sessionStore,
    keys: config.coreJwks ? createLocalJWKSet(JSON.parse(config.coreJwks) as { keys: [] }) : undefined,
    // Tryb wsparcia (ADR-0119): operator tylko ogląda dane firmy, a bez wpisu w jej dzienniku nie ma danych.
    support: {
      product: HIRAHR_PERMISSIONS.product,
      routes: SUPPORT_ROUTES,
      skip: [ROUTES.getMe.path],
      record: ({ organizationId, resourceType, resourceId, actorAccountId, metadata }) =>
        recordAuditEntry({
          organizationId,
          action: "hirahr.support.viewed",
          resourceType,
          resourceId,
          actorAccountId,
          metadata,
        }),
    },
  });
  return instance;
}

/** Kto pyta: konto Monorise, pracownik i firma (zawsze z tokenu albo sesji Core, ADR-0037). */
export interface Caller extends Actor {
  employeeId: string;
  context: AuthContext;
  session: Session | null;
  /** Token z nagłówka Authorization, gdy żądanie używa uwierzytelnienia Bearer. */
  token: string | null;
  /** Operator Monorise w trybie wsparcia (ADR-0119); `accountId` i `employeeId` nie są wtedy osobą z firmy. */
  support?: SupportAccess;
}

/** Zalogowana osoba albo błąd UNAUTHENTICATED (401), PERMISSION_DENIED (403, CSRF) lub 503 przy awarii Core. */
export async function requireUser(request: Request): Promise<Caller> {
  try {
    const { context, session, via } = await getAuth().authenticate(request);
    return {
      accountId: context.accountId,
      organizationId: context.organizationId,
      employeeId: context.employeeId,
      context,
      session,
      token: via === "bearer" ? bearerToken(request.headers.get("authorization")) : null,
      ...(context.support ? { support: context.support, readOnly: true } : {}),
    };
  } catch (error) {
    if (error instanceof AuthError) throw authFailure(error);
    if (error instanceof AuthUnavailableError) {
      throw new ApiFailure(503, "INTERNAL_ERROR", "Logowanie Monorise jest chwilowo niedostępne");
    }
    throw error;
  }
}
