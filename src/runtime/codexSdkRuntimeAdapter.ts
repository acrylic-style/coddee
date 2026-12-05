import {
  Codex,
  type Thread,
  type ThreadEvent,
  type ThreadItem,
} from "@openai/codex-sdk";
import type { Logger } from "../logger.js";
import type {
  CodexInput,
  CodexApproval,
  CodexApprovalsReviewer,
  ProtectedFetch,
  MessageHistory,
  DiscordAttachmentDownload,
  CodexProgressCallback,
  CodexRuntimeAdapter,
  CodexStatusResult,
  CodexTurnResult,
  ProgressSummarizer,
  SafeProgressEvent,
  GoalCommand,
  GoalControl,
} from "../types.js";
import {
  REMINDER_OUTPUT_SCHEMA,
  WEB_OUTPUT_SCHEMA,
} from "../reminderProtocol.js";
import { sanitizeCommandForSummary } from "../commandSanitizer.js";
import { ProgressSummaryScheduler } from "../progressSummaryScheduler.js";
import { extractToolOutputImages } from "../toolOutputImages.js";
import { appServerTurn } from "./appServerTurn.js";

interface RuntimeOptions {
  logger: Logger;
  progressSummarizer?: ProgressSummarizer;
  executionMode?: "unrestricted" | "read-only" | "write-enabled";
  approvalsReviewer?: CodexApprovalsReviewer;
  webEnabled?: boolean;
  githubAppAuth?: (workdir: string) => Promise<NodeJS.ProcessEnv>;
}

interface InternalSession {
  runtimeSessionId: string;
  steer?: (text: string) => Promise<boolean>;
  thread: Thread;
  persistedThreadId: string | null;
  workdir: string;
  controlGoal?: GoalControl;
}

export class CodexSdkRuntimeAdapter implements CodexRuntimeAdapter {
  private readonly sessions = new Map<string, InternalSession>();
  private readonly logger: Logger;
  private readonly codex: Codex;
  private readonly progressSummarizer?: ProgressSummarizer;
  private readonly executionMode: NonNullable<RuntimeOptions["executionMode"]>;
  private readonly approvalsReviewer?: CodexApprovalsReviewer;

  constructor(private readonly options: RuntimeOptions) {
    this.logger = options.logger;
    this.progressSummarizer = options.progressSummarizer;
    this.executionMode = options.executionMode ?? "unrestricted";
    this.approvalsReviewer = options.approvalsReviewer;
    this.codex = new Codex();
  }

  async startSession(
    workdir: string,
    persistedThreadId?: string,
  ): Promise<{ sessionId: string }> {
    const thread = this.createThread(workdir, persistedThreadId);
    const sessionId = this.extractSessionId();

    this.sessions.set(sessionId, {
      runtimeSessionId: sessionId,
      thread,
      workdir,
      persistedThreadId: persistedThreadId ?? thread.id ?? null,
    });

    this.logger.debug(
      persistedThreadId ? "Resumed Codex thread" : "Started Codex thread",
      {
        sessionId,
        persistedThreadId: persistedThreadId ?? null,
      },
    );

    return { sessionId };
  }

  private createThread(
    workdir: string,
    persistedThreadId?: string,
    {
      reasoningLevel,
      model,
      serviceTier,
    }: import("../types.js").SessionModelSettings = {},
  ) {
    const threadOptions = {
      workingDirectory: workdir,
      modelReasoningEffort: reasoningLevel,
      model,
      skipGitRepoCheck: true,
      approvalPolicy: "never" as const,
      sandboxMode:
        this.executionMode === "read-only"
          ? ("read-only" as const)
          : this.executionMode === "write-enabled"
            ? ("workspace-write" as const)
            : ("danger-full-access" as const),
      networkAccessEnabled: this.executionMode === "unrestricted",
    };
    const codex = serviceTier
      ? new Codex({
          config: {
            service_tier: serviceTier === "standard" ? "default" : "fast",
          },
        })
      : this.codex;
    return persistedThreadId
      ? codex.resumeThread(persistedThreadId, threadOptions)
      : codex.startThread(threadOptions);
  }

