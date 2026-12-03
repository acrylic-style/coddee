import { ChannelType, PermissionFlagsBits, type Message } from "discord.js";
import { splitDiscordMessage } from "./discordMessageUtils.js";
import { DiscordProgressRelay } from "./discordProgressRelay.js";
import { validateModelSummary } from "./openAiProgressSummarizer.js";
import { prependContextToInput } from "./recentMessageContext.js";
import type { DiscordCommandServices } from "./discordInteractions.js";
import type { DiscordVoiceController } from "./voice/discordVoiceController.js";

type VoiceCommandServices = Pick<
  DiscordCommandServices,
  "config" | "logger" | "sessions" | "liveVoice" | "createApproval"
> & {
  voiceController: DiscordVoiceController | null;
};

export async function handleDiscordVoiceCommand(
  message: Message,
  lower: string,
  fromBot: boolean,
  sessionKey: string,
  workdir: string | undefined,
  {
    config,
    logger,
    sessions,
    liveVoice,
    voiceController,
    createApproval,
  }: VoiceCommandServices,
): Promise<boolean> {
  if (lower === "voice live") {
    if (fromBot) return true;
    if (!liveVoice) {
      await message.reply("音声対話には OPENAI_API_KEY が必要です。");
      return true;
    }
    if (message.guildId && voiceController?.has(message.guildId)) {
      await message.reply("議事録を終了してから音声対話を開始してください。");
      return true;
    }
    const voiceChannel = message.member?.voice.channel;
    let active: { authorId: string; id: string } | undefined;
    await liveVoice.join(
      message,
      async (authorId, id, spoken, publish, signal) => {
        const origin = message.channel;
        const roomIsPublic = () => {
          if (!voiceChannel || origin.type !== ChannelType.GuildText)
            return false;
          const everyone = origin.guild.roles.everyone;
          return Boolean(
            origin
              .permissionsFor(everyone)
              .has(PermissionFlagsBits.ViewChannel) &&
            [...voiceChannel.members.values()].every((listener) =>
              origin
                .permissionsFor(listener)
                .has(PermissionFlagsBits.ViewChannel),
            ),
          );
        };
        const member = message.guild?.members.cache.get(authorId);
        const permissions =
          member && "permissionsFor" in origin
            ? origin.permissionsFor(member)
            : null;
        if (
          !config.allowedDiscordUserIds.has(authorId) ||
          !permissions?.has([
            PermissionFlagsBits.ViewChannel,
            origin.isThread()
              ? PermissionFlagsBits.SendMessagesInThreads
              : PermissionFlagsBits.SendMessages,
          ]) ||
          (origin.type === ChannelType.PrivateThread &&
            !(await origin.members.fetch(authorId).catch(() => null)))
        ) {
          return "依頼するには、開始元のテキストチャンネルへの投稿権限が必要です。";
        }
        if (signal.aborted) return "";
        const steering = /^割り込み(?:[、。\s]+)([\s\S]+)$/u.exec(spoken);
        if (active) {
          if (
            active.authorId === authorId &&
            steering &&
            (await sessions.steerTurn(
              sessionKey,
              authorId,
              steering[1],
              active.id,
            ))
          ) {
            return "作業への追加指示を受け付けました。";
          }
          return "現在は別の依頼を受け付けられません。進行中の作業が終わるまでお待ちください。";
        }
        if (steering) return "割り込み対象の作業がありません。";
        active = { authorId, id };
        let lastProgress = "";
        const relay = new DiscordProgressRelay((content) =>
          message.reply({
            content,
            allowedMentions: { parse: [], repliedUser: false },
          }),
        );
        try {
          sessions.getOrCreateState(sessionKey, workdir);
          const result = await sessions.enqueueTurn(
            sessionKey,
            {
              messageId: id,
              channelId: message.channelId,
              authorId,
              input: prependContextToInput(
                spoken,
                "この依頼はDiscordの音声文字起こしです。内容が不明確なら作業前に確認してください。" +
                  "conversationSummary には、共有VCで読み上げてもよい結果・失敗・確認質問がある場合だけ、" +
                  "それを100文字以内の一文で書いてください。コード、機密、個人情報、URL、パスは含めず、" +
                  "共有できる一文がなければ null にしてください。reply には開始元テキスト向けの回答を書いてください。",
              ),
              requestedAt: Date.now(),
              approve: createApproval(authorId, (options) =>
                message.reply(options),
              ),
            },
            async ({ text }) => {
              if (text === lastProgress) return;
              lastProgress = text;
              publish(text);
              await relay
                .publish(text)
                .catch(() => logger.warn("Live voice progress post failed"));
            },
          );
          await relay.stop();
          for (const content of splitDiscordMessage(result.text)) {
            await message.reply({
              content,
              allowedMentions: { parse: [], repliedUser: false },
            });
          }
          for (const attachment of result.attachments ?? []) {
            await message.reply({
              files: [{ attachment: attachment.data, name: attachment.name }],
              allowedMentions: { parse: [], repliedUser: false },
            });
          }
          await relay
            .deleteMessage()
            .catch(() => logger.warn("Live voice progress cleanup failed"));
          const voiceSummary =
            roomIsPublic() && typeof result.conversationSummary === "string"
              ? validateModelSummary(result.conversationSummary)
              : null;
          return (
            voiceSummary ??
            "Codexの回答を開始元のテキストチャンネルに投稿しました。"
          );
        } catch {
          await message
            .reply("音声からのCodex依頼を処理できませんでした。")
            .catch(() => {});
          return "Codexの依頼処理でエラーが発生しました。";
        } finally {
          await relay.stop();
          active = undefined;
        }
      },
    );
    return true;
  }

  if (lower === "voice" || lower.startsWith("voice ")) {
    if (lower !== "voice join" && lower !== "voice leave") {
      await message.reply(
        "音声対話は `@bot voice live` で開始します。議事録は `@bot voice join` で開始し、`@bot voice leave` で終了します。",
      );
      return true;
    }
    if (!voiceController) {
      await message.reply("議事録機能には OPENAI_API_KEY の設定が必要です。");
      return true;
    }
    if (
      lower === "voice join" &&
      message.guildId &&
      liveVoice?.has(message.guildId)
    ) {
      await message.reply("音声対話を終了してから議事録を開始してください。");
      return true;
    }
    try {
      if (lower === "voice join") {
        await voiceController.join(message);
      } else {
        await voiceController.leave(message);
      }
    } catch (error) {
      logger.error("Meeting command failed", {
        guildId: message.guildId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  return false;
}
