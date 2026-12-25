// Documentation check (docs/README.md "文档规则"; run by `npm run check:quick`).
//
//   node tools/check-docs.mjs
//
// For every Markdown file git tracks or would track (docs/, AGENTS.md files,
// package READMEs; node_modules and .local excluded by .gitignore):
//   - docs/** must declare state inline or via docs/README.md for imported research;
//   - `current` docs: `verifies` is parsed in both shapes
//       verifies:            verifies:
//         files:               - path
//           - path
//         symbols:
//           - path#Symbol
//     every `files` entry must be an existing FILE (directories are rejected:
//     they verify nothing); every `symbols` entry must name a symbol that
//     appears in that file; this is a text check, not symbol resolution;
//   - every non-history file: relative Markdown links must resolve;
// docs/history/ is frozen and only checked for its `state`. Superseded ADRs and
// docs/architecture/history-summary.md stay in place with `state: history`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { checkCoreGovernance } from "./core-reset.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const t0 = Date.now();
const files = [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.md"], {
  cwd: root,
  encoding: "utf8"
})
  .split("\0")
  .filter(Boolean))].filter((file) => existsSync(resolve(root, file)) && (
    !file.startsWith(".agents/") ||
    (file.startsWith(".agents/skills/eengine-") || file.startsWith(".agents/skills/writing-technical-design/")) &&
      !file.includes("/references/upstream/")
  ));
const problems = [];
const report = (file, message) => problems.push(`${file}: ${message}`);
const docIndex = "docs/README.md";
const researchSources = new Map();

function verifiesLists(file, value) {
  if (value === undefined) return { files: [], symbols: [] };
  const mapping = Array.isArray(value) ? { files: value } : value;
  const lists = { files: [], symbols: [] };
  if (!mapping || typeof mapping !== "object" || Object.keys(mapping).some((key) => !Object.hasOwn(lists, key))) {
    report(file, "`verifies` must be a file list or a mapping of `files` and `symbols`");
    return lists;
  }
  for (const key of Object.keys(lists)) {
    if (!Object.hasOwn(mapping, key)) continue;
    if (!Array.isArray(mapping[key]) || mapping[key].some((entry) => typeof entry !== "string" || !entry.trim())) {
      report(file, `verifies.${key} must be a list of nonempty strings`);
    } else lists[key] = mapping[key];
  }
  if (!lists.files.length && !lists.symbols.length) report(file, "`verifies` is present but lists nothing");
  return lists;
}

const isFile = (path) => existsSync(path) && statSync(path).isFile();

function registerResearchSources(sources) {
  if (sources === undefined) return;
  if (!sources || typeof sources !== "object" || Array.isArray(sources)) {
    report(docIndex, "researchSources must map original filenames to metadata");
    return;
  }
  for (const [name, metadata] of Object.entries(sources)) {
    const file = `docs/research/${name}`;
    if (!/^[^/\\]+\.md$/.test(name) || name === "README.md" || !files.includes(file)) {
      report(docIndex, `invalid or missing research source: ${name}`);
      continue;
    }
    researchSources.set(file, metadata);
  }
}

function researchLink(target) {
  const local = /^[a-z]:[\\/]/i.test(target);
  if (!local) return target;
  const path = target.replaceAll("\\", "/").replace(/:\d+(?::\d+)?$/, "");
  const suffix = path.match(/\/(docs|engine\/src|tools|validation|examples)\/(.+)$/);
  if (!suffix || /(?:^|\/)\.\.(?:\/|$)|%2e/i.test(path)) return null;
  return `../../${suffix[1]}/${suffix[2]}`;
}

let checkedLinks = 0;
let checkedVerifies = 0;
const orderedFiles = files.includes(docIndex) ? [docIndex, ...files.filter((file) => file !== docIndex)] : files;
for (const file of orderedFiles) {
  const text = readFileSync(resolve(root, file), "utf8");
  const isDoc = file.startsWith("docs/");
  const isHistory = file.startsWith("docs/history/");
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  let meta;
  if (header && isDoc) {
    try {
      meta = isHistory ? { state: /^state:\s*(\S+)\s*$/m.exec(header[1])?.[1] } : parse(header[1]);
    } catch {
      report(file, "invalid YAML frontmatter");
      continue;
    }
  }
  if (file === docIndex) registerResearchSources(meta?.researchSources);
  if (!header && !/^---\r?\n/.test(text) && researchSources.has(file)) meta = researchSources.get(file);
  if (isDoc) {
    if (!meta || (meta.state !== "current" && meta.state !== "history")) {
      report(file, "frontmatter must declare `state: current` or `state: history`");
    } else if (isHistory && meta.state !== "history") {
      report(file, "documents under docs/history/ must declare `state: history`");
    }
    if (meta?.state === "current") {
      const verifies = verifiesLists(file, meta.verifies);
      for (const entry of verifies.files) {
        checkedVerifies++;
        const path = resolve(root, entry);
        if (!existsSync(path)) report(file, `verifies.files entry does not exist: ${entry}`);
        else if (!isFile(path)) report(file, `verifies.files entry is a directory (list concrete files): ${entry}`);
      }
      for (const entry of verifies.symbols) {
        checkedVerifies++;
        const [path, symbol, extra] = entry.split("#");
        if (!path || !symbol || extra !== undefined) { report(file, `verifies.symbols entry must be path#Symbol: ${entry}`); continue; }
        const target = resolve(root, path);
        if (!isFile(target)) report(file, `verifies.symbols file does not exist: ${path}`);
        else if (!new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(readFileSync(target, "utf8"))) {
          report(file, `verifies.symbols symbol not found in ${path}: ${symbol}`);
        }
      }
    }
  }
  if (isHistory) continue;
  // Strip fenced code blocks and inline code: paths there are examples, not links.
  const body = text.slice(header?.[0].length ?? 0).replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  for (const match of body.matchAll(/\]\((?:<([^>\r\n]+)>|([^)\s]+))\)/g)) {
    const link = match[1] ?? match[2];
    const raw = link.split("#")[0];
    const target = researchSources.has(file) ? researchLink(raw) : raw;
    if (target === null) {
      report(file, `unresolved research link: ${raw}`);
      continue;
    }
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue;
    checkedLinks++;
    let decoded;
    try {
      decoded = decodeURI(target);
    } catch {
      report(file, `invalid link encoding: ${link}`);
      continue;
    }
    if (!existsSync(resolve(root, dirname(file), decoded))) report(file, `broken link: ${link}`);
  }
}

// The active core reset plan is also part of the existing documentation gate.
// This is read-only governance integrity, never a rendering/acceptance claim.
const core = checkCoreGovernance(root);
for (const problem of core.errors) report("core-reset", problem);
console.log(`Core Reset: ${core.state}; rendering acceptance ${core.renderingAcceptance}; core docs ${core.coreDocumentBytes} bytes`);
for (const missing of core.unverified) console.log(`UNVERIFIED local evidence: ${missing}`);
for (const problem of problems) console.log(`FAIL  ${problem}`);
console.log(
  `${problems.length ? "FAIL" : "PASS"}  docs        ${((Date.now() - t0) / 1000).toFixed(1)} s ` +
    `(${files.length} files, ${checkedLinks} links, ${checkedVerifies} verifies${problems.length ? `, ${problems.length} problems` : ""})`
);
process.exitCode = problems.length ? 1 : 0;
