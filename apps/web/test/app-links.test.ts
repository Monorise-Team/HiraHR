import { MONORISE_APP_URLS } from "@monorise-team/config/apps";
import { describe, expect, it } from "vitest";
import { appEnvironment, appSwitchHref } from "@/app/app/app-links";

describe("appEnvironment", () => {
  it("rozpoznaje środowisko lokalne", () => {
    expect(appEnvironment("http://hirahr.localhost:3600")).toBe("local");
    expect(appEnvironment("http://localhost:3600")).toBe("local");
    expect(appEnvironment("http://127.0.0.1:3600")).toBe("local");
  });

  it("rozpoznaje środowisko produkcyjne po adresie z konfiguracji", () => {
    expect(appEnvironment(MONORISE_APP_URLS.production.hirahr)).toBe("production");
  });

  it("zwraca null dla podglądu i nieprawidłowego originu", () => {
    expect(appEnvironment("https://hirahr-preview-123.vercel.app")).toBeNull();
    expect(appEnvironment("")).toBeNull();
    expect(appEnvironment("not-a-url")).toBeNull();
  });
});

describe("appSwitchHref", () => {
  it("buduje link przez /api/auth/sign-in z returnTo=/ i login_hint w środowisku lokalnym", () => {
    const href = appSwitchHref("timotime", "anna@acme.test", "http://hirahr.localhost:3600");
    expect(href).toBeDefined();
    const url = new URL(href!);
    expect(url.origin).toBe(MONORISE_APP_URLS.local.timotime);
    expect(url.pathname).toBe("/api/auth/sign-in");
    expect(url.searchParams.get("returnTo")).toBe("/");
    expect(url.searchParams.get("login_hint")).toBe("anna@acme.test");
  });

  it("buduje link do Portalu w środowisku produkcyjnym", () => {
    const href = appSwitchHref("portal", "anna@acme.test", MONORISE_APP_URLS.production.hirahr);
    expect(href).toBeDefined();
    const url = new URL(href!);
    expect(url.origin).toBe(MONORISE_APP_URLS.production.portal);
    expect(url.pathname).toBe("/api/auth/sign-in");
    expect(url.searchParams.get("returnTo")).toBe("/");
    expect(url.searchParams.get("login_hint")).toBe("anna@acme.test");
  });

  it("nie zwraca linku w podglądzie ani dla nieprawidłowego originu", () => {
    expect(appSwitchHref("timotime", "anna@acme.test", "https://hirahr-preview-123.vercel.app")).toBeUndefined();
    expect(appSwitchHref("portal", "anna@acme.test", "invalid")).toBeUndefined();
  });
});
