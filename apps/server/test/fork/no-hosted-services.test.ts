// Fork policy guard: this fork sends nothing to bb's hosted services
// (getbb.app) by default. These tests fail if an upstream merge turns
// telemetry, the hosted plugin marketplace, or the hosted-service plugins
// back on.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPluginMarketplace, type DbConnection } from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { loadServerConfig } from "@bb/config/server";
import { CURATED_PLUGIN_MARKETPLACE_NAME } from "@bb/server-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginCatalogService } from "../../src/services/plugin-catalog/plugin-catalog-service.js";
import type { MarketplaceFetch } from "../../src/services/plugin-catalog/marketplace-http.js";
import { BUNDLED_PLUGINS } from "../../src/services/plugins/builtin-registry.js";

const HOSTED_SERVICE_PLUGIN_IDS = [
  "bb-account",
  "bb-ai",
  "connect",
  "bb--github-star",
];

describe("fork policy: no bb hosted services", () => {
  it("turns telemetry off and leaves the marketplace URL empty by default", () => {
    const config = loadServerConfig({
      env: {
        BB_DATA_DIR: "/tmp/bb-data",
        BB_HOST_DAEMON_PORT: "5555",
        BB_SERVER_PORT: "4444",
        NODE_ENV: "production",
      },
    });
    expect(config.BB_TELEMETRY).toBe(false);
    expect(config.BB_TELEMETRY_URL).toBe("");
    expect(config.BB_MARKETPLACE_URL).toBe("");
  });

  it("bundles none of the hosted-service plugins", () => {
    const bundledIds = BUNDLED_PLUGINS.map((plugin) => plugin.pluginId);
    for (const id of HOSTED_SERVICE_PLUGIN_IDS) {
      expect(bundledIds).not.toContain(id);
    }
  });

  it("lists no getbb.app screenshots in the official plugin catalog", async () => {
    const raw = await readFile(
      new URL("../../../../plugins/bb-official.json", import.meta.url),
      "utf8",
    );
    expect(raw).not.toContain("getbb.app");
  });

  describe("curated plugin catalog with an empty marketplace URL", () => {
    let db: DbConnection;
    let dataDir: string;

    beforeEach(async () => {
      db = createMigratedConnection();
      dataDir = await mkdtemp(join(tmpdir(), "bb-fork-policy-"));
    });

    afterEach(async () => {
      db.$client.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    it("seeds the bundled snapshot and never fetches", async () => {
      const fetch = vi.fn<MarketplaceFetch>(async () => {
        throw new Error("fork policy: no network expected");
      });
      const catalog = createPluginCatalogService({
        db,
        appVersion: "1.0.0",
        marketplaceUrl: "",
        dataDir,
        fetch,
        plugins: {
          installOfficialPlugin: async () => {
            throw new Error("not used");
          },
          installCatalogPlugin: async () => {
            throw new Error("not used");
          },
          resolveCatalogNpmSource: async () => ({
            outcome: "unavailable" as const,
            detail: "not used",
          }),
        },
      });

      const results = await catalog.refreshMarketplaces({ attemptedAt: 1_000 });

      expect(fetch).not.toHaveBeenCalled();
      expect(results.every((result) => result.ok)).toBe(true);
      expect(
        getPluginMarketplace(db, CURATED_PLUGIN_MARKETPLACE_NAME),
      ).toBeDefined();
    });
  });
});
