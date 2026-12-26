const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { holdBody, verifyMetadataCancellation } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "metadata-requests"),
);

describe("Dart metadata request lifetime", () => {
  let server, controller;
  const version = "3.13.5";
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-dart");
    server = require("../../lib/server");
    controller = new AbortController();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-dart");
    await lumine.packages.deactivatePackage("ide");
  });

  verifyMetadataCancellation({
    packageName: "ide-dart",
    lookup: (signal) => server.latestServerVersion({ signal }),
    reader: "text",
    body: JSON.stringify({ version }),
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
    const held = holdBody("text");
    t.mock.method(global, "fetch", async () => held.response);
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
    await held.reading;
    controller.abort(new Error("cancelled checksum"));
    held.resolve("a".repeat(64));
    await assert.rejects(pending, { message: "cancelled checksum" });
    assert.equal(api.downloadFile.mock.callCount(), 0);
    assert.equal(api.makeFileExecutable.mock.callCount(), 0);
    assert.equal(server.probeRuntime.mock.callCount(), 0);
  });
});
