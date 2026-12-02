import assert from "node:assert/strict";
import { standaloneSleep, withOwnedChildren } from "./runner-binary-test-support.mjs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { stageRunnerBinary } from "./stage-runner-binary.mjs";
import { main as buildRunnerBinary, RELEASE_ARTIFACTS_VARIABLE, stageReleaseHostBinary } from "./build-runner-binary.mjs";
import { RELEASE_RUNNER_TARGETS, releaseRunnerTargets, releaseDaemonManifest, verifyReleaseRunnerMetadata } from "./stage-release-runner-binaries.mjs";

const contract = { package: { name: "@paperclipai/paperclip-runner", version: "0.0.0" },
  contracts: { runnerdArtifact: 2, nativeExecution: 1, harnessDriver: 1 }, prp: { name: "paperclip.runner", minimumVersion: 1, maximumVersion: 3 } };
const metadata = { binaryContractVersion: 2, nativeExecutionVersion: 1, harnessDriverVersion: 1,
  packageName: "@paperclipai/paperclip-runner", packageVersion: "0.0.0", prp: { name: "paperclip.runner", minimumVersion: 1, maximumVersion: 2 } };

test("release assembly uses the inert four-target contract and rejects unexpected selection data", async () => {
  const contract = JSON.parse(await readFile(new URL("../release-runner-targets.json", import.meta.url), "utf8"));
  assert.deepEqual(RELEASE_RUNNER_TARGETS, ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);
  assert.deepEqual(releaseRunnerTargets(contract), RELEASE_RUNNER_TARGETS);
  assert.ok(Object.isFrozen(RELEASE_RUNNER_TARGETS));
  for (const invalid of [null, {}, { ...contract, schema: "other" }, { ...contract, host: "trusted-fleet" },
    { ...contract, targets: contract.targets.slice(0, 3) }, { ...contract, targets: [...contract.targets, "linux-arm64"] },
    { ...contract, targets: [...contract.targets.slice(0, 3), "win32-x64"] }, { ...contract, targets: "linux-arm64" }]) {
    assert.throws(() => releaseRunnerTargets(invalid), /Unknown release daemon target contract/);
  }
});

