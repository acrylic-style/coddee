import {
  Client,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import { createDiscordAttachmentTool } from "./discordAttachmentTool.js";
import { ChannelWorkdirs } from "./channelWorkdirs.js";
import { splitDiscordMessage } from "./discordMessageUtils.js";
import { DiscordProgressRelay } from "./discordProgressRelay.js";
import { Logger } from "./logger.js";
import { createMessageHistory } from "./recentMessageContext.js";
import { CodexSessionManager } from "./sessionManager.js";
import { ReminderStore } from "./reminderStore.js";
import { createCloudflareAccessFetch } from "./cloudflareAccessFetch.js";
import { DiscordLiveController } from "./voice/discordLiveController.js";
import {
  REASONING_LEVELS,
  SERVICE_TIERS,
  type ServiceTier,
  type ReasoningLevel,
  type GoalCommand,
} from "./types.js";
import type { AppConfig } from "./config.js";
import type { createDiscordApproval } from "./discordApproval.js";

const sessionSettingCommands = [
  {
    name: "reasoning",
    field: "reasoningLevel",
    option: "level",
    label: "推論レベル",
    description: "省略すると現在の設定を表示",
    choices: ["default", ...REASONING_LEVELS],
    valid: (value: string) =>
      value === "default" || REASONING_LEVELS.some((level) => level === value),
  },
  {
    name: "model",
    field: "model",
    option: "id",
    label: "モデル",
    description: "モデルID、または既定に戻す default",
    choices: undefined,
    valid: (value: string) =>
      /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value),
  },
  {
    name: "service-tier",
    field: "serviceTier",
    option: "tier",
    label: "サービスティア",
    description: "省略すると現在の設定を表示",
    choices: SERVICE_TIERS,
    valid: (value: string) => SERVICE_TIERS.some((tier) => tier === value),
  },
] as const;

export interface DiscordCommandServices {
  client: Client;
  config: AppConfig;
  logger: Logger;
  sessions: CodexSessionManager;
  textReadSessions: CodexSessionManager;
  channelWorkdirs: ChannelWorkdirs;
  reminderStore: ReminderStore;
  liveVoice: DiscordLiveController | null;
  protectedFetchEnabled: boolean;
  accessFetch: ReturnType<typeof createCloudflareAccessFetch>;
  discordSessionKey: (channelId: string, revision?: string) => string;
  createApproval: ReturnType<typeof createDiscordApproval>;
}

