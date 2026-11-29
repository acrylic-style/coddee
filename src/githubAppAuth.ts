import { execFile } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function loadGitHubAppAuth() {
  const appId = process.env.GITHUB_APP_ID?.trim();
  const keyFile = process.env.GITHUB_APP_PRIVATE_KEY_FILE?.trim();

  if (!appId && !keyFile) return undefined;
  if (!appId || !keyFile) {
    throw new Error(
      "Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE together",
    );
  }

  const privateKey = createPrivateKey(readFileSync(keyFile));
  if (privateKey.asymmetricKeyType !== "rsa") {
    throw new Error("GitHub App requires an RSA private key");
  }

  return async (workdir: string): Promise<NodeJS.ProcessEnv> => {
    const repository = await githubPushRepository(workdir);
    if (!repository) return authEnvironment("no-github-app-installation");

    const [owner, repo] = repository;
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const payload = [
      encode({ alg: "RS256", typ: "JWT" }),
      encode({ iss: appId, iat: now - 60, exp: now + 540 }),
    ].join(".");
    const jwt = `${payload}.${sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url")}`;
    const options = {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
      },
      redirect: "error" as const,
    };
    const installation = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
      { ...options, signal: AbortSignal.timeout(10_000) },
    );
    if (installation.status === 404) {
      return authEnvironment("no-github-app-installation");
    }
    if (!installation.ok) {
      throw new Error(
        `GitHub App installation lookup failed (HTTP ${installation.status})`,
      );
    }
    const { id, app_slug: slug } = (await installation.json()) as {
      id?: number;
      app_slug?: string;
    };
    if (!id || !Number.isSafeInteger(id) || id < 0) {
      throw new Error(
        "GitHub App installation ID was missing from the response",
      );
    }

    const response = await fetch(
      `https://api.github.com/app/installations/${id}/access_tokens`,
      {
        ...options,
        method: "POST",
        headers: { ...options.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ repositories: [repo] }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `GitHub App token request failed (HTTP ${response.status})`,
      );
    }
    const { token } = (await response.json()) as { token?: unknown };
    if (typeof token !== "string" || !token) {
      throw new Error("GitHub App token was missing from the response");
    }

    if (!slug || !/^[a-z0-9-]+$/i.test(slug)) {
      throw new Error(
        "GitHub App slug was missing from the installation response",
      );
    }
    const name = `${slug}[bot]`;
    const bot = await fetch(
      `https://api.github.com/users/${encodeURIComponent(name)}`,
      {
        ...options,
        headers: { ...options.headers, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!bot.ok) {
      throw new Error(`GitHub App bot lookup failed (HTTP ${bot.status})`);
    }
    const { id: botId } = (await bot.json()) as { id?: number };
    if (!botId || !Number.isSafeInteger(botId) || botId < 0) {
      throw new Error("GitHub App bot user ID was missing from the response");
    }
    const email = `${botId}+${name}@users.noreply.github.com`;
    return {
      ...authEnvironment(token),
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    };
  };
}

async function githubPushRepository(
  workdir: string,
): Promise<[string, string] | undefined> {
  let urls: string[];
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["remote", "get-url", "--push", "--all", "origin"],
      { cwd: workdir, timeout: 5_000 },
    );
    urls = stdout.trim().split(/\r?\n/);
  } catch (error) {
    if ([2, 128].includes((error as { code: number }).code)) return undefined;
    throw error;
  }

  if (urls.length !== 1) return undefined;
  const match =
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+?)($|\.git$)/i.exec(
      urls[0],
    );
  if (match && match[2] !== "." && match[2] !== "..") {
    return [match[1], match[2]];
  }
  return undefined;
}

function authEnvironment(token: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH_TOKEN: token,
    GH_PROMPT_DISABLED: "1",
  };
  delete env.GITHUB_APP_PRIVATE_KEY_FILE;
  return gitEnvironment(env);
}

function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const helper =
    '!f() { if [ "$1" = get ]; then printf "%s\\n" "username=x-access-token" "password=$GH_TOKEN"; fi; }; f';
  const settings = [
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", helper],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
  ];
  const start = Number(env.GIT_CONFIG_COUNT ?? 0);
  settings.forEach(([key, value], offset) => {
    env[`GIT_CONFIG_KEY_${start + offset}`] = key;
    env[`GIT_CONFIG_VALUE_${start + offset}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(start + settings.length);
  return env;
}
