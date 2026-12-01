import type { Message } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { DiscordProgressRelay } from "../src/discordProgressRelay.js";

describe("DiscordProgressRelay", () => {
  it("keeps the progress reply until explicitly deleted", async () => {
    const edit = vi.fn().mockResolvedValue(undefined);
    const deleteMessage = vi.fn().mockResolvedValue(undefined);
    const sendInitial = vi
      .fn()
      .mockResolvedValue({ edit, delete: deleteMessage } as unknown as Message);
    const relay = new DiscordProgressRelay(sendInitial, 1_500);

    await relay.publish("調査しています…");
    await relay.stop();
    await relay.publish("完了しました。");

    expect(sendInitial).toHaveBeenCalledOnce();
    expect(sendInitial).toHaveBeenCalledWith("調査しています…");
    expect(edit).not.toHaveBeenCalled();
    expect(deleteMessage).not.toHaveBeenCalled();

    await relay.deleteMessage();
    expect(deleteMessage).toHaveBeenCalledOnce();
  });

  it("does not create a message when no progress was published", async () => {
    const sendInitial = vi.fn();
    const relay = new DiscordProgressRelay(sendInitial, 1_500);

    await relay.stop();
    await relay.deleteMessage();
    expect(sendInitial).not.toHaveBeenCalled();
  });

  it("coalesces rapid progress updates", async () => {
    vi.useFakeTimers();
    const edit = vi.fn().mockResolvedValue(undefined);
    const sendInitial = vi
      .fn()
      .mockResolvedValue({ edit } as unknown as Message);
    const relay = new DiscordProgressRelay(sendInitial, 1_500);

    await relay.publish("調査中です…");
    await relay.publish("編集中です…");
    await relay.publish("確認中です…");
    await vi.advanceTimersByTimeAsync(1_500);

    expect(edit).toHaveBeenCalledOnce();
    expect(edit).toHaveBeenCalledWith({
      content: "確認中です…",
      allowedMentions: { parse: [], repliedUser: false },
    });
    vi.useRealTimers();
  });
});
