import { describe, expect, it } from "vitest";
import { appHosts } from "@/lib/hosts";
import { REQUIRED_SETTINGS, missingSettings } from "@/server/required-settings";

const complete = Object.fromEntries(REQUIRED_SETTINGS.map((name) => [name, "ustawione"]));

describe("ustawienia serwera", () => {
  it("na serwerze wymienia nazwy brakujących i pustych ustawień", () => {
    expect(missingSettings({ ...complete, NODE_ENV: "production" })).toEqual([]);
    expect(
      missingSettings({ ...complete, NODE_ENV: "production", DATABASE_URL: " ", CORE_AUTH_URL: undefined }),
    ).toEqual(["DATABASE_URL", "CORE_AUTH_URL"]);
  });

  it("lokalnie i w testach niczego nie wymaga", () => {
    expect(missingSettings({ NODE_ENV: "development" })).toEqual([]);
    expect(missingSettings({ NODE_ENV: "test" })).toEqual([]);
  });

  it("aplikacja działa pod nazwą z własnego adresu, a jawna lista ma pierwszeństwo", () => {
    expect(appHosts(undefined, "https://app.staging.example.test")).toContain("app.staging.example.test");
    expect(appHosts("inna.example.test", "https://app.staging.example.test")).toEqual(["inna.example.test"]);
    expect(appHosts(undefined, "to nie adres")).toEqual(appHosts(undefined, undefined));
  });
});
