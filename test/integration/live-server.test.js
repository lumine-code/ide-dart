const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path");
const { findOnPath } = require("../../spec/helpers/server-resolution");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, prepareProject, removeProject } = require("../../spec/helpers/project");
const {
  exerciseIntelligence,
  exerciseUnicodeRename,
  exerciseDiagnosticEdits,
} = require("../../spec/helpers/exercise-server");
describe("ide-dart real SDK language server", () => {
  let runtime, fixture, client, edge;
  before(async () => {
    runtime = process.env.DART_PATH || (await findOnPath("dart"));
    if (process.env.REQUIRE_DART_LSP && !runtime)
      throw new Error("CI requires the real Dart SDK analysis server.");
  });
  beforeEach(
    async () => {
      if (!runtime) return;

      fixture = createProject();
      lumine.config.set("ide-dart.serverPath", runtime);
      await prepareProject(fixture, runtime);
      const main = (await lumine.packages.activatePackage("ide-dart")).mainModule;
      edge = main.consumeIde({
        registerAdapter(adapter) {
          client = new LiveLspClient(adapter, fixture.rootPath);
          return { dispose() {} };
        },
        reportMissingServer() {
          throw new Error("Real Dart SDK missing");
        },
      });
      const result = await client.start();
      if (process.env.DART_VERSION)
        assert.equal(result.serverInfo.version, process.env.DART_VERSION);
    },
    { timeout: 120000 },
  );
  afterEach(
    async () => {
      if (!fixture) return;
      await client?.stop();
      edge?.dispose();
      lumine.config.unset("ide-dart.serverPath");
      await lumine.packages.deactivatePackage("ide-dart");
      removeProject(fixture.rootPath);
    },
    { timeout: 30000 },
  );
  it(
    "serves language features, both hierarchies and resolved local pub dependencies",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The Dart SDK is not available.");
      assert.ok(
        (await exerciseIntelligence(client, fixture)).includes("local pub dependency symbols"),
      );
    },
  );
  it(
    "updates type and project lint diagnostics and applies a real quick fix",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The Dart SDK is not available.");
      assert.ok(
        (await exerciseDiagnosticEdits(client, fixture)).includes("direct quick-fix edits"),
      );
    },
  );
  it(
    "uses UTF-16 positions for rename and references in open and closed Unicode documents",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The Dart SDK is not available.");
      assert.ok(
        (await exerciseUnicodeRename(client, fixture)).includes("symbols after applying rename"),
      );
    },
  );
  it(
    "installs a verified complete SDK through the hub and launches its analyzer",
    {
      timeout: 600000,
      skip:
        !process.env.REQUIRE_DART_MANAGED_INSTALL &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the Dart SDK.",
    },
    async (t) => {
      if (!runtime) return t.skip("The Dart SDK is not available.");
      await client.stop();
      await lumine.packages.activatePackage("ide");
      const service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      try {
        await service.uninstallServer("ide-dart");
        const installed = await service.installServer("ide-dart", {
          version: process.env.DART_VERSION || "3.13.6",
        });
        assert.equal(installed.version, process.env.DART_VERSION || "3.13.6");
        const managed = service.managedServer("ide-dart"),
          sdkRoot = path.dirname(path.dirname(managed.binaryPath));
        assert.equal(fs.existsSync(path.join(sdkRoot, "lib", "core", "core.dart")), true);
        assert.equal(
          fs.existsSync(path.join(sdkRoot, "bin", "snapshots", "analysis_server.dart.snapshot")),
          true,
        );
        lumine.config.set("ide-dart.serverPath", "");
        await client.start(managed);
        assert.ok((await exerciseIntelligence(client, fixture)).length > 10);
      } finally {
        await client.stop();
        await service.uninstallServer("ide-dart");
        await lumine.packages.deactivatePackage("ide");
      }
    },
  );
});
