// Documentation check (docs/README.md "文档规则"; run by `npm run check:quick`).
//
//   node tools/check-docs.mjs
//
// For every Markdown file git tracks or would track (docs/, AGENTS.md files,
// package READMEs; node_modules and .local excluded by .gitignore):
//   - docs/** must declare frontmatter `state: current` or `state: history`;
//   - `current` docs: `verifies` is parsed in both shapes
//       verifies:            verifies:
//         files:               - path
//           - path
//         symbols:
//           - path#Symbol
//     every `files` entry must be an existing FILE (directories are rejected:
//     they verify nothing); every `symbols` entry must name a symbol that
//     appears in that file;
//   - every non-history file: relative Markdown links must resolve;
//   - version facts (VERSION_FACTS below): any `current` doc stating a version
//     must state the value the source constant holds.
// docs/history/ is frozen and only checked for its `state`. Superseded ADRs and
// docs/architecture/history-summary.md stay in place with `state: history`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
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

// A version fact: `doc` regex captures the number a document states, `source`
// regex captures the number the code holds. Mismatch in a current doc fails.
const VERSION_FACTS = [
  {
    name: "Web cooker ABI",
    doc: /WebABI(\d+)/g,
    file: "engine/src/assets/web-cook/wasm/WebGeometryCookerAbi.ts",
    source: /WEB_GEOMETRY_COOKER_ABI_VERSION\s*=\s*(\d+)/
  },
  {
    name: "OEGPACK runtime container",
    doc: /`OEGPACK(\d+) G\d+ Query\d+/g,
    file: "engine/tools/build-native-cooker.mjs",
    source: /profile:\s*"OEGPACK(\d+) /
  },
  {
    name: "Native cooker WebABI profile",
    doc: null,
    file: "engine/tools/build-native-cooker.mjs",
    source: /profile:\s*"OEGPACK\d+ G\d+ Query\d+ WebABI(\d+)/,
    equals: "Web cooker ABI"
  }
];
const factValues = new Map();
for (const fact of VERSION_FACTS) {
  const path = resolve(root, fact.file);
  const value = existsSync(path) ? fact.source.exec(readFileSync(path, "utf8"))?.[1] : undefined;
  if (value === undefined) report(fact.file, `version fact "${fact.name}": source constant not found`);
  else factValues.set(fact.name, value);
}
for (const fact of VERSION_FACTS) {
  if (!fact.equals) continue;
  const a = factValues.get(fact.name);
  const b = factValues.get(fact.equals);
  if (a !== undefined && b !== undefined && a !== b) {
    report(fact.file, `version fact "${fact.name}" = ${a} but "${fact.equals}" = ${b}`);
  }
}

function listUnder(lines, start, indent) {
  const items = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const lead = line.length - line.trimStart().length;
    if (lead < indent) break;
    const entry = /^\s*-\s+(.+?)\s*$/.exec(line)?.[1];
    if (entry) items.push(entry.replace(/^["']|["']$/g, ""));
    else break;
  }
  return items;
}

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  const state = /^state:\s*(\S+)\s*$/m.exec(match[1])?.[1] ?? null;
  const verifies = { files: [], symbols: [], present: false };
  const at = lines.findIndex((line) => /^verifies:\s*$/.test(line));
  if (at >= 0) {
    verifies.present = true;
    const next = lines[at + 1] ?? "";
    if (/^\s+-\s+/.test(next)) {
      // Flat shape: `verifies:` followed directly by a list means files.
      verifies.files = listUnder(lines, at + 1, 1);
    } else {
      for (let i = at + 1; i < lines.length; i++) {
        const key = /^(\s+)(files|symbols):\s*$/.exec(lines[i]);
        if (!key) {
          if (/^\S/.test(lines[i])) break;
          continue;
        }
        verifies[key[2]] = listUnder(lines, i + 1, key[1].length + 1);
      }
    }
  }
  return { state, verifies, length: match[0].length };
}

const isFile = (path) => existsSync(path) && statSync(path).isFile();

let checkedLinks = 0;
let checkedVerifies = 0;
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
      if (meta.verifies.present && !meta.verifies.files.length && !meta.verifies.symbols.length) {
        report(file, "`verifies` is present but lists nothing");
      }
      for (const entry of meta.verifies.files) {
        checkedVerifies++;
        const path = resolve(root, entry);
        if (!existsSync(path)) report(file, `verifies.files entry does not exist: ${entry}`);
        else if (!isFile(path)) report(file, `verifies.files entry is a directory (list concrete files): ${entry}`);
      }
      for (const entry of meta.verifies.symbols) {
        checkedVerifies++;
        const [path, symbol] = entry.split("#");
        if (!symbol) { report(file, `verifies.symbols entry must be path#Symbol: ${entry}`); continue; }
        const target = resolve(root, path);
        if (!isFile(target)) report(file, `verifies.symbols file does not exist: ${path}`);
        else if (!new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(readFileSync(target, "utf8"))) {
          report(file, `verifies.symbols symbol not found in ${path}: ${symbol}`);
        }
      }
    }
  }
  if (isHistory || (isDoc && meta?.state === "history")) {
    if (isHistory) continue;
  } else {
    for (const fact of VERSION_FACTS) {
      const expected = factValues.get(fact.name);
      if (!fact.doc || expected === undefined) continue;
      for (const m of text.matchAll(fact.doc)) {
        if (m[1] !== expected) {
          const line = text.slice(0, m.index).split("\n").length;
          report(`${file}:${line}`, `states ${fact.name} ${m[1]}, source holds ${expected} (${fact.file})`);
        }
      }
    }
  }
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
    `(${files.length} files, ${checkedLinks} links, ${checkedVerifies} verifies${problems.length ? `, ${problems.length} problems` : ""})`
);
process.exitCode = problems.length ? 1 : 0;
