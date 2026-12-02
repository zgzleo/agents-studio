import assert from "node:assert/strict";
import { test } from "node:test";
import { API_AUTHORITY_VITEST_ARGS, planApiAuthority } from "./api-authority.mjs";

test("planApiAuthority targets the server Vitest project and enforces integration flag", () => {
  const full = planApiAuthority({ skipBuild: false });
  assert.equal(full.buildCommands.length, 2);
  assert.deepEqual(full.vitestCommand.args, API_AUTHORITY_VITEST_ARGS);
  assert.ok(full.vitestCommand.args.includes("--project"));
  assert.ok(full.vitestCommand.args.includes("@paperclipai/server"));
  assert.ok(full.vitestCommand.args.includes("server/src/services/native-runtime/runner-api.integration.test.ts"));
  assert.equal(full.vitestCommand.env.PAPERCLIP_REQUIRE_RUNNER_API_INTEGRATION, "1");

  const skipped = planApiAuthority({ skipBuild: true });
  assert.equal(skipped.buildCommands.length, 0);
});
