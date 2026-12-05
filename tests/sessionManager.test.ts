import { describe, expect, it, vi } from "vitest";
import { CodexSessionManager } from "../src/sessionManager.js";
import { SessionPersistenceStore } from "../src/sessionPersistenceStore.js";
import type {
  CodexInput,
  CodexProgressCallback,
  CodexRuntimeAdapter,
  PersistedSessionRecord,
} from "../src/types.js";

class FakeRuntime implements CodexRuntimeAdapter {
  public readonly prompts: CodexInput[] = [];
  public readonly closedSessionIds: string[] = [];
  private sessionCount = 0;
  private readonly persistentIds = new Map<string, string>();

  async startSession(
    _workdir: string,
    persistedThreadId?: string,
  ): Promise<{ sessionId: string }> {
    this.sessionCount += 1;
    const sessionId = `session-${this.sessionCount}`;
    this.persistentIds.set(
      sessionId,
      persistedThreadId ?? `thread-${this.sessionCount}`,
    );
    return { sessionId };
  }

  async sendTurn(
    sessionId: string,
    input: CodexInput,
    onProgress?: CodexProgressCallback,
  ): Promise<{ text: string }> {
    this.prompts.push(input);
    await onProgress?.({ text: "ユーザー向けの進捗" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const text = typeof input === "string" ? input : JSON.stringify(input);
    return { text: `reply:${text}` };
  }

  getPersistentThreadId(sessionId: string): string | null {
    return this.persistentIds.get(sessionId) ?? null;
  }

  async getStatus(sessionId: string): Promise<{ ok: boolean }> {
    return { ok: sessionId.startsWith("session-") };
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessionIds.push(sessionId);
  }
}

class InMemoryPersistenceStore extends SessionPersistenceStore {
  public records: Record<string, PersistedSessionRecord> = {};

  constructor() {
    super("ignored.json");
  }

  override async load(): Promise<
    Record<string, { threadId: string; workdir: string; lastUsedAt: number }>
  > {
    return this.records;
  }

  override async saveAll(
    records: Record<string, PersistedSessionRecord>,
  ): Promise<void> {
    this.records = { ...records };
  }
}

describe("CodexSessionManager", () => {
  it("persists model settings before the first turn, isolates sessions, and clears them on reset", async () => {
    const runtime = new FakeRuntime();
    const sendTurn = vi.spyOn(runtime, "sendTurn");
    const store = new InMemoryPersistenceStore();
    const manager = new CodexSessionManager(runtime, "/repo", store, {});
    await manager.setModelSetting("a", "/repo", "reasoningLevel", "high");
    await manager.setModelSetting("a", "/repo", "model", "gpt-example");
    await manager.setModelSetting("a", "/repo", "serviceTier", "fast");
    const restored = new CodexSessionManager(
      runtime,
      "/repo",
      store,
      await store.load(),
    );
    const run = (key: string) =>
      restored.enqueueTurn(key, {
        messageId: "message",
        channelId: key,
        input: "question",
        requestedAt: Date.now(),
      });
    await run("a");
    await run("b");
    await restored.setModelSetting("a", "/repo", "reasoningLevel", undefined);
    await run("a");
    await restored.setModelSetting("a", "/repo", "reasoningLevel", "high");
    await restored.resetSession("a");
    await run("a");
    expect(sendTurn.mock.calls.map((args) => (args as unknown[])[9])).toEqual([
      { reasoningLevel: "high", model: "gpt-example", serviceTier: "fast" },
      {},
      { model: "gpt-example", serviceTier: "fast" },
      {},
    ]);
  });

  it("steers only the expected active request from the same author", async () => {
    const runtime = Object.assign(new FakeRuntime(), {
      steerTurn: async () => true,
    });
    const manager = new CodexSessionManager(
      runtime,
      "C:/workdir",
      new InMemoryPersistenceStore(),
      {},
    );
    await manager.enqueueTurn(
      "channel-1",
      {
        messageId: "text-turn",
        authorId: "alice",
        channelId: "a",
        input: "first",
        requestedAt: Date.now(),
      },
      async () => {
        await expect(
          manager.steerTurn("channel-1", "alice", "update", "voice-turn"),
        ).resolves.toBe(false);
        await expect(
          manager.steerTurn("channel-1", "bob", "update", "text-turn"),
        ).resolves.toBe(false);
        await expect(
          manager.steerTurn("channel-1", "alice", "update", "text-turn"),
        ).resolves.toBe(true);
      },
    );
  });

  it("serializes turns per channel", async () => {
    const runtime = new FakeRuntime();
    const store = new InMemoryPersistenceStore();
    const manager = new CodexSessionManager(runtime, "C:/workdir", store, {});

    const first = manager.enqueueTurn("channel-1", {
      messageId: "1",
      channelId: "a",
      input: "first",
      requestedAt: Date.now(),
    });
    const second = manager.enqueueTurn("channel-1", {
      messageId: "2",
      channelId: "a",
      input: "second",
      requestedAt: Date.now(),
    });

    await expect(first).resolves.toEqual({ text: "reply:first" });
    await expect(second).resolves.toEqual({ text: "reply:second" });
    expect(runtime.prompts).toEqual(["first", "second"]);
  });

  it("isolates sessions between channels", async () => {
    const runtime = new FakeRuntime();
    const store = new InMemoryPersistenceStore();
    const manager = new CodexSessionManager(runtime, "C:/workdir", store, {});

    await manager.enqueueTurn("channel-1", {
      messageId: "1",
      channelId: "a",
      input: "first",
      requestedAt: Date.now(),
    });
    await manager.enqueueTurn("channel-2", {
      messageId: "2",
      channelId: "b",
      input: "second",
      requestedAt: Date.now(),
    });

    expect(runtime.prompts).toEqual(["first", "second"]);
  });

  it("resets and recreates the session", async () => {
    const runtime = new FakeRuntime();
    const store = new InMemoryPersistenceStore();
    const manager = new CodexSessionManager(runtime, "C:/workdir", store, {});

    await manager.enqueueTurn("channel-1", {
      messageId: "1",
      channelId: "a",
      input: "first",
      requestedAt: Date.now(),
    });

    await manager.resetSession("channel-1");

    await manager.enqueueTurn("channel-1", {
      messageId: "2",
      channelId: "a",
      input: "second",
      requestedAt: Date.now(),
    });

    expect(runtime.closedSessionIds).toEqual(["session-1"]);
    expect(runtime.prompts).toEqual(["first", "second"]);
  });

  it("persists the resolved thread id after a turn", async () => {
    const runtime = new FakeRuntime();
    const store = new InMemoryPersistenceStore();
    const manager = new CodexSessionManager(runtime, "C:/workdir", store, {});

    await manager.enqueueTurn("channel-1", {
      messageId: "1",
      channelId: "a",
      input: "first",
      requestedAt: Date.now(),
    });

    expect(store.records["channel-1"]?.threadId).toBe("thread-1");
  });

  it("forwards user-facing progress from the runtime", async () => {
    const runtime = new FakeRuntime();
    const store = new InMemoryPersistenceStore();
    const manager = new CodexSessionManager(runtime, "C:/workdir", store, {});
    const progress: string[] = [];

    await manager.enqueueTurn(
      "channel-1",
      {
        messageId: "1",
        channelId: "a",
        input: "first",
        requestedAt: Date.now(),
      },
      (update) => {
        progress.push(update.text);
      },
    );

    expect(progress).toEqual(["ユーザー向けの進捗"]);
  });
});
