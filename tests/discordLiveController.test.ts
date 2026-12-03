import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ButtonInteraction, Message } from "discord.js";
import type { ServerEvent } from "openai/resources/live/live";
import { expect, it, vi } from "vitest";
import { DiscordLiveController } from "../src/voice/discordLiveController.js";

const mocks = vi.hoisted(() => ({
  join: vi.fn(),
  ready: vi.fn(() => Promise.resolve()),
  play: vi.fn(),
  stop: vi.fn(),
  send: vi.fn(),
  update: vi.fn(),
  close: vi.fn(),
  event: undefined as ((event: ServerEvent) => void) | undefined,
}));

vi.mock("@discordjs/voice", () => ({
  createAudioPlayer: () =>
    Object.assign(new EventEmitter(), { play: mocks.play, stop: mocks.stop }),
  createAudioResource: (source: PassThrough) => source,
  EndBehaviorType: { AfterSilence: "silence" },
  StreamType: { Raw: "raw" },
  VoiceConnectionStatus: {
    Ready: "ready",
    Disconnected: "disconnected",
    Destroyed: "destroyed",
  },
  entersState: vi.fn(),
  getVoiceConnection: vi.fn(),
  joinVoiceChannel: mocks.join,
}));

vi.mock("prism-media", () => ({
  default: { opus: { Decoder: PassThrough } },
}));

vi.mock("../src/voice/gptLiveSession.js", () => ({
  GptLiveSession: class {
    ready = mocks.ready();
    appendAudio = mocks.send;
    appendUpdate = mocks.update;
    close = mocks.close;

    constructor(_key: string, onEvent: typeof mocks.event) {
      mocks.event = onEvent;
    }
  },
}));

it("gates input, attributes delayed work to its original speaker, and closes while Codex is running", async () => {
  vi.useFakeTimers();
  try {
    const alice = new PassThrough();
    const bob = new PassThrough();
    const subscribe = vi.fn((id) => (id === "alice" ? alice : bob));
    const connection = Object.assign(new EventEmitter(), {
      state: { status: "ready" },
      receiver: { subscribe },
      subscribe: vi.fn(),
      destroy: vi.fn(),
    });
    mocks.join.mockReturnValue(connection);
    mocks.send.mockReturnValue(true);
    const panel = { edit: vi.fn().mockResolvedValue(undefined) };
    const channel = {
      id: "voice",
      guild: { id: "guild" },
      send: vi.fn().mockResolvedValue(panel),
      members: new Map(
        ["alice", "bob"].map((id) => [
          id,
          { displayName: id, user: { bot: false } },
        ]),
      ),
    };
    const message = {
      member: { voice: { channel } },
      author: { id: "alice" },
      channel: { isVoiceBased: () => false },
      reply: vi.fn().mockResolvedValue(undefined),
    };
    let finish!: (result: string) => void;
    const delegate = vi.fn((_user, _id, _text, progress) => {
      progress("Checking files");
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    const controller = new DiscordLiveController(
      "test",
      new Set(["alice", "bob"]),
    );
    await controller.join(message as unknown as Message, delegate);
    const row = channel.send.mock.calls[0][0].components[0].toJSON();
    const button = async (index: number, id: string) => {
      const reply = vi.fn();
      await controller.button({
        customId: row.components[index].custom_id,
        guildId: "guild",
        user: { id },
        reply,
      } as unknown as ButtonInteraction);
      return reply.mock.calls[0][0].content;
    };
    const event = (data: unknown) => mocks.event?.(data as ServerEvent);
    event({ type: "session.started", session: { id: "session-a" } });
    event({
      type: "session.output_audio.delta",
      delta: Buffer.alloc(960).toString("base64"),
    });
    expect(mocks.play).toHaveBeenCalledOnce();
    await button(0, "alice");
    expect(mocks.stop).toHaveBeenCalled();
    expect(await button(0, "bob")).toContain("alice");
    expect(subscribe.mock.calls.map(([user]) => user)).toEqual(["alice"]);
    alice.write(Buffer.alloc(3840, 1));
    await vi.advanceTimersByTimeAsync(20);
    expect((mocks.send.mock.calls[0][0] as Buffer).readInt16LE(0)).toBe(257);
    event({
      type: "session.input_transcript.delta",
      start_ms: 0,
      end_ms: 20,
      delta: "Inspect files",
    });
    await button(1, "alice");
    await vi.advanceTimersByTimeAsync(20);
    await button(0, "bob");
    bob.write(Buffer.alloc(3840, 2));
    await vi.advanceTimersByTimeAsync(20);
    const work = {
      type: "session.delegation.created",
      offset_ms: 30,
      delegation: { id: "work", target: "client" },
    };
    event(work);
    event(work);
    await vi.advanceTimersByTimeAsync(500);
    expect(delegate).toHaveBeenCalledExactlyOnceWith(
      "alice",
      "session-a:work",
      "Inspect files",
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(mocks.update).toHaveBeenCalledWith(
      "session.thinking.append",
      "work",
      "Checking files",
    );
    await button(1, "bob");
    event({
      type: "session.delegation.created",
      offset_ms: 60,
      delegation: { id: "ambiguous", target: "client" },
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(delegate).toHaveBeenCalledOnce();
    expect(mocks.update).toHaveBeenCalledWith(
      "session.commentary.append",
      "ambiguous",
      expect.stringContaining("確認できませんでした"),
    );
    const updates = mocks.update.mock.calls.length;
    await button(2, "alice");
    expect(controller.has("guild")).toBe(false);
    expect(panel.edit).toHaveBeenCalledWith({ components: [] });
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
    finish("Done");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.update).toHaveBeenCalledTimes(updates);

    await controller.join(message as unknown as Message, delegate);
    expect(controller.has("guild")).toBe(true);
    connection.emit("disconnected");
    expect(controller.has("guild")).toBe(false);
    expect(message.reply).toHaveBeenCalledWith("音声対話の接続が切れました。");
    expect(panel.edit).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("releases the Discord connection after a failed Live startup and permits retry", async () => {
  const connection = Object.assign(new EventEmitter(), {
    state: { status: "ready" },
    subscribe: vi.fn(),
    destroy: vi.fn(),
  });
  mocks.join.mockReturnValue(connection);
  mocks.ready.mockRejectedValueOnce(new Error("Live startup failed"));
  const panel = { edit: vi.fn().mockResolvedValue(undefined) };
  const channel = {
    id: "voice",
    guild: { id: "guild" },
    send: vi.fn().mockResolvedValue(panel),
  };
  const message = {
    member: { voice: { channel } },
    author: { id: "alice" },
    channel: { isVoiceBased: () => false },
    reply: vi.fn().mockResolvedValue(undefined),
  };
  const controller = new DiscordLiveController("test", new Set(["alice"]));
  const delegate = vi.fn();
  await controller.join(message as unknown as Message, delegate);
  expect(channel.send).not.toHaveBeenCalled();
  expect(connection.destroy).toHaveBeenCalledOnce();
  expect(message.reply).toHaveBeenCalledWith(
    expect.stringContaining("開始できません"),
  );
  expect(controller.has("guild")).toBe(false);

  await controller.join(message as unknown as Message, delegate);
  expect(channel.send).toHaveBeenCalledOnce();
  expect(controller.has("guild")).toBe(true);
  connection.emit("disconnected");
  expect(controller.has("guild")).toBe(false);
});