export function registerDiscordInteractions({
  client,
  config,
  logger,
  sessions,
  textReadSessions,
  channelWorkdirs,
  reminderStore,
  liveVoice,
  protectedFetchEnabled,
  accessFetch,
  discordSessionKey,
  createApproval,
}: DiscordCommandServices): void {
  client.on("interactionCreate", async (interaction) => {
    if (
      interaction.isButton() &&
      interaction.customId.startsWith("coddee-live:")
    ) {
      await liveVoice
        ?.button(interaction)
        .catch(() => logger.warn("Live voice button failed"));
      return;
    }

    if (
      !interaction.isChatInputCommand() ||
      !["workdir", "goal", "reasoning", "model", "service-tier"].includes(
        interaction.commandName,
      )
    )
      return;
    if (!config.allowedDiscordUserIds.has(interaction.user.id)) {
      await interaction.reply({
        content: "この Bot の利用は許可ユーザーに限定されています。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const setting = sessionSettingCommands.find(
      (entry) => entry.name === interaction.commandName,
    );
    if (setting) {
      try {
        const value = interaction.options.getString(setting.option)?.trim();
        if (value !== undefined && !setting.valid(value)) {
          await interaction.editReply("指定した設定値を使用できません。");
          return;
        }
        const readOnly = interaction.options.getBoolean("read_only") ?? false;
        const manager = readOnly ? textReadSessions : sessions;
        const override = await channelWorkdirs.get(interaction.channelId);
        const key = discordSessionKey(
          interaction.channelId,
          override?.revision,
        );
        if (value !== undefined) {
          await manager.setModelSetting(
            key,
            override?.workdir,
            setting.field,
            setting.name !== "service-tier" && value === "default"
              ? undefined
              : value,
          );
        }
        const current = manager.getOrCreateState(key, override?.workdir)[
          setting.field
        ];
        await interaction.editReply(
          `${readOnly ? "読み取り専用" : "通常"}セッションの${setting.label}は \`${current ?? "default"}\` です。`,
        );
      } catch (error) {
        logger.error("Session setting command failed", {
          command: setting.name,
          error: String(error),
        });
        await interaction.editReply("セッション設定を処理できませんでした。");
      }
      return;
    }
    if (interaction.commandName === "goal") {
      const subcommand = interaction.options.getSubcommand();
      const objective =
        interaction.options.getString("objective")?.trim() ?? "";
      const goal: GoalCommand =
        subcommand === "start"
          ? { action: "start", objective }
          : subcommand === "pause" ||
              subcommand === "resume" ||
              subcommand === "clear"
            ? { action: subcommand }
            : { action: "status" };
      const channel = interaction.channel;
      if (!channel?.isSendable() || (goal.action === "start" && !objective)) {
        await interaction.editReply(
          "送信可能なチャンネルで、空欄以外の完了条件を指定してください。",
        );
        return;
      }
      const authorId = interaction.user.id;
      const channelId = interaction.channelId;
      const running = goal.action === "start" || goal.action === "resume";
      const progress = new DiscordProgressRelay((content) =>
        channel.send({ content, allowedMentions: { parse: [] } }),
      );
      const attachmentTool = createDiscordAttachmentTool(interaction);
      let acknowledged = false;
      try {
        const override = await channelWorkdirs.get(channelId);
        const sessionKey = discordSessionKey(channelId, override?.revision);
        sessions.getOrCreateState(sessionKey, override?.workdir);
        const active = sessions.controlActiveGoal(sessionKey, authorId, goal);
        if (active) {
          const [content, ...rest] = splitDiscordMessage(await active);
          await interaction.editReply({
            content,
            allowedMentions: { parse: [] },
          });
          for (const chunk of rest) {
            await interaction.followUp({
              content: chunk,
              flags: MessageFlags.Ephemeral,
              allowedMentions: { parse: [] },
            });
          }
          return;
        }
        if (running) {
          await interaction.editReply(
            "Goal の依頼を受け付けました。進捗と結果はこのチャンネルに投稿します。",
          );
          acknowledged = true;
        }
        const getHistory = createMessageHistory({
          id: interaction.id,
          channel,
        });
        const result = await sessions.enqueueTurn(
          sessionKey,
          {
            goal,
            input: "",
            messageId: interaction.id,
            authorId,
            channelId,
            requestedAt: interaction.createdTimestamp,
            approve: createApproval(authorId, (options) =>
              channel.send(options),
            ),
            messageHistory: (args) => {
              if (
                interaction.inGuild() &&
                !interaction.memberPermissions?.has([
                  PermissionFlagsBits.ViewChannel,
                  PermissionFlagsBits.ReadMessageHistory,
                ])
              ) {
                throw new RangeError(
                  "このチャンネルのメッセージ履歴を読む権限がありません。",
                );
              }
              return getHistory(args);
            },
            discordAttachmentDownload: attachmentTool.call,
            protectedFetch: protectedFetchEnabled
              ? async (url) => {
                  const requestedUrls =
                    objective.match(/https:\/\/[^\s<>`"']+/gu) ?? [];
                  if (
                    !requestedUrls.some(
                      (value) =>
                        value === url ||
                        value.replace(/[)\]、。,.]+$/u, "") === url,
                    )
                  ) {
                    throw new Error("完了条件にあるURLを指定してください。");
                  }
                  const body = await accessFetch(url);
                  await interaction.user.send({
                    files: [
                      {
                        attachment: Buffer.from(body || "応答本文は空でした。"),
                        name: "page.md",
                      },
                    ],
                  });
                  return body;
                }
              : undefined,
          },
          async ({ text }) => {
            await progress.publish(text).catch((error: unknown) =>
              logger.warn("Failed to relay Goal progress", {
                channelId,
                error: String(error),
              }),
            );
          },
        );
        const chunks = splitDiscordMessage(result.text);
        if (!acknowledged) {
          const content = chunks.shift();
          await interaction.editReply({
            content,
            allowedMentions: { parse: [] },
          });
        }
        for (const content of chunks) {
          if (acknowledged)
            await channel.send({ content, allowedMentions: { parse: [] } });
          else
            await interaction.followUp({
              content,
              flags: MessageFlags.Ephemeral,
              allowedMentions: { parse: [] },
            });
        }
      } catch (error) {
        logger.error("Discord Goal command failed", {
          channelId,
          authorId,
          error: String(error),
        });
        const content = "Goal の処理中にエラーが発生しました。";
        if (acknowledged) await channel.send(content);
        else await interaction.editReply(content);
      } finally {
        await progress.stop();
        await Promise.allSettled([
          progress.deleteMessage(),
          attachmentTool.cleanup(),
        ]);
      }
      return;
    }
    try {
      const requested = interaction.options.getString("path", true).trim();
      if (!requested) throw new Error("Empty workdir");
      const { workdir } = await channelWorkdirs.set(
        interaction.channelId,
        requested,
      );
      await interaction.editReply({
        content: `このチャンネルの作業ディレクトリを変更しました。\n${workdir}`,
        allowedMentions: { parse: [] },
      });
    } catch {
      await interaction.editReply(
        "許可されたルート内にある、実在するディレクトリを指定してください。",
      );
    }
  });

  client.once("clientReady", () => {
    for (const setting of sessionSettingCommands) {
      void client.application?.commands
        .create(
          new SlashCommandBuilder()
            .setName(setting.name)
            .setDescription(`このセッションの${setting.label}を確認・変更する`)
            .addStringOption((option) => {
              option
                .setName(setting.option)
                .setDescription(setting.description);
              if (setting.choices) {
                option.addChoices(
                  ...setting.choices.map((value) => ({ name: value, value })),
                );
              }
              return option;
            })
            .addBooleanOption((option) =>
              option
                .setName("read_only")
                .setDescription("読み取り専用セッションを対象にする"),
            ),
        )
        .catch((error: unknown) =>
          logger.error("Failed to register session setting command", {
            command: setting.name,
            error: String(error),
          }),
        );
    }

    void client.application?.commands
      .create(
        new SlashCommandBuilder()
          .setName("workdir")
          .setDescription("このチャンネルのCodex作業ディレクトリを変更する")
          .addStringOption((option) =>
            option
              .setName("path")
              .setDescription("絶対パス、または許可ルートからの相対パス")
              .setRequired(true),
          ),
      )
      .catch((error: unknown) =>
        logger.error("Failed to register /workdir", { error: String(error) }),
      );

    void client.application?.commands
      .create(
        new SlashCommandBuilder()
          .setName("goal")
          .setDescription("このチャンネルの Codex Goal を操作")
          .addSubcommand((command) =>
            command
              .setName("start")
              .setDescription("完了条件を指定して開始")
              .addStringOption((option) =>
                option
                  .setName("objective")
                  .setDescription("実現したい結果と確認方法")
                  .setRequired(true),
              ),
          )
          .addSubcommand((command) =>
            command.setName("status").setDescription("現在の Goal を確認"),
          )
          .addSubcommand((command) =>
            command.setName("pause").setDescription("自動継続を一時停止"),
          )
          .addSubcommand((command) =>
            command.setName("resume").setDescription("Goal を再開"),
          )
          .addSubcommand((command) =>
            command.setName("clear").setDescription("Goal を解除"),
          ),
      )
      .catch((error: unknown) =>
        logger.error("Failed to register /goal", { error: String(error) }),
      );

    logger.info("Discord bot ready", {
      botUserId: client.user?.id,
    });

    const checkReminders = async (): Promise<void> => {
      const due = await reminderStore.claimDue(
        new Date(),
        config.reminderTimeZone,
      );
      for (const reminder of due) {
        let delivered = false;
        try {
          const channel = await client.channels.fetch(reminder.channelId);
          if (!channel?.isTextBased() || !("send" in channel)) {
            throw new Error("Reminder channel is not sendable");
          }
          await channel.send(`⏰ ${reminder.message}`);
          delivered = true;
          logger.info("Delivered reminder", {
            reminderId: reminder.id,
            channelId: reminder.channelId,
          });
        } catch (error) {
          logger.error("Failed to deliver reminder", {
            reminderId: reminder.id,
            channelId: reminder.channelId,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          await reminderStore.completeDelivery(reminder.id, delivered);
        }
      }
    };

    const runReminderCheck = () => {
      void checkReminders().catch((error) => {
        logger.error("Reminder check failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    runReminderCheck();
    setInterval(runReminderCheck, 60_000);
  });
}
