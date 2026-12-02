#!/usr/bin/env node
// Verify the commands the sync workflow actually runs against the suite owners' inventories.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { filesMatchedByFilters, listPackageVitestFiles, planPackageLanes } from "./runner/vitest-package-lanes.mjs";
import { PREP_TEST_FILES } from "../packages/paperclip-runner/scripts/run-prep-tests.mjs";

const read = file => readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const runner = "packages/paperclip-runner";
function dryRun(script, args) {
  return JSON.parse(execFileSync(process.execPath, [script, ...args, "--dry-run"], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PAPERCLIP_CI_TEST_SELECTION: "", PAPERCLIP_CI_SELECTION_HASH: "" },
  }));
}
function sameInventory(actual, expected, scope) {
  const owners = new Set(actual);
  const wanted = new Set(expected);
  assert.equal(owners.size, actual.length, `Duplicate ${scope} ownership`);
  assert.deepEqual(expected.filter(file => !owners.has(file)), [], `Missing ${scope}`);
  assert.deepEqual(actual.filter(file => !wanted.has(file)), [], `Unexpected ${scope}`);
}
function completeSlices(slices, scope) {
  assert.ok(slices.length > 0, `No ${scope} slices`);
  sameInventory(slices, slices.map((_, i) => `${i + 1}/${slices.length}`), scope);
}
function sourceFiles(...paths) {
  return [...new Set(execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0").filter(file => file && existsSync(file)))];
}
const workflowPath = ".github/workflows/as-sync-verification.yml";

export function verifySourceInventory(rows) {
  const commands = rows.map(row => row.command);
  const server = [], projects = [], workspaceSlices = [], packageSlices = [], supportSlices = [];
  let workspaceA;
  for (const command of commands) {
    const stable = /^(?:PAPERCLIP_VITEST_MAX_WORKERS=\d+ )?pnpm test:run:(general|serialized) -- (.+)$/.exec(command);
    if (stable) {
      const plan = dryRun("scripts/run-vitest-stable.mjs", ["--mode", stable[1], ...stable[2].split(" ")]);
      assert.equal(plan.nightlyExclusionActive, false, "sync qualification includes nightly suites");
      if (plan.group === "general-workspaces-a") {
        workspaceA ??= plan.workspaceProjects;
        assert.deepEqual(plan.workspaceProjects, workspaceA);
        workspaceSlices.push(plan.workspacesVitestShard);
      } else if (plan.workspaceProjects) projects.push(...plan.workspaceProjects);
      else if (plan.mode === "serialized") server.push(...plan.selectedSerializedSuites);
      else server.push(...(plan.selectedChatSuites ?? plan.selectedGeneralServerSuites));
    }
    const pkg = /^pnpm --filter @paperclipai\/paperclip-runner test:typescript:vitest --package-lane=(\d+\/\d+)$/.exec(command);
    if (pkg) packageSlices.push(pkg[1]);
    const support = /^node tests\/runner-e2e\/run-unit.mjs --shard-index (\d+) --shard-count (\d+)$/.exec(command);
    if (support) supportSlices.push(`${Number(support[1]) + 1}/${support[2]}`);
  }
  completeSlices(packageSlices, "Runner package");
  completeSlices(supportSlices, "Runner support");
  completeSlices(workspaceSlices, "workspace A Vitest");
  const serverFiles = sourceFiles("server/src", "server/scripts").filter(file =>
    file.startsWith("server/src/") ? file.endsWith(".test.ts") : file.endsWith(".test.mjs"));
  sameInventory(server, serverFiles, "server suites");
  for (const file of server) assert.deepEqual(filesMatchedByFilters([file], server), [file]);
  const projectList = /\bprojects:\s*(\[[^\]]+\])/.exec(read("vitest.config.ts"))[1];
  const roots = JSON.parse(projectList.replace(/,\s*]/, "]")).filter(dir => dir !== "server");
  sameInventory([...projects, ...workspaceA], roots.map(dir => json(`${dir}/package.json`).name), "workspace projects");

  // Standalone packages supply their own test command (some also build a native fixture).
  // The sandbox-provider launcher owns nested provider configs, including the Cloudflare bridge.
  const independent = sourceFiles("packages").filter(file => file.endsWith("/vitest.config.ts"))
    .map(file => path.dirname(file)).filter(dir => !roots.includes(dir) && dir !== runner && !dir.startsWith("packages/plugins/sandbox-providers/"));
  const standalone = commands.flatMap(command => [...command.matchAll(/^pnpm --dir (packages\/\S+) test$/gm)].map(match => match[1]));
  sameInventory(standalone, independent, "standalone workspaces");
  assert.ok(commands.includes("node scripts/test-sandbox-providers.mjs"));
  return { serverSuites: server.length, workspaceProjects: roots.length, standaloneProjects: independent.length,
    packageSlices, supportSlices };
}

export function verifyRunnerInventory(rows, inventory, packageSlices) {
  const lanes = planPackageLanes(inventory, packageSlices.length);
  sameInventory(lanes.flatMap(lane => filesMatchedByFilters(lane.files, inventory)), inventory, "Runner package suites");
  const staticCommand = rows.find(row => row.label === "runner-static")?.command ?? "";
  assert.ok(staticCommand.startsWith("pnpm --filter @paperclipai/paperclip-runner check:static\ncd packages/paperclip-runner\nnode --test "));
  const supplemental = staticCommand.slice(staticCommand.indexOf("node --test ") + "node --test ".length)
    .replaceAll("\\\n", " ").trim().split(/\s+/);
  // These require separately provisioned provider distributions, including the patched Pi wrapper.
  // Their live/installation qualifications cannot be inferred from a workspace unit pass.
  const providerQualification = [
    "scripts/qualify-opencode-runtime.test.mjs", "test/pi-closed-startup.test.mjs",
    "test/pi-native-package-contract.test.mjs", "test/pi-acp-package-contract.test.mjs",
  ];
  const runnerFiles = sourceFiles(runner).map(file => path.relative(runner, file));
  sameInventory(inventory.filter(file => /\.test\.tsx?$/.test(file)),
    runnerFiles.filter(file => /\.test\.tsx?$/.test(file)), "Runner TypeScript tests");
  const nodeFiles = [...runnerFiles, ...sourceFiles("scripts/runner").map(file => path.relative(runner, file))]
    .filter(file => file.endsWith(".test.mjs"));
  sameInventory([...PREP_TEST_FILES, ...supplemental, ...inventory.filter(file => file.endsWith(".test.mjs")), ...providerQualification],
    nodeFiles, "Runner .test.mjs files");
  return { packageSuites: inventory.length, prepSuites: PREP_TEST_FILES.length, supplementalSuites: supplemental.length, providerQualification };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { parse } = await import("yaml");
  const rows = parse(read(workflowPath)).jobs.verify.strategy.matrix.include;
  const source = verifySourceInventory(rows);
  const runnerScope = verifyRunnerInventory(rows, listPackageVitestFiles(), source.packageSlices);
  const support = args => dryRun("tests/runner-e2e/run-unit.mjs", args);
  const supportPlans = source.supportSlices.map((_, i) => support(["--shard-index", String(i), "--shard-count", String(source.supportSlices.length)]));
  assert.deepEqual(supportPlans.map(plan => plan.vitestShard), source.supportSlices.map(slice => `--shard=${slice}`),
    "Runner support must pass every Vitest shard to its launcher");
  sameInventory(supportPlans.flatMap(plan => plan.nodeTestFiles), support([]).nodeTestFiles, "Runner support Node tests");
  console.log(JSON.stringify({ ...source, ...runnerScope }, null, 2));
}
