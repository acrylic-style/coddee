import type {
  CodexProgressCallback,
  CodexRuntimeAdapter,
  CodexTurnResult,
  GoalCommand,
  PersistedSessionRecord,
  SessionState,
  TurnRequest,
} from "./types.js";
import { SessionPersistenceStore } from "./sessionPersistenceStore.js";

export class CodexSessionManager {
  private readonly sessions = new Map<string, SessionState>();
  private readonly activeRequests = new Map<string, TurnRequest>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly persistedSessions: Record<string, PersistedSessionRecord>;

  constructor(
    private readonly runtime: CodexRuntimeAdapter,
    private readonly workdir: string,
    private readonly persistenceStore: SessionPersistenceStore,
    initialPersistedSessions: Record<string, PersistedSessionRecord>,
  ) {
    this.persistedSessions = { ...initialPersistedSessions };
  }

  getOrCreateState(sessionKey: string, workdir = this.workdir): SessionState {
    const existing = this.sessions.get(sessionKey);
    if (existing) {
      return existing;
    }

    const created: SessionState = {
      sessionKey,
      sessionId: null,
      persistedThreadId: this.persistedSessions[sessionKey]?.threadId ?? null,
      busy: false,
      pendingTurns: [],
      currentWorkdir: this.persistedSessions[sessionKey]?.workdir ?? workdir,
      lastUsedAt: this.persistedSessions[sessionKey]?.lastUsedAt ?? Date.now(),
    };
    this.sessions.set(sessionKey, created);
    return created;
  }

  async enqueueTurn(
    sessionKey: string,
    turn: TurnRequest,
    onProgress?: CodexProgressCallback,
  ): Promise<CodexTurnResult> {
    const state = this.getOrCreateState(sessionKey);
    state.pendingTurns.push(turn);
    state.lastUsedAt = Date.now();
    return this.enqueueSequential(sessionKey, () =>
      this.runSpecificTurn(state, turn, onProgress),
    );
  }

  async steerTurn(
    sessionKey: string,
    authorId: string,
    text: string,
    expectedMessageId?: string,
  ): Promise<boolean> {
    const active = this.activeRequests.get(sessionKey);
    const sessionId = this.sessions.get(sessionKey)?.sessionId;
    if (
      !sessionId ||
      active?.authorId !== authorId ||
      (expectedMessageId !== undefined &&
        active.messageId !== expectedMessageId)
    ) {
      return false;
    }
    return this.runtime.steerTurn?.(sessionId, text) ?? false;
  }

  controlActiveGoal(
    sessionKey: string,
    authorId: string,
    command: GoalCommand,
  ) {
    const sessionId = this.sessions.get(sessionKey)?.sessionId;
    const owner = this.activeRequests.get(sessionKey)?.authorId;
    if (!sessionId || !owner) return;
    if (command.action !== "status" && owner !== authorId)
      return Promise.resolve(
        "進行中の Goal を操作できるのは、開始したユーザーです。",
      );
    return this.runtime.controlGoal?.(sessionId, command);
  }

  async resetSession(
    sessionKey: string,
    workdir = this.workdir,
  ): Promise<void> {
    await this.enqueueSequential(sessionKey, async () => {
      const state = this.getOrCreateState(sessionKey, workdir);

      if (state.sessionId) {
        await this.runtime.closeSession(state.sessionId);
      }

      state.sessionId = null;
      state.persistedThreadId = null;
      state.busy = false;
      state.lastUsedAt = Date.now();
      delete this.persistedSessions[sessionKey];
      await this.persistenceStore.saveAll(this.persistedSessions);
    });
  }

  async getStatus(sessionKey: string): Promise<{
    hasSession: boolean;
    busy: boolean;
    workdir: string;
    ok: boolean;
  }> {
    const state = this.sessions.get(sessionKey);
    if (!state) {
      return {
        hasSession: false,
        busy: false,
        workdir: this.workdir,
        ok: false,
      };
    }

    const ok = state.sessionId
      ? (await this.runtime.getStatus(state.sessionId)).ok
      : false;
    return {
      hasSession: Boolean(state.sessionId),
      busy: state.busy,
      workdir: state.currentWorkdir,
      ok,
    };
  }

  private async enqueueSequential<T>(
    sessionKey: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.queues.get(sessionKey) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => gate);

    this.queues.set(sessionKey, queued);

    await previous;
    try {
      return await task();
    } finally {
      if (release) {
        release();
      }
      if (this.queues.get(sessionKey) === queued) {
        this.queues.delete(sessionKey);
      }
    }
  }

  private async runSpecificTurn(
    state: SessionState,
    turn: TurnRequest,
    onProgress?: CodexProgressCallback,
  ): Promise<CodexTurnResult> {
    const queueIndex = state.pendingTurns.findIndex(
      (entry) => entry.messageId === turn.messageId,
    );
    if (queueIndex === -1) {
      return { text: "" };
    }

    state.busy = true;
    this.activeRequests.set(state.sessionKey, turn);

    try {
      let startedFromPersistedThread = false;
      if (!state.sessionId) {
        const session = await this.runtime.startSession(
          state.currentWorkdir,
          state.persistedThreadId ?? undefined,
        );
        state.sessionId = session.sessionId;
        startedFromPersistedThread = Boolean(state.persistedThreadId);
      }

      let result;
      try {
        result = await this.runtime.sendTurn(
          state.sessionId,
          turn.input,
          onProgress,
          turn.approve,
          turn.protectedFetch,
          turn.messageHistory,
          turn.discordAttachmentDownload,
          turn.goal,
          turn.goal ? (id) => this.persistThread(state, id) : undefined,
        );
      } catch (error) {
        if (
          !startedFromPersistedThread ||
          turn.goal ||
          turn.approve ||
          turn.protectedFetch
        ) {
          throw error;
        }

        await this.runtime.closeSession(state.sessionId);
        state.sessionId = null;
        state.persistedThreadId = null;
        delete this.persistedSessions[state.sessionKey];
        await this.persistenceStore.saveAll(this.persistedSessions);

        const freshSession = await this.runtime.startSession(
          state.currentWorkdir,
        );
        state.sessionId = freshSession.sessionId;
        result = await this.runtime.sendTurn(
          state.sessionId,
          turn.input,
          onProgress,
          turn.approve,
          turn.protectedFetch,
          turn.messageHistory,
          turn.discordAttachmentDownload,
        );
      }

      return result;
    } finally {
      this.activeRequests.delete(state.sessionKey);
      state.pendingTurns.splice(state.pendingTurns.indexOf(turn), 1);
      state.lastUsedAt = Date.now();
      state.busy = false;
      const persistedThreadId =
        state.sessionId && this.runtime.getPersistentThreadId(state.sessionId);
      if (persistedThreadId) {
        await this.persistThread(state, persistedThreadId);
      }
    }
  }
  private async persistThread(state: SessionState, threadId: string) {
    state.persistedThreadId = threadId;
    this.persistedSessions[state.sessionKey] = {
      threadId,
      workdir: state.currentWorkdir,
      lastUsedAt: Date.now(),
    };
    await this.persistenceStore.saveAll(this.persistedSessions);
  }
}
