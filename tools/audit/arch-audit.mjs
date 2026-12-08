#!/usr/bin/env node
/**
 * EEngine Layer 5 Architecture Boundary & Dead Code Audit (`dependency-cruiser` + `knip`).
 *
 * Enforces AGENTS.md architectural invariants statically on `engine/src`:
 *   1. Zero circular dependencies (`no-circular`)
 *   2. Loaders do NOT own or import long-lived renderer passes/pipelines (`loader-no-renderer-ownership`)
 *   3. FrameGraph stays pure (does NOT import `render/pipeline` or `scene`)
 *   4. Shaders stay pure (do NOT import `render/pipeline` or `loaders`)
 *   5. No imports from retired `docs/history`
 *   6. Dead file / dead export detection via `knip`
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadToolchainManifest, REPO_ROOT } from "./toolchain-paths.mjs";

function parseArgs(argv) {
  const opts = {
    outDir: path.join(REPO_ROOT, ".local", "validation", "audit-arch")
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") opts.outDir = path.resolve(argv[++i]);
  }
  return opts;
}

function buildDepCruiseConfig(configPath) {
  const config = `module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "AGENTS.md: No circular module dependencies inside engine/src.",
      from: { path: "^src/" },
      to: { circular: true }
    },
    {
      name: "loader-no-renderer-ownership",
      severity: "error",
      comment: "AGENTS.md: Loader must not own long-term GPU resources or depend on Renderer/passes.",
      from: { path: "^src/loaders/" },
      to: { path: "^src/render/(pipeline|gi|reflections|ao|vsm|passes)/" }
    },
    {
      name: "framegraph-pure",
      severity: "error",
      comment: "AGENTS.md: FrameGraph orchestrates macro dependencies/lifetimes without importing Renderer or Scene.",
      from: { path: "^src/framegraph/" },
      to: { path: "^src/(render/pipeline|scene|loaders)/" }
    },
    {
      name: "shaders-no-renderer-or-loader",
      severity: "error",
      comment: "Shader modules must remain pure WGSL/ABI generators without importing Renderer or Loaders.",
      from: { path: "^src/shaders/" },
      to: { path: "^src/(render/pipeline|loaders)/" }
    },
    {
      name: "no-retired-history-imports",
      severity: "error",
      comment: "AGENTS.md: Retired chains must never be imported.",
      from: { path: "^src/" },
      to: { path: "docs/history" }
    }
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"]
    }
  }
};
`;
  fs.writeFileSync(configPath, config, "utf8");
}

function runDepCruise(manifest, tmpConfigPath) {
  const binScript = path.join(manifest.archAudit.dir, "node_modules", "dependency-cruiser", "bin", "dependency-cruiser.mjs");
  const run = spawnSync(
    process.execPath,
    [binScript, "src", "--config", tmpConfigPath, "--output-type", "json"],
    {
      cwd: path.join(REPO_ROOT, "engine"),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000
    }
  );
  let parsed = null;
  try {
    parsed = JSON.parse(run.stdout || "{}");
  } catch {
    return {
      ok: false,
      error: `Failed to parse dependency-cruiser JSON (exit=${run.status}): ${(run.stderr || run.stdout || "").slice(0, 800)}`
    };
  }
  const violations = parsed.summary?.violations ?? [];
  const byRule = {};
  for (const v of violations) {
    const r = v.rule?.name || "unknown";
    if (!byRule[r]) byRule[r] = [];
    byRule[r].push({
      from: v.from,
      to: v.to,
      cycle: v.cycle ? v.cycle.map((c) => (typeof c === "string" ? c : c.name)) : undefined
    });
  }
  return {
    ok: violations.length === 0,
    totalModulesCruised: parsed.summary?.totalCruised ?? 0,
    totalDependenciesCruised: parsed.summary?.totalDependenciesCruised ?? 0,
    errorCount: parsed.summary?.error ?? 0,
    warnCount: parsed.summary?.warn ?? 0,
    violationCount: violations.length,
    byRuleCount: Object.fromEntries(Object.entries(byRule).map(([k, v]) => [k, v.length])),
    sampleViolations: Object.fromEntries(Object.entries(byRule).map(([k, v]) => [k, v.slice(0, 15)]))
  };
}

function runKnip(manifest) {
  const binScript = path.join(manifest.archAudit.dir, "node_modules", "knip", "bin", "knip.js");
  const knipCfgPath = path.join(REPO_ROOT, ".local", "tools", "arch-audit", "knip-engine.json");
  fs.writeFileSync(
    knipCfgPath,
    JSON.stringify(
      {
        entry: ["src/index.ts", "src/devtools/AgentBridge.ts"],
        project: ["src/**/*.ts"]
      },
      null,
      2
    ),
    "utf8"
  );
  const run = spawnSync(
    process.execPath,
    [binScript, "--config", knipCfgPath, "--reporter", "json", "--no-exit-code"],
    {
      cwd: path.join(REPO_ROOT, "engine"),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000
    }
  );
  let parsed = null;
  try {
    parsed = JSON.parse(run.stdout || "{}");
  } catch {
    return {
      ok: false,
      error: `Failed to parse knip JSON (exit=${run.status}): ${(run.stderr || run.stdout || "").slice(0, 800)}`
    };
  }
  const unusedFiles = parsed.files ?? [];
  const issues = parsed.issues ?? [];
  let unusedExports = 0;
  let unusedTypes = 0;
  const topFilesWithUnusedExports = [];
  for (const issue of issues) {
    const expCnt = (issue.exports || []).length;
    const typeCnt = (issue.types || []).length;
    unusedExports += expCnt;
    unusedTypes += typeCnt;
    if (expCnt + typeCnt > 0) {
      topFilesWithUnusedExports.push({
        file: issue.file,
        unusedExports: expCnt,
        unusedTypes: typeCnt,
        sampleSymbols: [...(issue.exports || []), ...(issue.types || [])].slice(0, 6).map((x) => x.name)
      });
    }
  }
  topFilesWithUnusedExports.sort((a, b) => (b.unusedExports + b.unusedTypes) - (a.unusedExports + a.unusedTypes));
  return {
    ok: true,
    unusedFileCount: unusedFiles.length,
    unusedFiles: unusedFiles.slice(0, 40),
    unusedExportCount: unusedExports,
    unusedTypeCount: unusedTypes,
    topUnusedExportFiles: topFilesWithUnusedExports.slice(0, 20)
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const manifest = loadToolchainManifest();
  const cfgPath = path.join(REPO_ROOT, ".local", "tools", "arch-audit", "depcruise-engine.cjs");
  buildDepCruiseConfig(cfgPath);

  const depCruise = runDepCruise(manifest, cfgPath);
  const knip = runKnip(manifest);

  const report = {
    auditedAt: new Date().toISOString(),
    dependencyCruiser: depCruise,
    knip
  };
  const outPath = path.join(opts.outDir, "arch-audit-report.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({
    reportPath: outPath,
    depCruiseSummary: {
      ok: depCruise.ok,
      modules: depCruise.totalModulesCruised,
      violations: depCruise.violationCount,
      byRule: depCruise.byRuleCount
    },
    knipSummary: {
      unusedFiles: knip.unusedFileCount,
      unusedExports: knip.unusedExportCount,
      unusedTypes: knip.unusedTypeCount
    }
  }, null, 2));
}

main();
