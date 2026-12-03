import { randomUUID } from "node:crypto";
import { PassThrough, pipeline, type Readable } from "node:stream";
import {
  createAudioPlayer,
  createAudioResource,
  EndBehaviorType,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  StreamType,
  VoiceConnectionStatus,
} from "@discordjs/voice";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type Message,
  type VoiceBasedChannel,
} from "discord.js";
import type { ServerEvent } from "openai/resources/live/live";
import prism from "prism-media";
import { GptLiveSession } from "./gptLiveSession.js";
import { DiscordPcmToRealtimePcm } from "./pcmTransforms.js";

type Delegate = (
  userId: string,
  id: string,
  text: string,
  progress: (text: string) => void,
  signal: AbortSignal,
) => Promise<string>;

interface Utterance {
  userId: string;
  start: number;
  end: number;
  audio?: Readable;
  timeout?: NodeJS.Timeout;
  text: string;
  frames: Buffer[];
  used: boolean;
}

const FRAME = Buffer.alloc(960);
const FRAME_MS = 20;
const TRANSCRIPT_EDGE_MS = 250;
const OUTPUT_GAP_MS = 350;

export class DiscordLiveController {
  private readonly sessions = new Map<string, VoiceConversation>();

  constructor(
    private readonly apiKey: string,
    private readonly allowed: ReadonlySet<string>,
  ) {}

  has(guildId: string): boolean {
    return this.sessions.has(guildId);
  }

  async join(message: Message, delegate: Delegate): Promise<void> {
    const channel = message.member?.voice.channel;
    if (!channel || message.channel.isVoiceBased()) {
      await message.reply(
        "VCに参加し、作業先のテキストチャンネルで開始してください。",
      );
      return;
    }
    const guildId = channel.guild.id;
    if (this.has(guildId) || getVoiceConnection(guildId)) {
      await message.reply(
        "このサーバーでは既に音声対話または議事録が稼働中です。",
      );
      return;
    }

    let conversation: VoiceConversation | undefined;
    try {
      conversation = new VoiceConversation(
        channel,
        message.author.id,
        this.apiKey,
        delegate,
        (failed) => {
          this.sessions.delete(guildId);
          if (failed)
            void message.reply("音声対話の接続が切れました。").catch(() => {});
        },
      );
      this.sessions.set(guildId, conversation);
      await conversation.start();
    } catch {
      conversation?.close();
      await message.reply(
        "音声対話を開始できませんでした。VC権限とGPT-Liveへの接続を確認してください。",
      );
    }
  }

  async button(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.customId.startsWith("coddee-live:")) return;
    const conversation = this.sessions.get(interaction.guildId ?? "");
    const text =
      !conversation || !this.allowed.has(interaction.user.id)
        ? "この音声対話は操作できません。"
        : conversation.button(interaction);
    await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
  }

  voiceChanged(
    guildId: string,
    userId: string,
    channelId: string | null,
  ): void {
    const conversation = this.sessions.get(guildId);
    if (conversation && conversation.channel.id !== channelId) {
      conversation.leave(userId);
    }
  }
}

class VoiceConversation {
  private readonly id = randomUUID();
  private readonly abort = new AbortController();
  private readonly player = createAudioPlayer();
  private readonly connection;
  private readonly live;
  private panel?: Message;
  private liveSessionId?: string;
  private active?: Utterance;
  private readonly utterances: Utterance[] = [];
  private readonly delegations = new Set<string>();
  private output?: PassThrough;
  private outputTimer?: NodeJS.Timeout;
  private lastOutputAt = -Infinity;
  private discardInterruptedOutput = false;
  private silenceTimer?: NodeJS.Timeout;
  private elapsed = 0;
  private closed = false;
  private ready = false;

