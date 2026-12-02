import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildNodeStartupTimeout } from "./build-node-startup-timeout.mjs";

test("cold Rosetta Node startup has a bounded build-only allowance", () => {
  assert.equal(buildNodeStartupTimeout("darwin", "x64"), 30_000);
  for (const [platform, architecture] of [["darwin", "arm64"], ["linux", "x64"], ["linux", "arm64"], ["win32", "x64"]]) {
    assert.equal(buildNodeStartupTimeout(platform, architecture), 10_000);
  }
  assert.equal(buildNodeStartupTimeout(), buildNodeStartupTimeout(process.platform, process.arch));
});

test("the pack probes the copied Node directly or through Rosetta with the same isolated options", () => {
  const pack = readFileSync(new URL("./build-provider-pack.mjs", import.meta.url), "utf8").replace(/\s+/g, " ");
  const translationCheck = [
    'const translated = process.platform === "darwin" && process.arch === "x64"',
    '&& spawnSync("/usr/sbin/sysctl", ["-n", "sysctl.proc_translated"], {',
    'encoding: "utf8", timeout: 1_000, }).stdout?.trim() === "1"',
  ].join(" ");
  const relocationProbe = [
    'spawnSync(translated ? "/usr/bin/arch" : stableNodeCommand,',
    'translated ? ["-x86_64", stableNodeCommand, "--version"] : ["--version"], {',
    'cwd: temporaryRoot, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: buildNodeStartupTimeout(), })',
  ].join(" ");
  assert.ok(pack.includes(translationCheck), translationCheck);
  assert.ok(pack.includes(relocationProbe), relocationProbe);
});

test("owned Pi Node probes use the startup allowance and other tools keep their own deadlines", () => {
  const pi = readFileSync(new URL("./materialize-pi-distribution.mjs", import.meta.url), "utf8");
  for (const probe of ['node, ["--version"]', 'node, ["-p", "process.versions.undici"]', 'copiedNode, ["--version"]']) {
    assert.ok(pi.includes(`runOwned(${probe}, { env: {}, timeout: buildNodeStartupTimeout() })`), probe);
  }
  for (const [patch, cwd] of [["inputSecurityPatchPath", "braceRoot"], ["inputPatchPath", "wrapper"]]) {
    for (const args of ['"apply", "--check"', '"apply"']) {
      assert.ok(pi.includes(`runOwned("git", [${args}, ${patch}], { cwd: ${cwd}, env: environment, timeout: 10_000 })`), patch);
    }
  }
  assert.ok(pi.includes('runOwned("/usr/bin/otool", ["-L", copiedNode], { env: {}, timeout: 10_000 })'));
  assert.ok(pi.includes('runOwned("ldd", [copiedNode], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 })'));
});
