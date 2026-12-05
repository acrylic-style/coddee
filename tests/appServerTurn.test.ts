import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { appServerTurn } from "../src/runtime/appServerTurn.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("../src/runtime/codexCliPath.js", () => ({
  codexCliPath: () => "codex.js",
}));

it.each(["user", "auto_review"] as const)(
  "uses reviewer %s and routes approval and attachment requests",
  async (reviewer) => {
    const threadId = "thread";
    const permissions = { fileSystem: { write: ["/outside/memory"] } };
    const attachmentArgs = {
      messageId: "123456789012345678",
      attachment: "report.zip",
    };
    const requests = [
      {
        method: "item/permissions/requestApproval",
        params: { threadId, permissions },
      },
      {
        method: "item/permissions/requestApproval",
        params: { threadId, permissions },
      },
      {
        method: "item/fileChange/requestApproval",
        params: { threadId, itemId: "patch" },
      },
      {
        method: "applyPatchApproval",
        params: {
          conversationId: threadId,
          fileChanges: { "/outside/note": {} },
        },
      },
      {
        method: "execCommandApproval",
        params: { conversationId: threadId, command: ["pwd"] },
      },
      {
        method: "item/tool/call",
        params: {
          threadId,
          tool: "download_discord_attachment",
          arguments: attachmentArgs,
        },
      },
    ];
    const stdout = new PassThrough();
    const responses: object[] = [];
    let threadParams: unknown;
    let turnParams: unknown;
    const emit = (event: object) => {
      queueMicrotask(() => stdout.write(JSON.stringify(event) + "\n"));
    };
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        const event = JSON.parse(chunk.toString());
        if (event.method === "initialize") emit({ id: 1, result: {} });
        if (event.method === "thread/start") {
          threadParams = event.params;
          emit({ id: 2, result: { thread: { id: threadId } } });
        }
        if (event.method === "turn/start") {
          turnParams = event.params;
          requests.forEach((request, index) =>
            emit({ ...request, id: 100 + index }),
          );
        }
        if (event.id >= 100) {
          responses.push(event);
          if (responses.length === requests.length) {
            emit({
              method: "turn/completed",
              params: { turn: { status: "completed" } },
            });
          }
        }
        callback();
      },
    });
    spawn.mockReturnValue({ stdout, stdin, on: vi.fn(), kill: vi.fn() });
    const approve = vi
      .fn()
      .mockResolvedValue(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const download = vi.fn().mockResolvedValue('{"path":"/tmp/report.zip"}');

    await Array.fromAsync(
      appServerTurn(
        process.cwd(),
        null,
        "test",
        approve,
        undefined,
        reviewer,
        undefined,
        download,
        false,
        undefined,
        undefined,
        undefined,
        {
          reasoningLevel: "high",
          model: "gpt-example",
          serviceTier: "standard",
        },
      ),
    );

    expect(turnParams).toMatchObject({
      effort: "high",
      model: "gpt-example",
      serviceTierForTurn: "default",
    });
    expect(threadParams).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: reviewer,
      dynamicTools: [
        expect.objectContaining({ name: "download_discord_attachment" }),
      ],
    });
    expect(download).toHaveBeenCalledExactlyOnceWith(attachmentArgs);
    expect(approve).toHaveBeenCalledTimes(5);
    expect(approve).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("/outside/memory"),
    );
    expect(approve).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining("patch"),
    );
    expect(approve).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining("/outside/note"),
    );
    expect(approve).toHaveBeenNthCalledWith(
      5,
      expect.stringContaining('["pwd"]'),
    );
    expect(responses).toEqual([
      { id: 100, result: { permissions, scope: "turn" } },
      { id: 101, result: { permissions: {}, scope: "turn" } },
      { id: 102, result: { decision: "accept" } },
      { id: 103, result: { decision: "approved" } },
      { id: 104, result: { decision: "approved" } },
      {
        id: 105,
        result: {
          success: true,
          contentItems: [
            { type: "inputText", text: '{"path":"/tmp/report.zip"}' },
          ],
        },
      },
    ]);
  },
);

it("sends additional instructions to the current turn and clears steering on completion", async () => {
  const stdout = new PassThrough();
  const emit = (event: object) => {
    queueMicrotask(() => stdout.write(JSON.stringify(event) + "\n"));
  };
  const steerRequest = vi.fn();
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      const event = JSON.parse(chunk.toString());
      if (event.method === "initialize") emit({ id: 1, result: {} });
      if (event.method === "thread/start") {
        emit({ id: 2, result: { thread: { id: "thread" } } });
      }
      if (event.method === "turn/start") {
        emit({ method: "turn/started", params: { turn: { id: "active" } } });
      }
      if (event.method === "turn/steer") {
        steerRequest(event.params);
        emit({ id: event.id, result: { turnId: "active" } });
        emit({
          method: "turn/completed",
          params: { turn: { id: "active", status: "completed" } },
        });
      }
      callback();
    },
  });
  spawn.mockReturnValue({ stdout, stdin, on: vi.fn(), kill: vi.fn() });
  const registerSteering = vi.fn<
    (steer?: (text: string) => Promise<boolean>) => void
  >((steer) => {
    if (steer) void steer("テストも実行して");
  });

  await Array.fromAsync(
    appServerTurn(
      process.cwd(),
      null,
      "test",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      registerSteering,
    ),
  );

  expect(steerRequest).toHaveBeenCalledExactlyOnceWith({
    threadId: "thread",
    expectedTurnId: "active",
    input: [{ type: "text", text: "テストも実行して" }],
  });
  expect(registerSteering).toHaveBeenLastCalledWith(undefined);
});

it("waits for native Goal continuation and reports the final state", async () => {
  const stdout = new PassThrough();
  const objective = "実装してテストを通す";
  const emit = (event: object) => {
    queueMicrotask(() => stdout.write(JSON.stringify(event) + "\n"));
  };
  const finishTurn = (id: string) => {
    emit({ method: "turn/started", params: { turn: { id } } });
    emit({
      method: "turn/completed",
      params: { turn: { id, status: "completed" } },
    });
  };
  const requests: object[] = [];
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      const event = JSON.parse(chunk.toString());
      requests.push(event);
      if (event.method === "initialize") emit({ id: event.id, result: {} });
      if (event.method === "thread/start") {
        emit({ id: event.id, result: { thread: { id: "thread" } } });
      }
      if (event.method === "thread/goal/set") {
        emit({
          id: event.id,
          result: { goal: { status: "active", objective } },
        });
        finishTurn("first");
        finishTurn("second");
      }
      if (event.method === "thread/goal/get") {
        emit({
          id: event.id,
          result: { goal: { status: "complete", objective } },
        });
      }
      callback();
    },
  });
  const kill = vi.fn();
  spawn.mockReturnValue({ stdout, stdin, on: vi.fn(), kill });
  const onStatus = vi.fn();
  const events = await Array.fromAsync(
    appServerTurn(
      process.cwd(),
      null,
      "",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {
        command: { action: "start", objective },
        onStatus,
        registerControl: vi.fn(),
      },
    ),
  );

  expect(requests).toContainEqual(
    expect.objectContaining({
      method: "thread/goal/set",
      params: {
        threadId: "thread",
        objective,
        status: "active",
        origin: "user",
      },
    }),
  );
  expect(requests).not.toContainEqual(
    expect.objectContaining({ method: "turn/start" }),
  );
  expect(events.filter(({ type }) => type === "turn.started")).toHaveLength(2);
  expect(onStatus).toHaveBeenLastCalledWith(`Goal (complete)\n${objective}`);
  expect(kill).toHaveBeenCalledOnce();
});
