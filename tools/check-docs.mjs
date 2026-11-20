// Documentation check (docs/README.md "文档规则"; run by `npm run check:quick`).
//
//   node tools/check-docs.mjs
//
// For every Markdown file git tracks or would track (docs/, AGENTS.md files,
// package READMEs; node_modules and .local excluded by .gitignore):
//   - docs/** must declare frontmatter `state: current` or `state: history`;
//   - `current` docs: every `verifies.files` entry must exist;
//   - every non-history file: relative Markdown links must resolve.
// docs/history/ is frozen and only checked for its `state`. Superseded ADRs and
// docs/architecture/history-summary.md stay in place with `state: history`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const t0 = Date.now();
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.md"], {
  cwd: root,
  encoding: "utf8"
})
  .split("\0")
  .filter(Boolean)
  // .agents/ holds vendored upstream skills; their links point into upstream trees.
  .filter((file) => !file.startsWith(".agents/") && existsSync(resolve(root, file)));
const problems = [];
const report = (file, message) => problems.push(`${file}: ${message}`);

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return null;
  const body = match[1];
  const state = /^state:\s*(\S+)\s*$/m.exec(body)?.[1] ?? null;
  const verifies = [];
  const block = /^verifies:\s*\r?\n\s+files:\s*\r?\n((?:\s+-\s+.+\r?\n?)+)/m.exec(body);
  if (block) for (const line of block[1].split(/\r?\n/)) {
    const entry = /^\s+-\s+(.+?)\s*$/.exec(line)?.[1];
    if (entry) verifies.push(entry);
  }
  return { state, verifies, length: match[0].length };
}

let checkedLinks = 0;
for (const file of files) {
  const text = readFileSync(resolve(root, file), "utf8");
  const isDoc = file.startsWith("docs/");
  const isHistory = file.startsWith("docs/history/");
  const meta = frontmatter(text);
  if (isDoc) {
    if (!meta || (meta.state !== "current" && meta.state !== "history")) {
      report(file, "frontmatter must declare `state: current` or `state: history`");
    } else if (isHistory && meta.state !== "history") {
      report(file, "documents under docs/history/ must declare `state: history`");
    }
    if (meta?.state === "current") {
      for (const entry of meta.verifies) {
        if (!existsSync(resolve(root, entry))) report(file, `verifies.files entry does not exist: ${entry}`);
      }
    }
  }
  if (isHistory) continue;
  // Strip fenced code blocks and inline code: paths there are examples, not links.
  const body = text.slice(meta?.length ?? 0).replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  for (const match of body.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1].split("#")[0];
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue;
    checkedLinks++;
    if (!existsSync(resolve(root, dirname(file), decodeURI(target)))) report(file, `broken link: ${match[1]}`);
  }
}

for (const problem of problems) console.log(`FAIL  ${problem}`);
console.log(
  `${problems.length ? "FAIL" : "PASS"}  docs        ${((Date.now() - t0) / 1000).toFixed(1)} s ` +
    `(${files.length} files, ${checkedLinks} links${problems.length ? `, ${problems.length} problems` : ""})`
);
process.exitCode = problems.length ? 1 : 0;