test("release assembly binds all four actual targets, source, hashes and compatible metadata", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "runner-release-inputs-"))), source = "a".repeat(40);
  const verify = value => verifyReleaseRunnerMetadata(value, contract);
  const receiptPath = target => path.join(root, target, "receipt.json");
  try {
    for (const target of RELEASE_RUNNER_TARGETS) {
      await mkdir(path.join(root, target));
      const bytes = Buffer.alloc(64);
      if (target.startsWith("linux-")) {
        bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); bytes.writeUInt16LE(target === "linux-x64" ? 62 : 183, 18);
      } else { bytes.writeUInt32LE(0xfeedfacf); bytes.writeUInt32LE(target === "darwin-x64" ? 0x01000007 : 0x0100000c, 4); }
      await writeFile(path.join(root, target, "paperclip-runnerd"), bytes);
      await writeFile(receiptPath(target), JSON.stringify({ schema: "paperclip.runner.release-artifact.v1", sourceRevision: source,
        target, sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"), buildMetadata: metadata }));
    }
    const actual = releaseDaemonManifest(root, source, verify);
    assert.deepEqual(Object.keys(actual.platforms), RELEASE_RUNNER_TARGETS);
    assert.equal(actual.remoteProviderPack, undefined, "Daemon-only data does not qualify a provider pack");
    assert.throws(() => releaseDaemonManifest(root, "b".repeat(40), verify), /source, digest or architecture/);
    const original = await readFile(receiptPath("darwin-arm64"), "utf8"), receipt = JSON.parse(original);
    for (const delta of [{ target: "darwin-x64" }, { sha256: "sha256:" + "0".repeat(64) }, { sourceRevision: "b".repeat(40) },
      { buildMetadata: { ...metadata, binaryContractVersion: 99 } }]) {
      await writeFile(receiptPath("darwin-arm64"), JSON.stringify({ ...receipt, ...delta }));
      assert.throws(() => releaseDaemonManifest(root, source, verify));
    }
    await writeFile(receiptPath("darwin-arm64"), original);
    const binary = path.join(root, "darwin-arm64/paperclip-runnerd"), bytes = await readFile(binary);
    await writeFile(binary, await readFile(path.join(root, "darwin-x64/paperclip-runnerd")));
    assert.throws(() => releaseDaemonManifest(root, source, verify), /digest or architecture/);
    await rm(binary); await symlink(path.join(root, "darwin-x64/paperclip-runnerd"), binary);
    assert.throws(() => releaseDaemonManifest(root, source, verify), /regular file/);
    await rm(binary); await writeFile(binary, bytes);
    const armBinary = path.join(root, "linux-arm64/paperclip-runnerd"), armBytes = await readFile(armBinary);
    const armReceipt = JSON.parse(await readFile(receiptPath("linux-arm64"), "utf8"));
    const wrongArm = await readFile(path.join(root, "linux-x64/paperclip-runnerd"));
    await writeFile(armBinary, wrongArm);
    await writeFile(receiptPath("linux-arm64"), JSON.stringify({ ...armReceipt, sha256: "sha256:" + createHash("sha256").update(wrongArm).digest("hex") }));
    assert.throws(() => releaseDaemonManifest(root, source, verify), /architecture mismatch/);
    await writeFile(armBinary, armBytes); await writeFile(receiptPath("linux-arm64"), JSON.stringify(armReceipt));
    await mkdir(path.join(root, "win32-x64"));
    assert.throws(() => releaseDaemonManifest(root, source, verify), /exactly the four/);
    await rm(path.join(root, "win32-x64"), { recursive: true });
    await rm(receiptPath("linux-arm64"));
    assert.throws(() => releaseDaemonManifest(root, source, verify), /only its daemon and receipt/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("release metadata rejects incompatible native, harness and protocol contracts without semver heuristics", () => {
  assert.equal(verifyReleaseRunnerMetadata(metadata, contract), metadata);
  for (const delta of [{ nativeExecutionVersion: 9 }, { harnessDriverVersion: 9 }, { packageName: "untrusted" },
    { prp: { ...metadata.prp, name: "other" } }, { prp: { ...metadata.prp, minimumVersion: 4, maximumVersion: 5 } }]) {
    assert.throws(() => verifyReleaseRunnerMetadata({ ...metadata, ...delta }, contract), /incompatible/);
  }
});

test("atomically publishes while the previous executable is running", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runnerd-stage-test-"));
  const destination = path.join(root, "paperclip-runnerd");
  const sleep = await standaloneSleep();
  await withOwnedChildren(root, async start => {
    await stageRunnerBinary(sleep, destination);
    const previous = await stat(destination);
    const old = start(destination, ["30"], "sleep");
    await old.spawned;
    await stageRunnerBinary(sleep, destination);
    const published = await stat(destination);
    assert.notEqual(published.ino, previous.ino);
    assert.equal(published.mode & 0o777, 0o755);
    assert.equal(old.child.exitCode, null);
    assert.equal(old.child.signalCode, null);
    assert.deepEqual(await readdir(root), ["paperclip-runnerd"]);
    const next = start(destination, ["0"], "sleep");
    await next.spawned; await next.closed;
    assert.equal(next.child.exitCode, 0);
  });
});

test("a second spawn error still retires the live old child and removes its fixture", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runnerd-stage-spawn-failure-"));
  let old;
  await assert.rejects(withOwnedChildren(root, async start => {
    old = start("/bin/sleep", ["30"]); await old.spawned;
    const failed = start(path.join(root, "missing-executable"), []);
    await failed.spawned;
  }), { code: "ENOENT" });
  assert.notEqual(old.child.signalCode, null);
  await assert.rejects(stat(root), { code: "ENOENT" });
});

test("failed preparation preserves the published bytes and mode", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runnerd-stage-failure-"));
  const destination = path.join(root, "paperclip-runnerd");
  try {
    await writeFile(destination, "previous build", { mode: 0o755 });
    const before = await stat(destination);
    await assert.rejects(stageRunnerBinary(path.join(root, "absent-source"), destination), { code: "ENOENT" });
    assert.equal(await readFile(destination, "utf8"), "previous build");
    const after = await stat(destination);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mode, before.mode);
    assert.deepEqual(await readdir(root), ["paperclip-runnerd"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function writeReleaseDaemons(root, source) {
  for (const target of RELEASE_RUNNER_TARGETS) {
    await mkdir(path.join(root, target), { recursive: true });
    const bytes = Buffer.alloc(64);
    if (target.startsWith("linux-")) {
      bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); bytes.writeUInt16LE(target === "linux-x64" ? 62 : 183, 18);
    } else { bytes.writeUInt32LE(0xfeedfacf); bytes.writeUInt32LE(target === "darwin-x64" ? 0x01000007 : 0x0100000c, 4); }
    await writeFile(path.join(root, target, "paperclip-runnerd"), bytes);
    await writeFile(path.join(root, target, "receipt.json"), JSON.stringify({ schema: "paperclip.runner.release-artifact.v1", sourceRevision: source,
      target, sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"), buildMetadata: metadata }));
  }
}

test("a release build stages the verified exact-source host daemon instead of compiling it", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "runner-release-host-"))), source = "a".repeat(40);
  const artifacts = path.join(root, "artifacts"), packageRoot = path.join(root, "package");
  const verifyMetadata = value => verifyReleaseRunnerMetadata(value, contract);
  const staged = [];
  const stage = async (from, to) => { staged.push([from, to]); await mkdir(path.dirname(to), { recursive: true }); await copyFile(from, to); };
  try {
    await writeReleaseDaemons(artifacts, source);
    for (const target of RELEASE_RUNNER_TARGETS) {
      const result = await stageReleaseHostBinary({ artifactDirectory: artifacts, sourceRevision: source, packageRoot, verifyMetadata, target, stage });
      assert.equal(result.target, target);
      const bytes = await readFile(path.join(packageRoot, "dist", "bin", "paperclip-runnerd"));
      assert.deepEqual(bytes, await readFile(path.join(artifacts, target, "paperclip-runnerd")));
      assert.deepEqual(staged.at(-1), [path.join(artifacts, target, "paperclip-runnerd"), path.join(packageRoot, "dist", "bin", "paperclip-runnerd")]);
    }
    await assert.rejects(stageReleaseHostBinary({ artifactDirectory: artifacts, sourceRevision: "b".repeat(40), packageRoot, verifyMetadata, target: "linux-x64", stage }),
      /source, digest or architecture/);
    await assert.rejects(stageReleaseHostBinary({ artifactDirectory: artifacts, sourceRevision: source, packageRoot, verifyMetadata, target: "win32-x64", stage }),
      /No exact-source release daemon for win32-x64/);
    await writeFile(path.join(artifacts, "linux-x64", "paperclip-runnerd"), Buffer.alloc(64, 1));
    await assert.rejects(stageReleaseHostBinary({ artifactDirectory: artifacts, sourceRevision: source, packageRoot, verifyMetadata, target: "linux-x64", stage }),
      /digest or architecture/);
    assert.equal(staged.length, RELEASE_RUNNER_TARGETS.length, "rejected artifacts are never staged");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a build without release daemons still compiles the Runner binary", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "runner-local-build-")));
  try {
    const marker = path.join(root, "ran");
    await writeFile(path.join(root, "build.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes");\n`);
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "fixture", private: true, scripts: { "build:binary": "node build.cjs" } }));
    const env = { ...process.env };
    delete env[RELEASE_ARTIFACTS_VARIABLE];
    const result = await buildRunnerBinary({ env, packageRoot: root, log: () => {} });
    assert.deepEqual(result, { reused: false });
    assert.equal(await readFile(marker, "utf8"), "yes");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
