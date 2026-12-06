import assert from "node:assert/strict";
import { test } from "node:test";
import { commentNumber, decorate, issueTitle, postsOnGithub, defaultFooter, defaultHeader, marker, markdownPath, parseDestinations, threadName } from "../dist/src/output.js";

test("no output means markdown on stdout", () => {
  assert.deepEqual(parseDestinations([]), [{ kind: "stdout" }]);
});

test("--json alone is the envelope on stdout", () => {
  assert.deepEqual(parseDestinations([], true), [{ kind: "json" }]);
});

test("the extension picks the format", () => {
  assert.deepEqual(parseDestinations(["report.md"]), [{ kind: "markdown", path: "report.md" }]);
  assert.deepEqual(parseDestinations(["run.json"]), [{ kind: "json", path: "run.json" }]);
});

test("a windows path is not a scheme", () => {
  assert.deepEqual(parseDestinations(["C:\\reports\\out.md"]), [
    { kind: "markdown", path: "C:\\reports\\out.md" },
  ]);
});

test("github targets", () => {
  for (const alias of ["gh:comment", "gh:pr-comment", "gh:pr"]) assert.deepEqual(parseDestinations([alias]), [{ kind: "gh" }]);
  assert.deepEqual(parseDestinations(["gh:comment#42"]), [{ kind: "gh", number: 42 }]);
  assert.deepEqual(parseDestinations(["gh:pr#123"]), [{ kind: "gh", number: 123 }]);
  assert.deepEqual(parseDestinations(["gh:issue"]), [{ kind: "gh-issue" }]);
  assert.match(parseDestinations(["gh:comment#"]), /gh:comment#123/);
  assert.match(parseDestinations(["gh:whatever"]), /gh:issue/);
});

test("commentNumber and postsOnGithub", () => {
  assert.equal(commentNumber(parseDestinations(["gh:comment#7"])), 7);
  assert.equal(commentNumber(parseDestinations(["gh:issue"])), undefined);
  assert.equal(postsOnGithub(parseDestinations(["gh:issue", "report.md"])), true);
  assert.equal(postsOnGithub(parseDestinations(["report.md"])), false);
});

test("an issue is titled by the verdict's reason, else the report's first heading", () => {
  const report = `### <img src="logo.png"> Testeiya QA Agent\n\n---\n\n## Checkout breaks on coupons\n\nDetails.`;
  assert.equal(issueTitle({ reason: "Requirements failed: metrics are undefined", report }), "Requirements failed: metrics are undefined");
  assert.equal(issueTitle({ reason: null, report }), "Checkout breaks on coupons");
  assert.equal(issueTitle({ reason: null, report: "No heading." }), "Testeiya found issues");
});

test("only one markdown destination", () => {
  assert.match(parseDestinations(["a.md", "b.md"]), /only one markdown/);
});

test("markdownPath finds the file the agent writes", () => {
  const destinations = parseDestinations(["report.md", "run.json"], true);
  assert.equal(markdownPath(destinations), "report.md");
  assert.equal(markdownPath(parseDestinations([])), undefined);
});

const MARK = "<!-- testeiya -->";

test("a footer goes under the report, a header above it", () => {
  assert.equal(decorate("verdict\n"), "verdict\n");
  assert.equal(decorate("verdict\n", { footer: "> Reply with /testeiya" }), "verdict\n\n> Reply with /testeiya\n");
  assert.equal(decorate("verdict\n", { header: "## Testeiya" }), "## Testeiya\n\n---\n\nverdict\n");
  assert.equal(
    decorate("verdict\n", { header: "## Testeiya", footer: "> Reply" }),
    "## Testeiya\n\n---\n\nverdict\n\n> Reply\n"
  );
  assert.equal(decorate("verdict\n", { footer: "   ", header: "  " }), "verdict\n");
});

test("only a thread report carries the marker", () => {
  assert.equal(decorate("verdict\n", { session: "0198f2c1a3b4c" }), "verdict\n");
  assert.equal(
    decorate("verdict\n", { thread: "qa-review", session: "0198f2c1a3b4c" }),
    "<!-- testeiya thread=qa-review session=0198f2c1a3b4c -->\nverdict\n"
  );
});

test("the marker carries the thread, the commit and the session", () => {
  assert.equal(marker(), MARK);
  assert.equal(marker({ session: "0198f2c1a3b4c" }), "<!-- testeiya session=0198f2c1a3b4c -->");
  assert.equal(
    marker({ thread: "qa-review", commit: "700fbe1d", session: "0198f2c1a3b4c" }),
    "<!-- testeiya thread=qa-review commit=700fbe1d session=0198f2c1a3b4c -->"
  );
});

test("a marker the agent wrote is replaced, never doubled", () => {
  assert.equal(
    decorate(`${MARK}\nverdict\n`, { thread: "qa-review" }),
    "<!-- testeiya thread=qa-review -->\nverdict\n"
  );
  assert.equal(
    decorate("<!-- testeiya thread=stale -->\nverdict\n", { thread: "qa-review" }),
    "<!-- testeiya thread=qa-review -->\nverdict\n"
  );
  assert.equal(decorate(`${MARK}\nverdict\n`), "verdict\n");
});

test("a thread name is safe inside an html comment", () => {
  assert.equal(threadName(), "default");
  assert.equal(threadName("  "), "default");
  assert.equal(threadName("QA Review"), "qa-review");
  assert.equal(threadName("qa--review"), "qa-review");
  assert.equal(threadName("--qa!!review--"), "qa-review");
  assert.equal(threadName("build/pr-review"), "build/pr-review");
});

test("the report is signed by default", () => {
  const footer = defaultFooter("openrouter/anthropic/claude-sonnet-5");
  assert.match(footer, /Testeiya.*claude-sonnet-5/);
  assert.equal(decorate("verdict\n", { footer }), `verdict\n\n${footer}\n`);
});

test("a header and footer the agent already wrote are not added twice", () => {
  const header = defaultHeader();
  const footer = "> Reply with /testeiya";
  const written = `${MARK}\n\n${header}\n\n---\n\nverdict\n\n${footer}\n`;
  assert.equal(
    decorate(written, { thread: "qa", header, footer }),
    `<!-- testeiya thread=qa -->\n${header}\n\n---\n\nverdict\n\n${footer}\n`
  );
});
