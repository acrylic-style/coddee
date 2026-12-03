import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { LiveWS } from "openai/resources/live/ws";
import type { ClientEvent, ServerEvent } from "openai/resources/live/live";

const START_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 3_000;
const MAX_BUFFERED_BYTES = 256 * 1024;

export class GptLiveSession {
  private readonly connection: LiveWS;
  private started = false;
  private closing = false;
  private closeTimer?: NodeJS.Timeout;

  readonly ready: Promise<void>;

  constructor(
    apiKey: string,
    onEvent: (event: ServerEvent) => void,
    onDisconnect: () => void,
  ) {
    const connection = new LiveWS(new OpenAI({ apiKey }));
    this.connection = connection;
    this.ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("GPT-Live session start timed out"));
        this.close();
      }, START_TIMEOUT_MS);
      connection.socket.on("open", () => {
        if (this.closing) return;
        connection.send({
          type: "session.start",
          event_id: randomUUID(),
          session: {
            model: "gpt-live-1.1",
            delegation: { type: "client" },
            audio: {
              format: { type: "audio/pcm", rate: 24_000 },
              output: { voice: "harema" },
            },
            instructions:
              "You are coddee in a shared Discord voice channel. Reply briefly in the user's language. " +
              "Backend capabilities: Codex can inspect files and repositories, answer questions about code, " +
              "and perform requested coding tasks. Delegate to the backend whenever the user requests " +
              "one of these capabilities, including when they explicitly ask you to consult Codex or the backend. " +
              "Delegate before answering a question that requires backend work. Never invent progress or results. " +
              "Answer simple conversation and questions about received progress directly. Ask for clarification " +
              "when a requested task is ambiguous.",
          },
        });
      });
      connection.on("event", (event) => {
        if (event.type === "session.closed") {
          connection.close();
          return;
        }
        if (this.closing) return;
        if (event.type === "session.started") {
          clearTimeout(timeout);
          this.started = true;
          resolve();
        }
        if (this.started) onEvent(event);
      });
      connection.on("error", () => {
        reject(new Error("GPT-Live connection failed"));
        this.close();
      });
      connection.socket.on("close", () => {
        clearTimeout(timeout);
        clearTimeout(this.closeTimer);
        reject(new Error("GPT-Live connection closed before startup"));
        onDisconnect();
      });
    });
  }

  appendAudio(pcm: Buffer): boolean {
    if (
      this.connection.socket.platformSocket.bufferedAmount > MAX_BUFFERED_BYTES
    ) {
      this.close();
      return false;
    }
    return this.send({
      type: "session.input_audio.append",
      audio: pcm.toString("base64"),
    });
  }

  appendUpdate(
    type: "session.thinking.append" | "session.commentary.append",
    delegationId: string,
    content: string,
  ): boolean {
    return this.send({
      type,
      event_id: randomUUID(),
      delegation_id: delegationId,
      content,
    });
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    if (!this.started || this.connection.socket.readyState !== 1) {
      this.connection.close();
      return;
    }
    this.connection.send({ type: "session.close", event_id: randomUUID() });
    this.closeTimer = setTimeout(
      () => this.connection.close(),
      CLOSE_TIMEOUT_MS,
    );
    this.closeTimer.unref();
  }

  private send(event: ClientEvent): boolean {
    if (
      !this.started ||
      this.closing ||
      this.connection.socket.readyState !== 1
    )
      return false;
    this.connection.send(event);
    return true;
  }
}
