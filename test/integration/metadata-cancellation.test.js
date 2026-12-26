const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

describe("Dart metadata request lifetime", () => {
  let server, controller;
  const version = "3.13.5";
  const response = (text) => ({ ok: true, text: async () => text });
  function deferred() {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-dart");
    server = require("../../lib/server");
    controller = new AbortController();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-dart");
    await lumine.packages.deactivatePackage("ide");
  });

  it("does not fetch metadata for an already cancelled API", async (t) => {
    const fetchResult = response(JSON.stringify({ version }));
    const fetch = t.mock.method(global, "fetch", async () => fetchResult);
    controller.abort(new Error("cancelled lookup"));
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: "cancelled lookup",
    });
    assert.equal(fetch.mock.callCount(), 0);
  });

  it("rejects a cancelled lookup even when fetch completes later", async (t) => {
    const held = deferred();
    t.mock.method(global, "fetch", () => held.promise);
    const pending = server.latestServerVersion({ signal: controller.signal });
    controller.abort(new Error("cancelled fetch"));
    held.resolve(response(JSON.stringify({ version })));
    await assert.rejects(pending, { message: "cancelled fetch" });
  });

  it("rejects cancellation while the metadata body is pending", async (t) => {
    const held = deferred();
    let reading = false;
    const fetchResult = {
      ok: true,
      text() {
        reading = true;
        return held.promise;
      },
    };
    t.mock.method(global, "fetch", async () => fetchResult);
    const pending = server.latestServerVersion({ signal: controller.signal });
    await conditionPromise(() => reading);
    controller.abort(new Error("cancelled body"));
    held.resolve(JSON.stringify({ version }));
    await assert.rejects(pending, { message: "cancelled body" });
  });

  it("preserves the 30-second deadline across response-body parsing", async (t) => {
    const timeout = new AbortController(),
      held = deferred();
    const deadline = t.mock.method(AbortSignal, "timeout", () => timeout.signal);
    let reading = false;
    const fetchResult = {
      ok: true,
      text() {
        reading = true;
        return held.promise;
      },
    };
    t.mock.method(global, "fetch", async () => fetchResult);
    const pending = server.latestServerVersion({ signal: controller.signal });
    await conditionPromise(() => reading);
    timeout.abort(new Error("metadata deadline"));
    held.resolve(JSON.stringify({ version }));
    await assert.rejects(pending, { message: "metadata deadline" });
    assert.deepEqual(
      deadline.mock.calls.map((call) => call.arguments),
      [[30000]],
    );
  });

  it("keeps current HTTP and network failures visible", async (t) => {
    const fetchResult = { ok: false, status: 503 };
    const fetch = t.mock.method(global, "fetch", async () => fetchResult);
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: /HTTP 503/,
    });
    const failure = new Error("network offline");
    fetch.mock.mockImplementation(async () => {
      throw failure;
    });
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: "network offline",
    });
  });

  it("does not download or probe an SDK after checksum cancellation", async (t) => {
    const held = deferred();
    let reading = false;
    const fetchResult = {
      ok: true,
      text() {
        reading = true;
        return held.promise;
      },
    };
    t.mock.method(global, "fetch", async () => fetchResult);
    const storagePath = path.join(lumine.getConfigDirPath(), "unused-sdk-stage");
    const exists = fs.existsSync.bind(fs);
    t.mock.method(
      fs,
      "existsSync",
      (target) => String(target).endsWith("analysis_server.dart.snapshot") || exists(target),
    );
    const probeRuntimeResult = { version };
    t.mock.method(server, "probeRuntime", async () => probeRuntimeResult);
    const api = {
      signal: controller.signal,
      setServerInstallationStatus() {},
      downloadFile: mock.fn(async () => {}),
      makeFileExecutable: mock.fn(async () => {}),
    };
    const pending = server.installServer({ storagePath, version, api });
    await conditionPromise(() => reading);
    controller.abort(new Error("cancelled checksum"));
    held.resolve("a".repeat(64));
    await assert.rejects(pending, { message: "cancelled checksum" });
    assert.equal(api.downloadFile.mock.callCount(), 0);
    assert.equal(api.makeFileExecutable.mock.callCount(), 0);
    assert.equal(server.probeRuntime.mock.callCount(), 0);
  });

  for (const mode of ["caller cancellation", "adapter withdrawal"]) {
    it(`cancels the real managed-server lookup transport on ${mode}`, async (t) => {
      await lumine.packages.deactivatePackage("ide-dart");
      const ide = (await lumine.packages.activatePackage("ide")).mainModule;
      await lumine.packages.activatePackage("ide-dart");
      const managed = ide.ensureManagedServers();
      const held = deferred();
      let signal;
      t.mock.method(global, "fetch", (_url, options) => {
        signal = options.signal;
        return held.promise;
      });
      const pending = managed.latestVersion(managed.adapterFor("ide-dart"), {
        force: true,
        signal: controller.signal,
      });
      await conditionPromise(() => signal);
      if (mode === "caller cancellation") controller.abort();
      else await lumine.packages.deactivatePackage("ide-dart");
      await assert.rejects(pending);
      assert.equal(signal.aborted, true);
      held.resolve(response(JSON.stringify({ version })));
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      assert.equal(managed.latest.has("ide-dart"), false);
    });
  }
});
