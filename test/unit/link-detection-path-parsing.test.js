const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { detectLinks, fallbackPathMatchers } = require("../../lib/link-detection/path-parsing");

describe("detectLinks", () => {
  it("detects a simple absolute unix path", () => {
    let results = detectLinks("/foo/bar/baz.js", false);
    assert.equal(results.length, 1);
    assert.equal(results[0].path.text, "/foo/bar/baz.js");
    assert.equal(results[0].path.index, 0);
  });

  it("detects a relative path with a leading ./", () => {
    let results = detectLinks("run ./scripts/build.sh now", false);
    let paths = results.map((r) => r.path.text);
    assert.ok(paths.includes("./scripts/build.sh"));
  });

  it("detects a ~-relative path", () => {
    let results = detectLinks("edit ~/notes/todo.md please", false);
    let paths = results.map((r) => r.path.text);
    assert.ok(paths.includes("~/notes/todo.md"));
  });

  it("detects a path embedded in a sentence with a :line:col suffix", () => {
    let results = detectLinks("Error at /foo/bar.js:10:5 during build", false);
    assert.ok(results.length > 0);
    let withSuffix = results.find((r) => r.suffix);
    assert.ok(withSuffix);
    assert.equal(withSuffix.path.text, "/foo/bar.js");
    assert.equal(withSuffix.suffix.row, 10);
    assert.equal(withSuffix.suffix.col, 5);
  });

  it("does not include the suffix text in the path", () => {
    let results = detectLinks("/foo/bar.js:10:5", false);
    let withSuffix = results.find((r) => r.suffix);
    assert.equal(withSuffix.path.text, "/foo/bar.js");
  });

  it("detects windows-style paths when forWindows is true", () => {
    let results = detectLinks("C:\\Users\\andrew\\file.txt", true);
    let paths = results.map((r) => r.path.text);
    assert.ok(paths.includes("C:\\Users\\andrew\\file.txt"));
  });

  it("does not treat a plain word as a path", () => {
    let results = detectLinks("hello world", false);
    assert.equal(results.length, 0);
  });

  it("merges suffix and non-suffix candidates without duplicating overlapping ranges", () => {
    let results = detectLinks("/foo/bar.js:10:5", false);
    // The suffix-aware pass and the no-suffix pass would both notice
    // `/foo/bar.js` here; only the (more informative) suffix version should
    // survive at that position.
    let atStart = results.filter((r) => r.path.index === 0);
    assert.equal(atStart.length, 1);
    assert.ok(atStart[0].suffix);
  });
});

describe("fallbackPathMatchers", () => {
  function firstMatch(line) {
    for (let matcher of fallbackPathMatchers) {
      let match = line.match(matcher);
      if (match?.groups?.path) return match.groups;
    }
    return undefined;
  }

  it("matches a Python-style traceback line", () => {
    let groups = firstMatch('  File "/home/andrew/app/main.py", line 42');
    assert.equal(groups.path, "/home/andrew/app/main.py");
    assert.equal(groups.line, "42");
  });

  it("matches a compiler-style path with (line,col)", () => {
    let groups = firstMatch("C:\\foo\\bar baz.cpp(339,12): error C2065");
    assert.equal(groups.path, "C:\\foo\\bar baz.cpp");
    assert.equal(groups.line, "339");
    assert.equal(groups.col, "12");
  });

  it("matches a clang-style path:line: (single-number form)", () => {
    let groups = firstMatch("/foo/bar baz.c:339: error: expected ;");
    assert.equal(groups.path, "/foo/bar baz.c");
    assert.equal(groups.line, "339");
  });

  it("matches a clang-style path:line:column suffix without swallowing the line", () => {
    let groups = firstMatch("/foo/bar baz.c:339:12: error: expected ;");
    assert.equal(groups.path, "/foo/bar baz.c");
    assert.equal(groups.line, "339");
    assert.equal(groups.col, "12");
  });

  it("matches a spaced path:line:column suffix at the end of a line", () => {
    let groups = firstMatch("/foo/bar baz.c:339:12");
    assert.equal(groups.path, "/foo/bar baz.c");
    assert.equal(groups.line, "339");
    assert.equal(groups.col, "12");
  });

  for (const filePath of ["/foo/bar baz.c", "C:\\foo\\bar baz.c"]) {
    it(`keeps the complete column before trailing prose for ${filePath}`, () => {
      const groups = firstMatch(`${filePath}:339:12  ordinary text`);

      assert.equal(groups.path, filePath);
      assert.equal(groups.line, "339");
      assert.equal(groups.col, "12");
      assert.equal(groups.link, `${filePath}:339:12`);
    });
  }

  it("falls back to treating the whole line as a path", () => {
    let groups = firstMatch("/some/path with spaces/file.txt");
    assert.equal(groups.path, "/some/path with spaces/file.txt");
  });
});
