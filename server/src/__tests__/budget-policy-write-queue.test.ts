import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { expect, it, vi } from "vitest";
import { budgetService } from "../services/budgets.js";

it("queues policy transactions across service instances by company and releases a failed write", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const failure = new Error("first policy transaction failed");
  const transaction = vi.fn().mockResolvedValue(undefined).mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    throw failure;
  });
  const db = { transaction } as unknown as Db;
  const firstService = budgetService(db);
  const secondService = budgetService(db);
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const policy = { scopeType: "company" as const, scopeId: companyId, amount: 100 };

  const firstFailure = expect(firstService.upsertPolicy(companyId, policy, null)).rejects.toBe(failure);
  await entered.promise;
  const queued = secondService.upsertPolicy(companyId, { scopeType: "agent", scopeId: randomUUID(), amount: 50 }, null);
  try {
    await secondService.upsertPolicy(otherCompanyId, { ...policy, scopeId: otherCompanyId }, null);
    // Only the held transaction and the other company's transaction could enter.
    expect(transaction).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    await Promise.all([firstFailure, queued]);
  }
  expect(transaction).toHaveBeenCalledTimes(3);
});
