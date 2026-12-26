const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { resolutionContext, findOnPath } = require("../../spec/helpers/server-resolution");
const fs = require("node:fs"),
  path = require("node:path");
const { createProject, removeProject } = require("../../spec/helpers/project");
describe("ide-dart adapter registration and configuration", () => {
  let main, adapter, edge, dispose;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-dart")).mainModule;
    dispose = mock.fn();
    edge = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose };
      },
      reportMissingServer() {},
    });
  });
  afterEach(async () => {
    edge.dispose();
    for (const key of [
      "serverPath",
      "completeFunctionCalls",
      "inlayHints",
      "onlyAnalyzeProjectsWithOpenFiles",
      "suggestFromUnimportedLibraries",
    ])
      lumine.config.unset(`ide-dart.${key}`);
    await lumine.packages.deactivatePackage("ide-dart");
  });
  it("returns the registration disposable and advertises the Dart grammar", () => {
    assert.equal(adapter.id, "ide-dart");
    assert.deepEqual(adapter.grammarScopes, ["source.dart"]);
    assert.equal(adapter.languageId, "dart");
    assert.equal(adapter.sessionScope, "project-root");
    edge.dispose();
    assert.notEqual(dispose.mock.callCount(), 0);
  });
  it("matches upstream defaults and suppresses client-only code lenses", () => {
    assert.deepEqual(adapter.getInitializationOptions(), {
      onlyAnalyzeProjectsWithOpenFiles: false,
      suggestFromUnimportedLibraries: true,
    });
    const dart = adapter.getSettings().dart;
    assert.equal(dart.completeFunctionCalls, false);
    assert.equal(dart.inlayHints, true);
    assert.equal(dart.showTodos, false);
    assert.deepEqual(
      adapter.transformServerCapabilities({ codeLensProvider: {}, hoverProvider: true }),
      { codeLensProvider: false, hoverProvider: true },
    );
    assert.equal(
      require("../../package.json").configSchema.features.properties.codeLens,
      undefined,
    );
  });
  it("returns section-scoped server settings and reads current values", () => {
    lumine.config.set("ide-dart.completeFunctionCalls", true);
    lumine.config.set("ide-dart.inlayHints", false);
    assert.equal(adapter.getSettings().dart.completeFunctionCalls, true);
    assert.equal(adapter.getSettings().dart.inlayHints, false);
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });
  it("reports missing runtimes through the hub and describes the whole managed SDK", async (t) => {
    const server = require("../../lib/server"),
      report = mock.fn();
    t.mock.method(server, "resolveServer", async () => null);
    const registration = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose() {} };
      },
      reportMissingServer: report,
    });
    assert.equal(await adapter.resolveServer({ rootPath: process.cwd() }), null);
    assert.notEqual(report.mock.callCount(), 0);
    assert.equal(adapter.managedServerDisplayName, "Dart SDK");
    registration.dispose();
  });
  it("provides a manifest-named tip about project dependencies", () => {
    assert.equal(main.provideBackgroundTips().packageName, "ide-dart");
    assert.ok(main.provideBackgroundTips().tips[0].includes("pubspec.yaml"));
  });
});
describe("ide-dart SDK discovery and installation", () => {
  let fixture, server;
  beforeEach(async () => {
    fixture = createProject();
    await lumine.packages.activatePackage("ide-dart");
    server = require("../../lib/server");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-dart");
    removeProject(fixture.rootPath);
  });
  it("maps supported OS and architecture pairs to exact official assets", () => {
    assert.equal(server.assetFor("win32", "x64"), "dartsdk-windows-x64-release.zip");
    assert.equal(server.assetFor("darwin", "arm64"), "dartsdk-macos-arm64-release.zip");
    assert.equal(server.assetFor("linux", "arm64"), "dartsdk-linux-arm64-release.zip");
    assert.equal(server.assetFor("plan9", "x64"), null);
    assert.equal(server.assetFor("linux", "ia32"), null);
  });
  it("discovers environment and project Flutter SDK locations without invoking wrappers", () => {
    const names = server.runtimeCandidates(
      fixture.rootPath,
      { DART_SDK: "dart-sdk", FLUTTER_ROOT: "flutter" },
      "win32",
    );
    assert.ok(names.includes(path.join("dart-sdk", "bin", "dart.exe")));
    assert.ok(names.includes(path.join("flutter", "bin", "cache", "dart-sdk", "bin", "dart.exe")));
    assert.ok(
      names.includes(
        path.join(
          fixture.rootPath,
          ".fvm",
          "flutter_sdk",
          "bin",
          "cache",
          "dart-sdk",
          "bin",
          "dart.exe",
        ),
      ),
    );
  });
  it("rejects explicit non-files and scripts before launch", async () => {
    await assert.rejects(server.probeRuntime(fixture.rootPath), { message: /executable/ });
    await assert.rejects(server.probeRuntime(path.join(fixture.rootPath, "missing")));
    if (process.platform === "win32") {
      const wrapper = path.join(fixture.rootPath, "dart.bat");
      fs.writeFileSync(wrapper, "exit /b 0\n");
      await assert.rejects(server.probeRuntime(wrapper), { message: /batch wrapper/ });
    }
  });
  it("skips PATH directories and returns null when the SDK is unavailable", async (t) => {
    fs.mkdirSync(path.join(fixture.rootPath, process.platform === "win32" ? "dart.exe" : "dart"));
    assert.equal(await findOnPath("dart", { PATH: fixture.rootPath }), null);
    const runtimeCandidatesResult = [];
    t.mock.method(server, "runtimeCandidates", () => runtimeCandidatesResult);
    assert.equal(
      await server.resolveServer(
        resolutionContext({ rootPath: fixture.rootPath, environment: { PATH: "" } }),
        {},
      ),
      null,
    );
  });
  it("uses an explicit SDK without reading a corrupt managed installation", async (t) => {
    t.mock.method(server, "probeRuntime", async (command) => ({ command, version: "3.13.5" }));
    const getManagedServer = mock.fn(() => {
      throw new Error("Corrupt managed record");
    });
    const launch = await server.resolveServer(
      resolutionContext({ getManagedServer, rootPath: fixture.rootPath }),
      { serverPath: process.execPath },
    );
    assert.equal(launch.command, process.execPath);
    assert.ok(launch.args.includes("language-server"));
    assert.equal(launch.cwd, fixture.rootPath);
    assert.equal(getManagedServer.mock.callCount(), 0);
    await assert.rejects(server.resolveServer(resolutionContext({ getManagedServer })), {
      message: "Corrupt managed record",
    });
  });
  it("continues after an unusable discovered SDK but preserves explicit selection errors", async (t) => {
    const old = path.join(
      fixture.rootPath,
      process.platform === "win32" ? "old-dart.exe" : "old-dart",
    );
    fs.copyFileSync(process.execPath, old);
    fs.chmodSync(old, 0o755);
    const runtimeCandidatesResult = [old, process.execPath];
    t.mock.method(server, "runtimeCandidates", () => runtimeCandidatesResult);
    t.mock.method(server, "probeRuntime", async (command) => {
      if (command === old) throw new Error("Unsupported Dart SDK");
      return { command, version: "3.13.5" };
    });
    const context = resolutionContext({ rootPath: fixture.rootPath, environment: { PATH: "" } });
    assert.equal((await server.resolveServer(context)).command, process.execPath);
    assert.equal(server.probeRuntime.mock.callCount(), 2);
    await assert.rejects(server.resolveServer(context, { serverPath: old }), {
      message: /Unsupported Dart SDK/,
    });
  });
});
