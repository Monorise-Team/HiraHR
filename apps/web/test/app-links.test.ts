import { MONORISE_APP_URLS } from "@monorise-team/config/apps";
import { describe, expect, it } from "vitest";
import { appSwitchHref } from "@/app/app/app-links";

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

  it("na serwerze testowym prowadzi do aplikacji testowych", () => {
    const href = appSwitchHref("portal", "anna@acme.test", MONORISE_APP_URLS.staging.hirahr);
    expect(new URL(href!).origin).toBe(MONORISE_APP_URLS.staging.portal);
  });

  it("nie zwraca linku w podglądzie ani dla nieprawidłowego originu", () => {
    expect(appSwitchHref("timotime", "anna@acme.test", "https://hirahr-preview-123.vercel.app")).toBeUndefined();
    expect(appSwitchHref("portal", "anna@acme.test", "invalid")).toBeUndefined();
  });
});
