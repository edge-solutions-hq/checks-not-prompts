import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const cli = new URL("../bin/checks-not-prompts.mjs", import.meta.url).pathname;
const { jobs } = parse(readFileSync(new URL("../.github/workflows/checks.yml", import.meta.url), "utf8"));
const block = Array.from({ length: 12 }, (_, i) => `export function step${i}(a, b) {\n  const total = a * ${i} + b;\n  return total > ${i} ? total : -total;\n}`).join("\n");
const marker = "value = 1  # noqa\n";
const CHECKS = ["ignore-markers", "copies", "frozen"];

function mergedPullRequest(ownFiles, { updated = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cnp-merge-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8" }).trim();
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    git("add", ".");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "migrations"));
  const oldBase = commit({
    "checks-not-prompts.json": JSON.stringify({ frozen: ["migrations/"], copies: { src: { paths: ["src"], options: [] } } }),
    "src/a.js": block,
    "migrations/1.sql": "create table users ();\n",
    "migrations/2.sql": "create table teams ();\n"
  });
  git("checkout", "-qb", "pr");
  const own = commit(ownFiles);
  git("checkout", "-q", "main");
  commit({ "src/merged.js": block, "merged.py": marker, "migrations/1.sql": "create table people ();\n" });
  if (updated) {
    git("checkout", "-q", "pr");
    git("merge", "-q", "--no-edit", "main");
  }
  const head = git("rev-parse", "pr");
  git("checkout", "-q", "--detach", "main");
  git("merge", "-q", "--no-ff", "--no-edit", "pr");
  const filled = (text) => text.replaceAll("${{ github.event.pull_request.base.sha }}", oldBase).replaceAll("${{ github.event.pull_request.head.sha }}", head);
  return { root, git, own, head, filled };
}

function runStep({ root, filled }, check) {
  const { run } = jobs.checks.steps.find((step) => step.run?.includes(`" ${check}`));
  return spawnSync("sh", ["-c", filled(run).replace(/^npx -y "[^"]*"/, `node "${cli}"`)], { cwd: root, encoding: "utf8" });
}

test("what others merged after the pull request began is not blamed on it", () => {
  const pullRequest = mergedPullRequest({ "own.txt": "own\n" });
  const blamed = CHECKS.map((check) => runStep(pullRequest, check)).filter(({ status }) => status !== 0);
  assert.deepEqual(blamed.map(({ stderr }) => stderr), []);
});

test("what the pull request adds itself still fails, and only that", () => {
  const pullRequest = mergedPullRequest({ "src/own.js": block, "own.py": marker, "migrations/2.sql": "create table groups ();\n" });
  for (const [check, own, merged] of [
    ["ignore-markers", /own\.py:1/, /merged\.py/],
    ["copies", /src\/own\.js/, /^ *src\/a\.js\S* copies src\/merged\.js/m],
    ["frozen", /migrations\/2\.sql/, /migrations\/1\.sql/]
  ]) {
    const { status, stderr } = runStep(pullRequest, check);
    assert.equal(status, 1, check);
    assert.match(stderr, own);
    assert.doesNotMatch(stderr, merged);
  }
});

test("the secrets scan reads the pull request's commits, not those it took from main", () => {
  const { git, own, head, filled } = mergedPullRequest({ "own.txt": "own\n" }, { updated: true });
  const { run } = jobs.gitleaks.steps.find((step) => step.run?.includes("--log-opts"));
  const range = filled(run).match(/--log-opts="([^"]*)"/)[1];
  assert.deepEqual(git("rev-list", range).split("\n").sort(), [own, head].sort());
});