  async sendTurn(
    sessionId: string,
    input: CodexInput,
    onProgress?: CodexProgressCallback,
    approve?: CodexApproval,
    protectedFetch?: ProtectedFetch,
    messageHistory?: MessageHistory,
    discordAttachmentDownload?: DiscordAttachmentDownload,
    goal?: GoalCommand,
    onThreadStarted?: (threadId: string) => Promise<void>,
    modelSettings?: import("../types.js").SessionModelSettings,
  ): Promise<CodexTurnResult> {
    const session = this.getSession(sessionId);
    let goalStatus = "";
    const events =
      goal ||
      approve ||
      protectedFetch ||
      messageHistory ||
      discordAttachmentDownload
        ? appServerTurn(
            session.workdir,
            session.persistedThreadId,
            input,
            approve,
            protectedFetch,
            this.approvalsReviewer,
            messageHistory,
            discordAttachmentDownload,
            this.options.webEnabled,
            approve
              ? await this.options.githubAppAuth?.(session.workdir)
              : undefined,
            (steer) => {
              session.steer = steer;
            },
            goal && {
              command: goal,
              onStatus: (status) => {
                goalStatus = status;
              },
              registerControl: (control) => {
                session.controlGoal = control;
              },
            },
            modelSettings,
          )
        : (
            await (
              modelSettings?.reasoningLevel ||
              modelSettings?.model ||
              modelSettings?.serviceTier ||
              (session.thread.id ?? null) !== session.persistedThreadId
                ? this.createThread(
                    session.workdir,
                    session.persistedThreadId ?? undefined,
                    modelSettings,
                  )
                : session.thread
            ).runStreamed(input, {
              outputSchema: this.options.webEnabled
                ? WEB_OUTPUT_SCHEMA
                : REMINDER_OUTPUT_SCHEMA,
            })
          ).events;
    const items: ThreadItem[] = [];
    let finalResponse = "";
    const progressScheduler = onProgress
      ? new ProgressSummaryScheduler({
          scopeId: sessionId,
          summarizer: this.progressSummarizer,
          onProgress,
          logger: this.logger,
        })
      : null;

    try {
      for await (const event of events) {
        if (event.type === "thread.started") {
          session.persistedThreadId = event.thread_id;
          await onThreadStarted?.(event.thread_id);
        }
        if (event.type === "turn.failed") {
          throw new Error(event.error.message);
        }
        if (event.type === "error") {
          throw new Error(event.message);
        }
        if (event.type === "item.completed") {
          items.push(event.item);
          if (event.item.type === "agent_message") {
            finalResponse = event.item.text;
          }
        }

        const progressEvent = describeProgressEvent(event);
        if (progressEvent && progressScheduler) {
          await progressScheduler.record(progressEvent);
        }
      }
    } finally {
      await progressScheduler?.close();
    }

    session.persistedThreadId = session.persistedThreadId ?? session.thread.id;
    if (goal)
      return { text: [goalStatus, finalResponse].filter(Boolean).join("\n\n") };
    const parsed = JSON.parse(finalResponse) as {
      reply: string;
      reminderActions: CodexTurnResult["reminderActions"];
      includeToolImages: boolean;
      conversationSummary?: string;
      webDownloadPaths?: string[];
    };
    const extractedImages = extractToolOutputImages(
      items,
      parsed.includeToolImages,
    );
    return {
      text: parsed.reply,
      ...(this.options.webEnabled
        ? {
            conversationSummary: parsed.conversationSummary,
            webDownloadPaths: parsed.webDownloadPaths,
          }
        : {}),
      reminderActions: parsed.reminderActions,
      attachments: extractedImages.attachments,
      omittedAttachmentCount: extractedImages.omittedCount,
    };
  }

  controlGoal(sessionId: string, command: GoalCommand) {
    return this.sessions.get(sessionId)?.controlGoal?.(command);
  }

  async steerTurn(sessionId: string, text: string): Promise<boolean> {
    return this.sessions.get(sessionId)?.steer?.(text) ?? false;
  }

  getPersistentThreadId(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.persistedThreadId ?? null;
  }

  async getStatus(sessionId: string): Promise<CodexStatusResult> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false };
    }

    return { ok: true };
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    this.sessions.delete(sessionId);
  }

  private getSession(sessionId: string): InternalSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${sessionId}`);
    }
    return session;
  }

  private extractSessionId(): string {
    return `runtime-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function getUserFacingProgressText(item: ThreadItem): string | null {
  if (item.type !== "agent_message" || isStructuredFinalResponse(item.text)) {
    return null;
  }

  const text = item.text.trim();
  return text || null;
}

export function summarizeProgressEvent(event: ThreadEvent): string | null {
  return describeProgressEvent(event)?.fallbackText ?? null;
}

export function describeProgressEvent(
  event: ThreadEvent,
): SafeProgressEvent | null {
  if (event.type === "turn.started") {
    return progressEvent("turn", "started", "依頼内容を確認しています…");
  }

  if (
    event.type !== "item.started" &&
    event.type !== "item.updated" &&
    event.type !== "item.completed"
  ) {
    return null;
  }

  const item = event.item;
  switch (item.type) {
    case "agent_message": {
      const text =
        event.type === "item.completed"
          ? getUserFacingProgressText(item)
          : null;
      return text
        ? progressEvent(
            "agent_message",
            "completed",
            text,
            undefined,
            undefined,
            text,
          )
        : null;
    }
    case "reasoning":
      return null;
    case "command_execution": {
      const command = describeCommandExecution(item.command, item.status);
      return progressEvent(
        "command_execution",
        item.status,
        command.fallbackText,
        command.commandName,
        command.commandSummary,
      );
    }
    case "file_change": {
      const text =
        item.status === "failed"
          ? "ファイル変更の結果を確認し、別の方法を検討しています…"
          : "ファイルへの変更を反映しました。";
      return progressEvent("file_change", item.status, text);
    }
    case "mcp_tool_call": {
      const text =
        item.status === "failed"
          ? "外部ツールの結果を確認し、別の方法を検討しています…"
          : item.status === "completed"
            ? "外部ツールで得た結果を確認しています…"
            : "外部ツールで必要な情報を確認しています…";
      return progressEvent("external_tool", item.status, text);
    }
    case "web_search": {
      const stage = event.type === "item.completed" ? "completed" : "started";
      const text =
        stage === "completed"
          ? "Web検索の結果を確認しています…"
          : "Web検索で情報を確認しています…";
      return progressEvent("web_search", stage, text);
    }
    case "todo_list": {
      const stage = event.type === "item.completed" ? "completed" : "updated";
      const text =
        stage === "completed"
          ? "作業手順に沿って処理を進めています…"
          : "作業手順を整理しています…";
      return progressEvent("todo_list", stage, text);
    }
    case "error":
      return progressEvent(
        "error",
        "completed",
        "処理結果を確認し、次の方法を検討しています…",
      );
  }
}

