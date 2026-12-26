const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { decide, readWorkspace } = require("./ci-changes.cjs");

const repoRoot = path.resolve(__dirname, "../..");
const packages = readWorkspace();

function setupFiles(source, dir) {
  const files = new Set();
  for (const [, list] of source.matchAll(/\bsetupFiles\s*:\s*\[([^\]]*)\]/g)) {
    for (const [, ref] of list.matchAll(/["'](\.{1,2}\/[^"'\n]+\.ts)["']/g)) {
      files.add(path.posix.join(dir, ref));
    }
  }
  return files;
}

const rootConfig = fs.readFileSync(path.join(repoRoot, "vite.config.ts"), "utf8");
const runtimeImports = Array.from(
  rootConfig.matchAll(/^\s*import(?!\s+type\b)\s+[^"';]*["']\.\/([^"']+\.ts)["']/gm),
  ([, file]) => file,
);
const rootSetup = setupFiles(rootConfig, ".");
const globalInputs = new Set([...runtimeImports, ...rootSetup]);

test("root Vite helpers and setup files select every package and test shard", () => {
  assert.ok(runtimeImports.length, "No runtime imports found in root vite.config.ts");
  assert.ok(rootSetup.size, "No setup files found in root vite.config.ts");
  const allPackages = new Set(packages.map((pkg) => pkg.name));
  for (const file of globalInputs) {
    const { affected, outputs } = decide([file], packages, false);
    assert.deepEqual(new Set(affected), allPackages, file);
    assert.equal(outputs.test, true, file);
    assert.equal(outputs.test_packages, "", file);
    assert.equal(outputs.test_server, true, file);
    assert.equal(outputs.test_web, true, file);
    assert.equal(outputs.build, true, file);
  }
});

for (const { dir, name } of packages) {
  const config = path.join(repoRoot, dir, "vite.config.ts");
  if (!fs.existsSync(config)) continue;
  for (const file of setupFiles(fs.readFileSync(config, "utf8"), dir)) {
    if (!file.startsWith("packages/shared/src/testing/") || globalInputs.has(file)) continue;
    test(`${file} selects ${name}, which uses it in ${dir}/vite.config.ts`, () => {
      const { affected } = decide([file], packages, false);
      assert.ok(affected.includes(name));
    });
  }
}

test("the cached test entry point selects server shards and scripts, without a full run", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const file = scripts["test:cached"].match(/\b(scripts\/[^\s"']+\.ts)\b/)?.[1];
  assert.ok(file, "Missing test:cached entry point");
  const { affected, outputs } = decide([file], packages, false);
  assert.ok(affected.includes("t3"));
  assert.ok(affected.includes("@t3tools/scripts"));
  assert.equal(outputs.test_server, true);
  assert.equal(outputs.test, true);
  assert.ok(outputs.test_packages.split(" ").includes("@t3tools/scripts"));
  assert.equal(outputs.test_web, false);
  assert.equal(outputs.rust, false);
});

test("vendored references and a root readme need no tests or build", () => {
  for (const file of [".repos/effect/packages/effect/src/Effect.ts", "README.md"]) {
    const { affected, outputs } = decide([file], packages, false);
    assert.deepEqual(affected, [], file);
    assert.equal(outputs.test, false, file);
    assert.equal(outputs.test_server, false, file);
    assert.equal(outputs.test_web, false, file);
    assert.equal(outputs.build, false, file);
  }
});

test("the server reads the troubleshooting guide even though other docs are inert", () => {
  const { outputs } = decide(["docs/user/t3-connect-troubleshooting.md"], packages, false);
  assert.equal(outputs.test_server, true);
  assert.equal(outputs.test_web, false);
  assert.equal(outputs.rust, false);
});

test("shared tests and local helpers only select shared and its dependents", () => {
  for (const file of [
    "packages/shared/src/testing/gitEnv.test.ts",
    // Only packages declaring @t3tools/shared import symlinks.ts outside global test setup.
    "packages/shared/src/testing/symlinks.ts",
  ]) {
    const { affected, outputs } = decide([file], packages, false);
    assert.ok(affected.includes("@t3tools/shared"), file);
    assert.ok(affected.includes("t3"), file);
    assert.ok(outputs.test_packages.split(" ").includes("@t3tools/shared"), file);
    assert.equal(outputs.rust, false, file);
  }
});

test("shared script helpers select server and web shards without a full run", () => {
  for (const file of ["scripts/lib/sharded-tests.ts", "scripts/lib/public-config.ts"]) {
    const { outputs } = decide([file], packages, false);
    assert.equal(outputs.test_server, true, file);
    assert.equal(outputs.test_web, true, file);
    assert.ok(outputs.test_packages.split(" ").includes("@t3tools/scripts"), file);
    assert.equal(outputs.rust, false, file);
  }
});

for (const [file, owner] of [
  ["infra/task-cache/src/Cache.ts", "@t3tools/task-cache"],
  // CI always runs lint, the only consumer of this root config input.
  ["oxlint-plugin-t3code/legacy-mock-soup-allowlist.json", "@t3tools/oxlint-plugin-t3code"],
  ["scripts/i18n-check.ts", "@t3tools/scripts"],
]) {
  test(`${file} only selects ${owner}`, () => {
    const { affected, outputs } = decide([file], packages, false);
    assert.deepEqual(affected, [owner]);
    assert.equal(outputs.test, true);
    assert.equal(outputs.test_packages, owner);
    assert.equal(outputs.test_server, false);
    assert.equal(outputs.test_web, false);
    assert.equal(outputs.rust, false);
  });
}
