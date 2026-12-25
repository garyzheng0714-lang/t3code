const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { decide, readWorkspace } = require("./ci-changes.cjs");

const repoRoot = path.resolve(__dirname, "../..");
const packages = readWorkspace();

function decideQuiet(files, full = false) {
  const originalError = console.error;
  const stderr = [];
  console.error = (...args) => {
    stderr.push(args.join(" "));
  };
  try {
    return { ...decide(files, packages, full), stderr };
  } finally {
    console.error = originalError;
  }
}

function readRootConfigBorrowers() {
  return packages.filter((pkg) => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, pkg.dir, "package.json"), "utf8"),
    );
    return (
      typeof manifest.scripts?.test === "string" && manifest.scripts.test.includes("vite.config.ts")
    );
  });
}

function extractRootViteRuntimeDeps() {
  const source = fs.readFileSync(path.join(repoRoot, "vite.config.ts"), "utf8");
  const topLevelTsImports = [
    ...source.matchAll(/^import\s+[\s\S]*?\s+from\s+"(\.\/[^"]+\.ts)";/gm),
  ].map((match) => match[1].slice(2));
  const setupBlock = source.match(/setupFiles:\s*\[([\s\S]*?)\],/);
  assert.ok(setupBlock, "Could not locate setupFiles array in root vite.config.ts");
  const setupFiles = [
    ...setupBlock[1].matchAll(/new URL\("\.\/([^"]+)", import\.meta\.url\)/g),
  ].map((match) => match[1]);
  return { topLevelTsImports, setupFiles };
}

test("packages/shared/src/testing/i18n.ts triggers all workspace test packages including root-config borrowers", () => {
  const result = decideQuiet(["packages/shared/src/testing/i18n.ts"]);
  const missedSharedlessBorrowers = [
    "@t3tools/contracts",
    "@t3tools/oxlint-plugin-t3code",
    "@t3tools/secret-provider-core",
    "@t3tools/task-cache",
    "effect-acp",
    "effect-codex-app-server",
  ];

  assert.equal(result.affected.length, packages.length);
  assert.equal(result.outputs.test, true);
  assert.equal(result.outputs.test_packages, "");
  assert.equal(result.outputs.test_server, true);
  assert.equal(result.outputs.test_web, true);
  assert.equal(result.outputs.build, true);
  assert.ok(
    result.stderr.some((line) =>
      line.includes("Runs everything: packages/shared/src/testing/i18n.ts"),
    ),
    `Expected Runs everything log for i18n.ts, got: ${result.stderr.join("; ")}`,
  );
  for (const name of missedSharedlessBorrowers) {
    assert.ok(result.affected.includes(name), `Expected ${name} to be affected by i18n.ts`);
  }
});

test("every global setupFile and runtime .ts helper imported by root vite.config.ts covers all root-config borrowers", () => {
  const borrowers = readRootConfigBorrowers();
  assert.ok(borrowers.length >= 6, "Expected workspace packages borrowing root vite.config.ts");

  const { topLevelTsImports, setupFiles } = extractRootViteRuntimeDeps();
  const rootRuntimeFiles = [...new Set([...setupFiles, ...topLevelTsImports])];
  assert.ok(rootRuntimeFiles.includes("packages/shared/src/testing/i18n.ts"));
  assert.ok(rootRuntimeFiles.includes("infra/task-cache/src/remoteCache.ts"));
  assert.ok(rootRuntimeFiles.includes("scripts/lib/cached-tests.ts"));
  assert.ok(rootRuntimeFiles.includes("scripts/lib/cli-test-files.ts"));

  const failures = [];
  for (const file of rootRuntimeFiles) {
    const result = decideQuiet([file]);
    const missed = borrowers
      .map((pkg) => pkg.name)
      .filter((name) => !result.affected.includes(name));
    if (
      missed.length > 0 ||
      result.outputs.test_packages !== "" ||
      !result.outputs.test_server ||
      !result.outputs.test_web
    ) {
      failures.push(
        `${file}: missed=${missed.length} (${missed.slice(0, 6).join(", ")}), test_packages_empty=${result.outputs.test_packages === ""}, test_server=${result.outputs.test_server}, test_web=${result.outputs.test_web}`,
      );
    }
  }
  assert.deepEqual(
    failures,
    [],
    `Root vite.config.ts runtime dependencies not covered by ci-changes.cjs:\n${failures.join("\n")}`,
  );
});

test("every package vite.config.ts cross-package setupFile covers its owning package", () => {
  const packageViteConfigs = [
    ["apps/desktop/vite.config.ts", "@t3tools/desktop"],
    ["apps/mobile/vite.config.ts", "@t3tools/mobile"],
    ["apps/mobile-nitro/vite.config.ts", "@t3tools/mobile-nitro"],
    ["apps/web/vite.config.ts", "@t3tools/web"],
    ["packages/client-runtime/vite.config.ts", "@t3tools/client-runtime"],
  ];

  for (const [configRel, packageName] of packageViteConfigs) {
    const source = fs.readFileSync(path.join(repoRoot, configRel), "utf8");
    const configDir = path.posix.dirname(configRel);
    const refs = [...source.matchAll(/"(\.\.\/[^"]*shared\/src\/testing\/[^"]+\.ts)"/g)].map(
      (match) => path.posix.normalize(path.posix.join(configDir, match[1])),
    );
    assert.ok(refs.length > 0, `Expected shared testing setupFiles in ${configRel}`);
    for (const ref of refs) {
      const result = decideQuiet([ref]);
      assert.ok(
        result.affected.includes(packageName),
        `${ref} (used by ${configRel}) did not cover ${packageName}`,
      );
    }
  }
});