  constructor(
    readonly channel: VoiceBasedChannel,
    private readonly ownerId: string,
    apiKey: string,
    private readonly delegate: Delegate,
    private readonly onClose: (failed: boolean) => void,
  ) {
    this.connection = joinVoiceChannel({
      guildId: channel.guild.id,
      channelId: channel.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    try {
      this.live = new GptLiveSession(
        apiKey,
        (event) => this.event(event),
        () => this.close(true),
      );
    } catch (error) {
      this.connection.destroy();
      throw error;
    }
    this.connection.on("error", () => this.close(true));
    this.connection.on(VoiceConnectionStatus.Disconnected, () =>
      this.close(true),
    );
    this.connection.on(VoiceConnectionStatus.Destroyed, () => this.close(true));
    this.player.on("error", () => this.stopOutput());
  }

  async start(): Promise<void> {
    await Promise.all([
      this.live.ready,
      entersState(this.connection, VoiceConnectionStatus.Ready, 20_000),
    ]);
    if (this.closed) throw new Error("Voice conversation closed");
    this.connection.subscribe(this.player);
    this.silenceTimer = setInterval(() => this.sendFrame(), FRAME_MS);
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const [action, label] of [
      ["talk", "Botに話す"],
      ["release", "発話を終了"],
      ["close", "音声対話を終了"],
    ]) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`coddee-live:${this.id}:${action}`)
          .setLabel(label)
          .setStyle(ButtonStyle.Secondary),
      );
    }
    this.panel = await this.channel.send({
      content: "GPT-Live 音声対話",
      components: [row],
    });
    if (this.closed) {
      await this.panel.edit({ components: [] });
      throw new Error("Voice conversation closed");
    }
    this.ready = true;
  }

  button(interaction: ButtonInteraction): string {
    const userId = interaction.user.id;
    const member = this.channel.members.get(userId);
    const [prefix, id, action] = interaction.customId.split(":");
    if (
      prefix !== "coddee-live" ||
      id !== this.id ||
      !this.ready ||
      !member ||
      member.user.bot
    ) {
      return "現在のVCではこのボタンを操作できません。";
    }
    if (action === "close" && userId === this.ownerId) {
      this.close();
      return "音声対話を終了します。";
    }
    if (action === "release" && this.active?.userId === userId) {
      this.release(userId);
      return "発言権を解放しました。";
    }
    if (action !== "talk") return "この操作は実行できません。";
    if (this.active) {
      const speaker = this.channel.members.get(this.active.userId);
      return `${speaker?.displayName ?? "参加者"}さんが発話中です。`;
    }

    if (this.output || performance.now() - this.lastOutputAt < OUTPUT_GAP_MS) {
      this.discardInterruptedOutput = true;
    }
    this.stopOutput();
    const utterance: Utterance = {
      userId,
      start: this.elapsed,
      end: this.elapsed,
      text: "",
      frames: [],
      used: false,
    };
    this.utterances.push(utterance);
    if (this.utterances.length > 30) this.utterances.shift();
    this.active = utterance;
    try {
      this.capture(utterance);
      return "発言権を取得しました。どうぞ。";
    } catch {
      this.leave(userId);
      return "音声を受信できませんでした。もう一度お試しください。";
    }
  }

  private capture(utterance: Utterance): void {
    const { userId } = utterance;
    const opus = this.connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 700 },
    });
    utterance.audio = opus;
    utterance.timeout = setTimeout(() => this.release(userId), 5_000);
    const pcm = new DiscordPcmToRealtimePcm();
    pcm.on("data", (chunk: Buffer) => {
      if (this.active !== utterance) return;
      if (utterance.start === utterance.end && utterance.frames.length === 0) {
        clearTimeout(utterance.timeout);
        utterance.timeout = setTimeout(() => this.leave(userId), 45_000);
      }
      for (
        let offset = 0;
        offset + FRAME.length <= chunk.length;
        offset += FRAME.length
      ) {
        utterance.frames.push(chunk.subarray(offset, offset + FRAME.length));
      }
      if (utterance.frames.length > 25) this.leave(userId);
    });
    pipeline(
      opus,
      new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 }),
      pcm,
      (error) => {
        if (this.active !== utterance) return;
        if (error) this.leave(userId);
        else this.release(userId);
      },
    );
  }

  leave(userId: string): void {
    if (this.active?.userId !== userId) return;
    this.active.used = true;
    this.release(userId);
  }

  private release(userId: string): void {
    const active = this.active;
    if (!active || active.userId !== userId) return;
    this.active = undefined;
    clearTimeout(active.timeout);
    active.audio?.destroy();
  }

  close(failed = false): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    clearInterval(this.silenceTimer);
    if (this.active) this.release(this.active.userId);
    this.stopOutput();
    this.live.close();
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed)
      this.connection.destroy();
    if (this.panel) void this.panel.edit({ components: [] }).catch(() => {});
    this.onClose(failed && this.ready);
  }

  private sendFrame(): void {
    const active = this.active;
    const pcm = active?.frames.shift();
    if (!this.live.appendAudio(pcm ?? FRAME)) return;
    const start = this.elapsed;
    this.elapsed += FRAME_MS;
    if (active && pcm) {
      if (active.start === active.end) active.start = start;
      active.end = this.elapsed;
    }
  }

  private stopOutput(): void {
    clearTimeout(this.outputTimer);
    this.player.stop(true);
    this.output?.destroy();
    this.output = undefined;
  }

  private event(event: ServerEvent): void {
    if (event.type === "session.started") {
      this.liveSessionId = event.session.id;
    }
    if (event.type === "session.output_audio.delta") {
      const now = performance.now();
      if (now - this.lastOutputAt >= OUTPUT_GAP_MS) {
        this.discardInterruptedOutput = false;
      }
      this.lastOutputAt = now;
      if (this.active || this.discardInterruptedOutput) return;
      if (!this.output) {
        this.output = new PassThrough();
        this.player.play(
          createAudioResource(this.output, { inputType: StreamType.Raw }),
        );
      }
      const pcm = Buffer.from(event.delta, "base64");
      const stereo = Buffer.alloc(Math.floor(pcm.length / 2) * 8);
      for (let i = 0; i + 1 < pcm.length; i += 2) {
        const sample = pcm.readInt16LE(i);
        for (let channel = 0; channel < 8; channel += 2)
          stereo.writeInt16LE(sample, i * 4 + channel);
      }
      if (
        this.output.writableLength + this.output.readableLength >
        48_000 * 4 * 10
      ) {
        this.stopOutput();
        this.discardInterruptedOutput = true;
        return;
      }
      this.output.write(stereo);
      clearTimeout(this.outputTimer);
      this.outputTimer = setTimeout(() => {
        this.output?.end();
        this.output = undefined;
      }, OUTPUT_GAP_MS);
    }
    if (event.type === "session.input_transcript.delta") {
      const matches = this.utterances.filter(
        (u) =>
          u.end > u.start &&
          u.start < event.end_ms + TRANSCRIPT_EDGE_MS &&
          u.end > event.start_ms - TRANSCRIPT_EDGE_MS,
      );
      if (matches.length === 1) matches[0].text += event.delta;
      else for (const match of matches) match.used = true;
    }
    if (
      event.type === "session.delegation.created" &&
      event.delegation.target === "client"
    ) {
      const id = event.delegation.id;
      if (this.delegations.has(id)) return;
      this.delegations.add(id);
      setTimeout(() => void this.dispatch(id, event.offset_ms, 4), 500);
    }
  }

  private async dispatch(
    id: string,
    offset: number,
    retries: number,
  ): Promise<void> {
    if (this.closed || !this.liveSessionId) return;
    const matches = this.utterances.filter(
      (u) => u.end > u.start && u.start <= offset && u.end >= offset - 3_000,
    );
    const candidate = matches.length === 1 ? matches[0] : undefined;
    if (candidate && candidate === this.active && retries > 0) {
      setTimeout(() => void this.dispatch(id, offset, retries - 1), 500);
      return;
    }
    const commentary = (text: string) => {
      if (!this.closed)
        this.live.appendUpdate("session.commentary.append", id, text);
    };
    if (
      !candidate?.text.trim() ||
      candidate.used ||
      candidate === this.active
    ) {
      for (const match of matches) match.used = true;
      commentary(
        "依頼者または依頼内容を確認できませんでした。ボタンを押し、依頼をもう一度話してください。",
      );
      return;
    }
    candidate.used = true;
    try {
      const result = await this.delegate(
        candidate.userId,
        `${this.liveSessionId}:${id}`,
        candidate.text.trim(),
        (text) => {
          if (!this.closed)
            this.live.appendUpdate("session.thinking.append", id, text);
        },
        this.abort.signal,
      );
      commentary(result);
    } catch {
      commentary("Codexの依頼処理でエラーが発生しました。");
    }
  }
}
