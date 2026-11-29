import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ChannelWorkdirs } from "../src/channelWorkdirs.js";

it("persists channel-specific workdirs and refuses escapes from the configured root", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "coddee-workdirs-"));
  try {
    const root = path.join(directory, "allowed");
    const storage = path.join(directory, "state");
    const project = path.join(root, "project with spaces");
    await mkdir(project, { recursive: true });
    await symlink(directory, path.join(root, "escape"), "junction");
    const workdirs = new ChannelWorkdirs(storage, root);
    const first = "123456789012345678";
    const second = "123456789012345679";
    const setting = await workdirs.set(first, "project with spaces");
    expect(setting.workdir).toBe(project);
    expect(await new ChannelWorkdirs(storage, root).get(first)).toEqual(
      setting,
    );
    expect(await workdirs.get(second)).toBeUndefined();
    await expect(workdirs.set(first, "..")).rejects.toThrow();
    await expect(workdirs.set(first, "escape")).rejects.toThrow();
    expect(await workdirs.get(first)).toEqual(setting);
    expect((await workdirs.set(first, root)).revision).not.toBe(
      setting.revision,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