test("scripts/test-cached.ts invoked by Test Server shards triggers test_server without running everything", () => {
  const ciWorkflow = fs.readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
  assert.match(
    ciWorkflow,
    /vp run test:cached\b/,
    "Expected ci.yml Test Server job to run vp run test:cached",
  );

  const rootManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const testCachedCmd = rootManifest.scripts?.["test:cached"];
  assert.equal(typeof testCachedCmd, "string", "Expected root package.json scripts['test:cached']");
  const match = testCachedCmd.match(/\b(scripts\/[^\s]+\.ts)\b/);
  assert.ok(match, `Could not extract script path from scripts['test:cached']: ${testCachedCmd}`);
  const testCachedPath = match[1];
  assert.equal(testCachedPath, "scripts/test-cached.ts");

  const result = decideQuiet([testCachedPath]);
  assert.equal(result.outputs.test_server, true);
  assert.equal(result.outputs.test, true);
  assert.equal(result.outputs.test_web, false);
  assert.equal(result.outputs.rust, false);
  assert.notEqual(result.outputs.test_packages, "");
  assert.ok(result.affected.includes("t3"));
  assert.ok(result.affected.includes("@t3tools/scripts"));

  const shardedHelperResult = decideQuiet(["scripts/lib/sharded-tests.ts"]);
  assert.equal(shardedHelperResult.outputs.test_server, true);
  assert.equal(shardedHelperResult.outputs.rust, false);
});

test("inert paths, test-only helpers, non-root helpers, and lint-only allowlists stay narrowly scoped", () => {
  const reposResult = decideQuiet([".repos/effect/packages/effect/src/Effect.ts"]);
  assert.deepEqual(reposResult.affected, []);
  assert.equal(reposResult.outputs.test, false);
  assert.equal(reposResult.outputs.test_server, false);
  assert.equal(reposResult.outputs.test_web, false);
  assert.equal(reposResult.outputs.build, false);

  const readmeResult = decideQuiet(["README.md"]);
  assert.deepEqual(readmeResult.affected, []);
  assert.equal(readmeResult.outputs.test, false);

  const docReaderResult = decideQuiet(["docs/user/t3-connect-troubleshooting.md"]);
  assert.equal(docReaderResult.outputs.test_server, true);
  assert.equal(docReaderResult.outputs.test_web, false);
  assert.equal(docReaderResult.outputs.rust, false);

  // Test file inside packages/shared/src/testing/ should not run everything.
  const gitEnvTestResult = decideQuiet(["packages/shared/src/testing/gitEnv.test.ts"]);
  assert.ok(gitEnvTestResult.affected.includes("@t3tools/shared"));
  assert.notEqual(gitEnvTestResult.outputs.test_packages, "");
  assert.equal(gitEnvTestResult.outputs.rust, false);

  // symlinks.ts is imported only by packages declaring @t3tools/shared, not loaded as a global setupFile.
  const symlinksResult = decideQuiet(["packages/shared/src/testing/symlinks.ts"]);
  assert.ok(symlinksResult.affected.includes("@t3tools/shared"));
  assert.ok(symlinksResult.affected.includes("t3"));
  assert.notEqual(symlinksResult.outputs.test_packages, "");
  assert.equal(symlinksResult.outputs.rust, false);

  // Non-root scripts/lib helpers stay scoped to EXTRA_OWNERS instead of running Rust and all packages.
  const publicConfigResult = decideQuiet(["scripts/lib/public-config.ts"]);
  assert.equal(publicConfigResult.outputs.test_server, true);
  assert.equal(publicConfigResult.outputs.test_web, true);
  assert.equal(publicConfigResult.outputs.rust, false);
  assert.notEqual(publicConfigResult.outputs.test_packages, "");

  // Non-root task-cache modules stay scoped to @t3tools/task-cache.
  const cacheModuleResult = decideQuiet(["infra/task-cache/src/Cache.ts"]);
  assert.deepEqual(cacheModuleResult.affected, ["@t3tools/task-cache"]);
  assert.equal(cacheModuleResult.outputs.test_server, false);
  assert.equal(cacheModuleResult.outputs.test_web, false);

  // Lint-only allowlist is checked unconditionally by CI's always-on lint job and stays scoped.
  const allowlistResult = decideQuiet(["oxlint-plugin-t3code/legacy-mock-soup-allowlist.json"]);
  assert.deepEqual(allowlistResult.affected, ["@t3tools/oxlint-plugin-t3code"]);
  assert.equal(allowlistResult.outputs.test_server, false);
  assert.equal(allowlistResult.outputs.rust, false);

  // Unrelated root scripts (checked by lint or scripts tests) do not trigger server shards.
  const i18nCheckResult = decideQuiet(["scripts/i18n-check.ts"]);
  assert.deepEqual(i18nCheckResult.affected, ["@t3tools/scripts"]);
  assert.equal(i18nCheckResult.outputs.test_server, false);
  assert.equal(i18nCheckResult.outputs.test_web, false);
  assert.equal(i18nCheckResult.outputs.rust, false);
});
