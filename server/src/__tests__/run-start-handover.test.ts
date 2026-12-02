import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, controllerInstances, createDb, heartbeatRuns } from "@paperclipai/db";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications, receiveDatabaseWorkNotification,
  subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerRunDispatchWork } from "../services/heartbeat/dispatch-work.js";
import { notifyRunDispatch } from "../services/run-dispatch-notifications.js";
import { createRunStartHandover, registerRunStartHandover, type RunStartHandover } from "../services/run-start-handover.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

// Short timings keep the production order of events while the test waits seconds, not minutes.
const timing = { renewMs: 200, ttlMs: 1_500, recheckMs: 150, staleAwaitMs: 100, skipHintMinMs: 50 };

type Server = {
  name: string;
  db: ReturnType<typeof createDb>;
  handover: RunStartHandover;
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;
  resumed: ReturnType<typeof vi.fn>;
  dispatchHints: number;
  stop: () => Promise<void>;
};

suite("run start hand-over between an old and a new server during a deploy overlap", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let admin!: ReturnType<typeof createDb>;
  let companyId = "";
  let agentId = "";
  const servers: Server[] = [];
  const claims: Array<{ server: string; runId: string }> = [];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-run-start-handover-");
    admin = createDb(temporary.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await admin.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "RSH", requireBoardApprovalForNewAgents: false });
    await admin.insert(agents).values({ id: agentId, companyId, name: "Builder", adapterType: "codex_local", status: "idle" });
  }, 30_000);

  afterEach(async () => {
    registerRunStartHandover(null);
    for (const server of servers.splice(0)) await server.stop();
    claims.length = 0;
    await admin.delete(heartbeatRuns);
    await admin.delete(controllerInstances);
  });

  afterAll(async () => { await admin?.$client.end(); await temporary?.cleanup(); });

  /** A server process: its own pool, its own boot id, and the cross-server notification listener. */
  async function bootServer(name: string, options: {
    canDispatch?: () => boolean; listen?: boolean; maxConnections?: number;
    timing?: Partial<typeof timing> & { writeStatementTimeoutMs?: number; readWaitMs?: number };
  } = {}): Promise<Server> {
    const canDispatch = options.canDispatch ?? (() => true);
    const db = createDb(temporary!.connectionString, options.maxConnections ? { maxConnections: options.maxConnections } : undefined);
    enableDatabaseWorkNotifications(db);
    const listener = options.listen === false ? null : createDb(temporary!.connectionString, { maxConnections: 1 }).$client;
    await listener?.listen(DATABASE_WORK_CHANNEL, payload => receiveDatabaseWorkNotification(db, payload));
    const resumed = vi.fn();
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const handover = createRunStartHandover({ db, coordinator, canDispatch, onResume: resumed, bootId: `boot-${name}-${randomUUID()}`,
      processSpace: name, pid: 1, timing: { ...timing, ...options.timing } });
    await handover.ready;
    const server: Server = { name, db, handover, coordinator, resumed, dispatchHints: 0, stop: async () => {} };
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.queuedRunDispatch, event => {
      if (event === "settled") server.dispatchHints += 1;
    });
    server.stop = async () => {
      unsubscribe();
      await handover.stop();
      await coordinator.stop();
      expect(errors).toEqual([]);
      await listener?.end({ timeout: 1 });
      await db.$client.end({ timeout: 1 });
    };
    servers.push(server);
    return server;
  }

  async function queueRun(): Promise<string> {
    const id = randomUUID();
    await admin.insert(heartbeatRuns).values({ id, companyId, agentId, status: "queued", invocationSource: "on_demand" });
    return id;
  }

  /** The queue's start path: refresh a stale answer, read the in-memory flag, then the atomic claim. */
  async function dispatch(server: Server, runId: string): Promise<boolean> {
    const refreshing = server.handover.refreshIfStale();
    if (refreshing) await refreshing;
    if (server.handover.isYielding()) return false;
    const [row] = await server.db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "queued"))).returning({ id: heartbeatRuns.id });
    if (row) claims.push({ server: server.name, runId });
    return Boolean(row);
  }

  async function marker(server: Server) {
    const [row] = await admin.execute(sql`select dispatching_at, dispatch_lease_expires_at > now() as live
      from controller_instances where process_space = ${server.name}`) as unknown as Array<{ dispatching_at: Date | null; live: boolean | null }>;
    return row;
  }

  it("the old server stops starting runs once the new one starts them, and the new one starts the queued run", async () => {
    // The old server booted alone long ago: it recorded its own start and holds no hand-over.
    const old = await bootServer("old");
    await old.handover.begin();
    expect(old.handover.isHandingOver()).toBe(false);
    const before = await queueRun();
    expect(await dispatch(old, before)).toBe(true);

    // The new server boots; while it is still starting up the old one keeps starting runs.
    const next = await bootServer("new");
    const duringStartup = await queueRun();
    expect(await dispatch(old, duringStartup)).toBe(true);

    // Its queued-run dispatch is running: it records that and the old server learns from the notification.
    await next.handover.begin();
    expect(next.handover.isHandingOver()).toBe(true);
    expect(await marker(next)).toMatchObject({ live: true });
    await vi.waitFor(() => expect(old.handover.isActive()).toBe(true), { timeout: 10_000 });

    // Entering yield already sends a hint. This assertion tests a later skip,
    // not a second notification inside the configured throttle window.
    await vi.waitFor(() => expect(next.dispatchHints).toBeGreaterThan(0), { timeout: 10_000 });
    const handedOver = await queueRun();
    const hintsBefore = next.dispatchHints;
    const wallNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => wallNow() + timing.skipHintMinMs);
    try {
      expect(await dispatch(old, handedOver)).toBe(false);
    } finally { clock.mockRestore(); }
    // The skipped start wakes the new server's queued-run dispatch instead of waiting for a sweep.
    await vi.waitFor(() => expect(next.dispatchHints).toBeGreaterThan(hintsBefore), { timeout: 10_000 });
    expect(await dispatch(next, handedOver)).toBe(true);
    expect(claims.filter(claim => claim.runId === handedOver)).toEqual([{ server: "new", runId: handedOver }]);

    // The old server's SIGTERM ends the hand-over; the new server stops renewing without further writes.
    await admin.update(controllerInstances).set({ stoppedAt: sql`now()` }).where(eq(controllerInstances.processSpace, "old"));
    await vi.waitFor(() => expect(next.handover.isHandingOver()).toBe(false), { timeout: 10_000 });
  });

  it("dispatches a committed new run even when a skipped start's hint is throttled", async () => {
    const skipHintMinMs = 60_000;
    const old = await bootServer("old", { timing: { skipHintMinMs } });
    await old.handover.begin();
    const next = await bootServer("new");
    let completedPasses = 0;
    const passes = async () => {
      const queued = await next.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.status, "queued"));
      for (const run of queued) await dispatch(next, run.id);
      completedPasses += 1;
    };
    const work = registerRunDispatchWork(next.coordinator, {
      promoteDueScheduledRetries: async () => undefined,
      nextScheduledRetryAt: async () => null,
      schedulingSuppressed: async () => false,
      resumeQueuedRunsAfterDrain: passes,
      listUndispatchedQueuedRuns: async () => [],
    }, () => true);
    let release!: () => void;
    const commit = new Promise<void>(resolve => { release = resolve; });
    let pending: Promise<unknown> | undefined;
    try {
      await work.ready;
      const beforeHandover = completedPasses;
      await next.handover.begin();
      await vi.waitFor(() => expect(old.handover.isActive()).toBe(true), { timeout: 10_000 });
      const yieldingAt = Date.now();
      // Consume the first hint against an empty queue before admitting a new run.
      await vi.waitFor(() => expect(completedPasses).toBeGreaterThan(beforeHandover), { timeout: 10_000 });
      const hintsBefore = next.dispatchHints;
      expect(hintsBefore).toBeGreaterThan(0);
      const runId = randomUUID();
      let inserted!: () => void;
      const insertion = new Promise<void>(resolve => { inserted = resolve; });
      pending = old.db.transaction(async tx => {
        // The production queue registers this notification in the enqueue transaction.
        await notifyRunDispatch(tx, { companyId, runId });
        await tx.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "queued", invocationSource: "on_demand" });
        inserted();
        await commit;
      });
      await Promise.race([insertion, pending]);
      expect(await dispatch(old, runId)).toBe(false);
      expect(Date.now() - yieldingAt).toBeLessThan(skipHintMinMs);
      expect(next.dispatchHints).toBe(hintsBefore);
      expect(claims.filter(claim => claim.runId === runId)).toEqual([]);
      release();
      await pending;
      await vi.waitFor(() => expect(claims.filter(claim => claim.runId === runId))
        .toEqual([{ server: "new", runId }]), { timeout: 10_000 });
      expect(next.dispatchHints).toBe(hintsBefore + 1);
      expect(Date.now() - yieldingAt).toBeLessThan(skipHintMinMs);
    } finally {
      release();
      try { await pending; } finally { await work.stop(); }
    }
  });
});