type CommandExecutionStatus = "in_progress" | "completed" | "failed";

interface SafeCommandDescriptor {
  label: string;
  pattern: RegExp;
  activity: string;
}

const SAFE_COMMAND_DESCRIPTORS: SafeCommandDescriptor[] = [
  {
    label: "ripgrep",
    pattern: commandPattern("rg"),
    activity: "関連箇所を検索",
  },
  {
    label: "Get-Content",
    pattern: commandPattern("Get-Content"),
    activity: "ファイル内容を確認",
  },
  {
    label: "cat",
    pattern: commandPattern("cat"),
    activity: "ファイル内容を確認",
  },
  {
    label: "git",
    pattern: commandPattern("git"),
    activity: "変更内容を確認",
  },
  {
    label: "npm",
    pattern: commandPattern("npm"),
    activity: "プロジェクトを検証",
  },
  {
    label: "pnpm",
    pattern: commandPattern("pnpm"),
    activity: "プロジェクトを検証",
  },
  {
    label: "yarn",
    pattern: commandPattern("yarn"),
    activity: "プロジェクトを検証",
  },
  {
    label: "Vitest",
    pattern: commandPattern("vitest"),
    activity: "テストを実行",
  },
  {
    label: "TypeScript",
    pattern: commandPattern("tsc"),
    activity: "型検査を実行",
  },
  {
    label: "Gradle",
    pattern: commandPattern("gradle(?:w)?"),
    activity: "プロジェクトを検証",
  },
  {
    label: "Docker",
    pattern: commandPattern("docker"),
    activity: "実行環境を確認",
  },
  {
    label: "SSH",
    pattern: commandPattern("ssh"),
    activity: "リモート環境を確認",
  },
  {
    label: "curl",
    pattern: commandPattern("curl"),
    activity: "通信結果を確認",
  },
  {
    label: "systemctl",
    pattern: commandPattern("systemctl"),
    activity: "サービス状態を確認",
  },
  {
    label: "journalctl",
    pattern: commandPattern("journalctl"),
    activity: "ログを確認",
  },
];

function describeCommandExecution(
  command: string,
  status: CommandExecutionStatus,
): {
  commandName?: string;
  commandSummary: string;
  fallbackText: string;
} {
  const descriptor = SAFE_COMMAND_DESCRIPTORS.find(({ pattern }) =>
    pattern.test(command),
  );
  const commandName = descriptor?.label ?? "コマンド";

  if (status === "failed") {
    return {
      commandName: descriptor?.label,
      commandSummary: sanitizeCommandForSummary(command),
      fallbackText: `${commandName}の結果を確認し、別の方法を検討しています…`,
    };
  }
  if (status === "completed") {
    return {
      commandName: descriptor?.label,
      commandSummary: sanitizeCommandForSummary(command),
      fallbackText: `${commandName}の処理結果を確認しています…`,
    };
  }

  return {
    commandName: descriptor?.label,
    commandSummary: sanitizeCommandForSummary(command),
    fallbackText: descriptor
      ? `${commandName}で${descriptor.activity}しています…`
      : "コマンドで必要な処理を進めています…",
  };
}

function progressEvent(
  kind: string,
  stage: string,
  fallbackText: string,
  commandName?: string,
  commandSummary?: string,
  directText?: string,
): SafeProgressEvent {
  return {
    kind,
    stage,
    fallbackText,
    commandName,
    commandSummary,
    directText,
  };
}

function commandPattern(namePattern: string): RegExp {
  return new RegExp(
    `(?:^|[\\s"';&|/\\\\])${namePattern}(?:\\.exe|\\.cmd)?(?=$|[\\s"';&|])`,
    "i",
  );
}

function isStructuredFinalResponse(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return (
      typeof parsed.reply === "string" &&
      Array.isArray(parsed.reminderActions) &&
      typeof parsed.includeToolImages === "boolean"
    );
  } catch {
    return false;
  }
}
