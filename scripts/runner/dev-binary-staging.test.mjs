import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { paperclipRunnerBinaryNeedsBuild, resolveNativeRunnerDevBinary } from "../dev-runner-native-binary.mjs";
import { standaloneSleep, withOwnedChildren } from "../../packages/paperclip-runner/scripts/runner-binary-test-support.mjs";
import { stageBuiltRunnerBinary, stageRunnerBinary } from "../../packages/paperclip-runner/scripts/stage-runner-binary.mjs";
import { RELEASE_RUNNER_TARGETS } from "../../packages/paperclip-runner/scripts/stage-release-runner-binaries.mjs";
import { resolvePackagedRunnerBinary } from "../../packages/paperclip-runner/src/live/runner-binary.ts";

test("a source rebuild selects fresh dev bytes while preserving release binaries and their manifest", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runnerd-stage-rebuild-"));
  const packageRoot = path.join(root, "packages", "paperclip-runner");
  const binaryRoot = path.join(packageRoot, "dist", "bin");
  const hostTarget = path.join(binaryRoot, `${process.platform}-${process.arch}`, "paperclip-runnerd");
  const source = path.join(packageRoot, "runner", "crates", "runner-core", "src", "main.rs");
  const built = path.join(packageRoot, "runner", "target", "release", "paperclip-runnerd");
  await withOwnedChildren(root, async start => {
    const copyHostFixture = async (input, output) => {
      await copyFile(input, output);
      if (process.platform === "darwin") {
        const slices = execFileSync("/usr/bin/lipo", ["-archs", input], { encoding: "utf8" }).trim().split(/\s+/);
        const architecture = slices.find(value => process.arch === "arm64" ? value.startsWith("arm64") : value === "x86_64");
        assert.ok(architecture);
        if (slices.length > 1) execFileSync("/usr/bin/lipo", [input, "-thin", architecture, "-output", output]);
      }
    };
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, "fn main() {}\n");
    await mkdir(path.dirname(built), { recursive: true });
    await copyHostFixture("/bin/sh", built);
    const previousBuild = path.join(root, "previous-build");
    await copyHostFixture(await standaloneSleep(), previousBuild);
    await stageRunnerBinary(previousBuild, hostTarget);
    await stageRunnerBinary(built, path.join(binaryRoot, "paperclip-runnerd"));
    const platforms = {}, releaseBytes = new Map();
    for (const target of RELEASE_RUNNER_TARGETS) {
      const artifact = path.join(binaryRoot, target, "paperclip-runnerd");
      if (artifact !== hostTarget) {
        const header = Buffer.alloc(64);
        if (target.startsWith("linux-")) {
          header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); header.writeUInt16LE(target === "linux-x64" ? 62 : 183, 18);
        } else { header.writeUInt32LE(0xfeedfacf); header.writeUInt32LE(target === "darwin-x64" ? 0x01000007 : 0x0100000c, 4); }
        await mkdir(path.dirname(artifact), { recursive: true });
        await writeFile(artifact, header);
      }
      const bytes = await readFile(artifact);
      releaseBytes.set(artifact, bytes);
      platforms[target] = { path: `${target}/paperclip-runnerd`, sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex") };
    }
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(hostTarget, oldTime, oldTime);
    await utimes(path.join(binaryRoot, "paperclip-runnerd"), oldTime, oldTime);
    const oldArtifact = await readFile(hostTarget);
    const oldIdentity = await stat(hostTarget);
    const manifestPath = path.join(binaryRoot, "release-manifest.json");
    const manifest = JSON.stringify({ schema: "paperclip.runner.release-binaries.v1", sourceRevision: "a".repeat(40), platforms });
    await writeFile(manifestPath, manifest);
    const old = start(hostTarget, ["30"], "sleep");
    await old.spawned;
    const requirement = { repoRoot: root, nativeRunnerRequired: true };
    assert.equal(paperclipRunnerBinaryNeedsBuild(requirement), true);

    await stageBuiltRunnerBinary(packageRoot);

    const selected = resolveNativeRunnerDevBinary(requirement);
    assert.deepEqual(selected, { binary: path.join(binaryRoot, "paperclip-runnerd"), sourceBuild: true });
    const published = await stat(selected.binary);
    assert.equal(published.mode & 0o777, 0o755);
    assert.notDeepEqual(await readFile(selected.binary), oldArtifact);
    assert.equal((await stat(hostTarget)).ino, oldIdentity.ino);
    assert.deepEqual(await readFile(hostTarget), oldArtifact);
    assert.equal(await readFile(manifestPath, "utf8"), manifest);
    for (const [artifact, bytes] of releaseBytes) assert.deepEqual(await readFile(artifact), bytes);
    assert.equal(resolvePackagedRunnerBinary(path.join(packageRoot, "dist")), hostTarget);
    assert.equal(paperclipRunnerBinaryNeedsBuild(requirement), false);
    assert.equal(old.child.exitCode, null);
    assert.equal(old.child.signalCode, null);
    const next = start(selected.binary, ["-c", "exit 0"]);
    await next.spawned; await next.closed;
    assert.equal(next.child.exitCode, 0);
  });
});
