const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { findOnPath } = require("../../spec/helpers/server-resolution"),
  {
    createProject,
    prepareProject,
    removeProject,
    position,
  } = require("../../spec/helpers/project");
const until = async (check, label) => {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};
describe("ide-dart actual editor integration", () => {
  let runtime, fixture, editor, paths, service;
  before(async () => {
    runtime = process.env.DART_PATH || (await findOnPath("dart"));
  });
  beforeEach(
    async () => {
      if (!runtime) return;

      fixture = createProject();
      paths = lumine.project.getPaths();
      await prepareProject(fixture, runtime);
      lumine.config.set("ide-dart.serverPath", runtime);
      for (const name of ["language-dart", "ide", "ide-dart"])
        await lumine.packages.activatePackage(name);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      lumine.project.setPaths([fixture.rootPath]);
      editor = await lumine.workspace.open(fixture.filePath);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.dart"));
    },
    { timeout: 120000 },
  );
  afterEach(
    async () => {
      if (!fixture) return;
      editor?.destroy();
      for (const name of ["ide-dart", "ide", "language-dart"])
        await lumine.packages.deactivatePackage(name);
      for (const key of ["serverPath", "features.format"]) lumine.config.unset(`ide-dart.${key}`);
      lumine.project.setPaths(paths);
      await lumine.fileWatchClient.settlePendingTeardown();
      removeProject(fixture.rootPath);
    },
    { timeout: 30000 },
  );
  const sessionFor = async () => {
    const session = await until(
      async () =>
        (await service.activeSessionsForEditor(editor)).find(
          ({ adapter }) => adapter.id === "ide-dart",
        ),
      "Dart session",
    );
    await until(async () => {
      const hover = await session.request("textDocument/hover", {
        textDocument: { uri: fixture.uri },
        position: position(fixture.text, "add(1,2)", 1),
      });
      return JSON.stringify(hover).includes("Add two values");
    }, "Dart project analysis before editor requests");
    return session;
  };
  it(
    "auto-registers, honors dynamic capabilities and routes completion and formatting switches",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The Dart SDK is not available.");
      const session = await sessionFor(),
        main = lumine.packages.getActivePackage("ide").mainModule;
      assert.equal(
        service.adaptersForEditor(editor).filter(({ id }) => id === "ide-dart").length,
        1,
      );
      assert.equal(session.supports("textDocument/codeLens", editor), false);
      await until(
        () => session.supports("textDocument/completion", editor),
        "Dart dynamic completion capability",
      );
      const p = position(fixture.text, "add(1,2)", 2),
        suggestions = await main.provideAutocomplete().getSuggestions({
          editor,
          bufferPosition: new (require("lumine").Point)(p.line, p.character),
          prefix: "ad",
          activatedManually: true,
        });
      assert.equal(
        suggestions.some((item) =>
          (item.displayText || item.text || item.snippet || "").startsWith("add"),
        ),
        true,
      );
      const formatter = main.provideCodeFormatFile();
      assert.ok((await formatter.formatEntireFile(editor)).length > 0);
      lumine.config.set("ide-dart.features.format", false);
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/formatting", "format"),
        null,
      );
      assert.equal(await formatter.formatEntireFile(editor), null);
    },
  );
  it(
    "stops unloaded generations and reacquires the current module and server",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The Dart SDK is not available.");
      const previous = await sessionFor(),
        old = lumine.packages.getActivePackage("ide-dart"),
        oldMain = old.mainModule,
        packagePath = old.path;
      await lumine.packages.deactivatePackage("ide-dart");
      await until(() => previous.state === "stopped", "Dart teardown");
      await lumine.packages.unloadPackage("ide-dart");
      await lumine.packages.loadPackage(packagePath);
      assert.notEqual((await lumine.packages.activatePackage("ide-dart")).mainModule, oldMain);
      const renewed = await sessionFor();
      assert.notEqual(renewed, previous);
      const hover = await until(
        () =>
          renewed.request("textDocument/hover", {
            textDocument: { uri: fixture.uri },
            position: position(fixture.text, "add(1,2)", 1),
          }),
        "reloaded Dart hover",
      );
      assert.ok(JSON.stringify(hover).includes("Add two values"));
    },
  );
  it(
    "applies actual Unicode rename edits to the open buffer and a closed file",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The Dart SDK is not available.");
      const session = await sessionFor();
      await until(
        () => session.supports("textDocument/rename", editor),
        "Dart dynamic rename capability",
      );
      const rename = await session.request("textDocument/rename", {
        textDocument: { uri: fixture.uri },
        position: position(fixture.text, "add(4, 5)", 1),
        newName: "sumValues",
      });
      assert.equal(await service.applyWorkspaceEdit(rename, "Rename Dart function", session), true);
      assert.ok(editor.getText().includes("var unicode = '😀'; var result = sumValues(4, 5)"));
      const linked = await lumine.workspace.open(fixture.linkedPath);
      assert.ok(linked.getText().includes("return sumValues(9, 1)"));
      linked.destroy();
    },
  );
});
