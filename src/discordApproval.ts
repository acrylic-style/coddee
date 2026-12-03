import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import type { Logger } from "./logger.js";

export function createDiscordApproval(logger: Logger) {
  return (
      authorId: string,
      send: (options: MessageCreateOptions) => Promise<Message>,
    ) =>
    async (operation: string): Promise<boolean> => {
      try {
        const heading = "Codexがサンドボックス外の操作の承認を求めています。";
        const content = heading + "\n" + operation;
        const approval = await send({
          ...(content.length <= 2_000
            ? { content }
            : {
                content:
                  heading + "\n操作の詳細は添付ファイルをご確認ください。",
                files: [
                  { attachment: Buffer.from(operation), name: "approval.txt" },
                ],
              }),
          allowedMentions: { parse: [] },
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId("text-codex-approve")
                .setLabel("承認")
                .setStyle(ButtonStyle.Success),
              new ButtonBuilder()
                .setCustomId("text-codex-deny")
                .setLabel("却下")
                .setStyle(ButtonStyle.Secondary),
            ),
          ],
        });
        const decision = await approval
          .awaitMessageComponent({
            time: 120_000,
            filter: (interaction) =>
              interaction.isButton() &&
              interaction.user.id === authorId &&
              ["text-codex-approve", "text-codex-deny"].includes(
                interaction.customId,
              ),
          })
          .catch(() => null);
        const approved = decision?.customId === "text-codex-approve";
        if (decision) {
          await decision.update({
            content: approved ? "承認されました。" : "却下されました。",
            components: [],
          });
          if (approved) {
            setTimeout(() => {
              void approval.delete().catch((error: unknown) => {
                logger.warn("Failed to delete Codex approval message", {
                  error: String(error),
                });
              });
            }, 30_000).unref();
          }
        } else {
          await approval.edit({
            content: "承認の期限が切れました。",
            components: [],
          });
        }
        return approved;
      } catch (error) {
        logger.error("Text Codex approval failed", { error: String(error) });
        return false;
      }
    };
}
