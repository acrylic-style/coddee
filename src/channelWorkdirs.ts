import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

export interface ChannelWorkdir {
  workdir: string;
  revision: string;
}

export class ChannelWorkdirs {
  private readonly active = new Map<string, Promise<ChannelWorkdir>>();

  constructor(
    private readonly directory: string,
    private readonly root: string,
  ) {}

  private file(channelId: string) {
    if (!/^\d{17,20}$/u.test(channelId)) throw new Error("Invalid channel ID");
    return path.join(this.directory, channelId + ".json");
  }

  async get(channelId: string): Promise<ChannelWorkdir | undefined> {
    try {
      return JSON.parse(await readFile(this.file(channelId), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  set(channelId: string, requested: string): Promise<ChannelWorkdir> {
    const previous = this.active.get(channelId);
    const next = (async () => {
      await previous?.catch(() => {});
      const root = await realpath(this.root);
      const workdir = await realpath(path.resolve(root, requested));
      const relative = path.relative(root, workdir);
      if (
        path.isAbsolute(relative) ||
        relative.split(path.sep)[0] === ".." ||
        !(await stat(workdir)).isDirectory()
      ) {
        throw new Error("Invalid workdir");
      }
      const current = await this.get(channelId);
      if (current?.workdir === workdir) return current;
      const revision = randomUUID();
      const result = { workdir, revision };
      const file = this.file(channelId);
      const temporary = file + "." + revision + ".tmp";
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, JSON.stringify(result), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
      return result;
    })();
    this.active.set(channelId, next);
    const release = () => {
      if (this.active.get(channelId) === next) this.active.delete(channelId);
    };
    void next.then(release, release);
    return next;
  }
}
