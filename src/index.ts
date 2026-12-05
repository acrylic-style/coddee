import { Client, GatewayIntentBits, Partials } from "discord.js";
import { serve } from "@hono/node-server";
import { loadWebConfig } from "./webConfig.js";
import { createWebStore } from "./webStore.js";
import { createWebApp } from "./webServer.js";
import { ChannelWorkdirs } from "./channelWorkdirs.js";
import { loadGitHubAppAuth } from "./githubAppAuth.js";
import { loadConfig } from "./config.js";
import { Logger } from "./logger.js";
import { OpenAiProgressSummarizer } from "./openAiProgressSummarizer.js";
import { CodexSdkRuntimeAdapter } from "./runtime/codexSdkRuntimeAdapter.js";
import { CodexSessionManager } from "./sessionManager.js";
import { SessionPersistenceStore } from "./sessionPersistenceStore.js";
import { ReminderStore } from "./reminderStore.js";
import { DiscordVoiceController } from "./voice/discordVoiceController.js";
import { createCloudflareAccessFetch } from "./cloudflareAccessFetch.js";
import { DiscordLiveController } from "./voice/discordLiveController.js";
import { ConversationMemory } from "./conversationMemory.js";
import { createDiscordApproval } from "./discordApproval.js";
import { registerDiscordInteractions } from "./discordInteractions.js";
import { registerDiscordMessages } from "./discordMessages.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const channelWorkdirs = new ChannelWorkdirs(
    "data/channel-workdirs",
    process.env.CODEX_WORKDIR_ROOT?.trim() || config.codexWorkdir,
  );
  const webConfig = loadWebConfig();
  const webStore = webConfig && createWebStore("data/web", config.codexWorkdir);
  await webStore?.load();
  const logger = new Logger(config.logLevel);
  const progressSummarizer = new OpenAiProgressSummarizer({
    apiKey: config.openAiApiKey,
    model: config.progressSummaryModel,
    logger,
  });
  const runtime = new CodexSdkRuntimeAdapter({
    logger,
    progressSummarizer,
    executionMode: "write-enabled",
    webEnabled: Boolean(webStore),
    approvalsReviewer: config.codexApprovalsReviewer,
    githubAppAuth: loadGitHubAppAuth(),
  });
  const persistenceStore = new SessionPersistenceStore(
    "data/session-state.json",
  );
  const persistedSessions = await persistenceStore.load();
  const sessions = new CodexSessionManager(
    runtime,
    config.codexWorkdir,
    persistenceStore,
    persistedSessions,
  );
  const reminderStore = new ReminderStore("data/reminders.json");
  const textReadStore = new SessionPersistenceStore(
    "data/text-read-session-state.json",
  );
  const textReadSessions = new CodexSessionManager(
    new CodexSdkRuntimeAdapter({
      logger,
      progressSummarizer,
      executionMode: "read-only",
      webEnabled: Boolean(webStore),
    }),
    config.codexWorkdir,
    textReadStore,
    await textReadStore.load(),
  );
  await reminderStore.load();
  const accessFetch = createCloudflareAccessFetch(
    process.env.CF_SERVICE_TOKENS,
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim(),
    process.env.CLOUDFLARE_API_TOKEN?.trim(),
  );
  const protectedFetchEnabled = Boolean(process.env.CF_SERVICE_TOKENS?.trim());
  delete process.env.CF_SERVICE_TOKENS;
  delete process.env.CLOUDFLARE_API_TOKEN;
  const memory = new ConversationMemory(
    "data/conversation-memory.json",
    process.env.CONVERSATION_MEMORY_SCOPE === "global",
  );
  await memory.load();
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
  });
  const voiceController = config.openAiApiKey
    ? new DiscordVoiceController({
        apiKey: config.openAiApiKey,
        realtimeSessionModel: config.realtimeSessionModel,
        transcriptionModel: config.realtimeTranscriptionModel,
        minutesModel: config.meetingMinutesModel,
        logger,
      })
    : null;

  const liveVoice = config.openAiApiKey
    ? new DiscordLiveController(
        config.openAiApiKey,
        config.allowedDiscordUserIds,
      )
    : null;
  client.on("voiceStateUpdate", (_, state) => {
    liveVoice?.voiceChanged(state.guild.id, state.id, state.channelId);
  });

  // Dynamic tools are registered at thread creation.
  const discordSessionKey = (channelId: string, revision?: string) =>
    [
      "message-history-attachments",
      ...(protectedFetchEnabled ? ["protected-fetch"] : []),
      channelId,
      ...(revision ? [revision] : []),
    ].join(":");

  const discordServices = {
    client,
    config,
    logger,
    sessions,
    channelWorkdirs,
    reminderStore,
    liveVoice,
    protectedFetchEnabled,
    accessFetch,
    discordSessionKey,
    createApproval: createDiscordApproval(logger),
  };
  registerDiscordInteractions({ ...discordServices, textReadSessions });
  registerDiscordMessages({
    ...discordServices,
    textReadSessions,
    voiceController,
    webStore,
    webConfig,
    memory,
  });

  await client.login(config.discordBotToken);
  if (webConfig && webStore) {
    const app = createWebApp(webConfig, webStore, client);
    const server = serve({
      fetch: app.fetch,
      hostname: webConfig.host,
      port: webConfig.port,
    });
    const timer = setInterval(() => {
      void webStore
        .sweep()
        .catch(() => logger.warn("Failed to clean up expired web downloads"));
    }, 300_000);
    timer.unref();
    server.on("error", () => logger.error("Web server failed to listen"));
    server.on("close", () => clearInterval(timer));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
