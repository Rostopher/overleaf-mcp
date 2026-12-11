// Interactive sign-in with Chrome. The shared-profile flow only visits the
// Overleaf dashboard. Self-hosted instances use the dedicated profile.

import { promises as fs } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import os from "node:os";

import { logger } from "../util/logger.js";
import { loadConfig } from "../config.js";
import { CdpClient } from "./cdp.js";
import { findChrome } from "./chromeFinder.js";

interface CaptureOpts {
  timeoutMs?: number;
}

interface Cookie {
  name: string;
  value: string;
  domain?: string;
}

export class MainChromeUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "MainChromeUnavailableError";
    if (cause !== undefined) this.cause = cause;
  }
}

function configRoot(): string {
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support");
  if (process.platform === "win32") return process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  return process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
}

export function profileDir(): string {
  return path.join(configRoot(), "overleaf-mcp", "chrome-profile");
}

interface DevToolsEndpoint {
  port: number;
  path: string;
}

function mainChromeDiscoveryCandidates(): string[] {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return [path.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort")];
  }
  if (process.platform === "darwin") {
    return [path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome", "DevToolsActivePort")];
  }
  const config = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return [
    path.join(config, "google-chrome", "DevToolsActivePort"),
    path.join(config, "chromium", "DevToolsActivePort"),
  ];
}

async function readMainChromeEndpoint(): Promise<DevToolsEndpoint> {
  let lastError: unknown;
  for (const file of mainChromeDiscoveryCandidates()) {
    try {
      const lines = (await fs.readFile(file, "utf8")).trim().split(/\r?\n/);
      const port = Number(lines[0]);
      const browserPath = lines[1];
      if (Number.isInteger(port) && port > 0 && port <= 65535 && /^\/devtools\/browser\/[\w-]+$/.test(browserPath ?? "")) {
        return { port, path: browserPath };
      }
      lastError = new Error(`invalid DevToolsActivePort contents in ${file}`);
    } catch (err) {
      lastError = err;
    }
  }
  throw new MainChromeUnavailableError(
    "主 Chrome 没有开放远程调试端口。请在 chrome://inspect/#remote-debugging 中打开 Allow remote debugging。",
    lastError,
  );
}

async function connectMainChrome(): Promise<CdpClient> {
  const endpoint = await readMainChromeEndpoint();
  logger.info("Allow the connection in Chrome to refresh your Overleaf sign-in.");
  try {
    // Chrome may pause the first CDP connection until the user approves the
    // request in the browser UI. Give that approval the same five-minute
    // window as the interactive Overleaf login.
    return await CdpClient.connect(`ws://127.0.0.1:${endpoint.port}${endpoint.path}`, 5 * 60_000);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") {
      throw new MainChromeUnavailableError("Chrome is no longer listening for connections.", err);
    }
    throw new Error("Chrome did not grant the connection. Run the command again when ready to approve in Chrome.", { cause: err });
  }
}

async function captureMainChromeTarget(
  cdp: CdpClient,
  targetId: string,
  baseUrl: string,
  timeoutMs: number,
): Promise<string> {
  const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  const deadline = Date.now() + timeoutMs;
  let prompted = false;
  while (Date.now() < deadline) {
    const state = await cdp.send<{ result?: { value?: string } }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const path = location.pathname;
          if (location.origin !== ${JSON.stringify(new URL(baseUrl).origin)}) return location.protocol.startsWith('http') ? 'login' : 'loading';
          const identity = document.querySelector('meta[name="ol-user_id"]')?.getAttribute('content')?.trim();
          if ((path === '/project' || path === '/project/') && identity) return 'authenticated';
          if (/login|sso|auth/i.test(path)) return 'login';
          return 'loading';
        })()`,
        returnByValue: true,
      },
      sessionId,
    ).catch((err: unknown) => {
      // The tab can replace its JS context while following an SSO redirect.
      if (err instanceof Error && /context was destroyed|cannot find context/i.test(err.message)) return undefined;
      throw err;
    });
    const pageState = state?.result?.value;
    if (pageState === "login" && !prompted) {
      logger.info("主 Chrome 中没有有效的 Overleaf 登录态，请在新打开的 Overleaf 标签页完成登录");
      prompted = true;
    }
    if (pageState === "authenticated") {
      const cookieRes = await cdp.send<{ cookies: Cookie[] }>(
        "Network.getCookies",
        { urls: [baseUrl] },
        sessionId,
      );
      const session = cookieRes.cookies?.find((cookie) => cookie.name === "overleaf_session2");
      if (session?.value) return `${session.name}=${session.value}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`主 Chrome 中的 Overleaf 登录未在 ${Math.round(timeoutMs / 1000)} 秒内完成`);
}

/**
 * Reuse the user's already-running Chrome profile for Overleaf authentication.
 * A temporary tab is opened in that profile and closed after the session
 * cookie is captured. The Chrome Cookies database is never read directly.
 */
export async function captureCookieFromMainChrome(
  opts: CaptureOpts = {},
): Promise<string> {
  const baseUrl = "https://www.overleaf.com";
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const cdp = await connectMainChrome();
  let targetId: string | undefined;
  try {
    const created = await cdp.send<{ targetId?: string }>("Target.createTarget", {
      url: `${baseUrl}/project`,
      newWindow: false,
      background: false,
    });
    targetId = created.targetId;
    if (!targetId) throw new Error("主 Chrome 没有返回新建标签页的 targetId");
    logger.info("using the main Chrome profile for Overleaf authentication");
    return await captureMainChromeTarget(cdp, targetId, baseUrl, timeoutMs);
  } finally {
    if (targetId) await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
    cdp.close();
  }
}

async function readDevToolsPort(profile: string, deadline: number): Promise<{ port: number; path: string }> {
  const file = path.join(profile, "DevToolsActivePort");
  while (Date.now() < deadline) {
    try {
      const txt = await fs.readFile(file, "utf8");
      const [portLine, pathLine] = txt.trim().split("\n");
      const port = Number(portLine);
      if (port > 0 && pathLine) return { port, path: pathLine };
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `Browser auth setup failed: Chrome was spawned but did not open its DevTools port within timeout. ` +
      `This is a local environment problem — likely a broken Chrome install or a non-writable profile dir at ${profile}. ` +
      `Do not retry the MCP call without user intervention; it will hit the same error. Ask the user to verify Chrome works manually.`,
  );
}

function chromeFlags(profile: string, insecure: boolean): string[] {
  // Note: no URL argument here. We spawn Chrome with about:blank and then
  // drive the single resulting tab via CDP. Passing the Overleaf URL on the
  // command line in addition to a CDP-created target was racing two parallel
  // /login requests through the same session, which Overleaf rejected with a
  // generic "Session error" page.
  const flags = [
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--no-service-autorun",
    "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter",
    "--password-store=basic",
    "--use-mock-keychain",
    "--new-window",
    "--disk-cache-size=10000000",
  ];
  if (insecure) flags.push("--ignore-certificate-errors");
  flags.push("about:blank");
  return flags;
}

async function waitForDashboard(
  cdp: CdpClient,
  sessionId: string,
  baseUrl: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const loginPath = new URL("/project", baseUrl).pathname; // canonical "/project"
  while (Date.now() < deadline) {
    if (child.exitCode !== null || cdp.isClosed()) {
      throw new Error("Chrome window closed before login completed");
    }
    try {
      const res = await cdp.send<{ result: { value?: string } }>(
        "Runtime.evaluate",
        { expression: "location.pathname", returnByValue: true },
        sessionId,
        5_000,
      );
      const pathname = res.result?.value;
      if (typeof pathname === "string" && new RegExp(`^${loginPath}(/|$)`).test(pathname)) {
        return;
      }
    } catch (err) {
      // Page may be mid-navigation; just retry.
      logger.debug(`waitForDashboard: ${(err as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Login did not complete within ${Math.round(timeoutMs / 1000)}s`);
}

export async function captureCookie(baseUrl: string, opts: CaptureOpts = {}): Promise<string> {
  const config = loadConfig();
  const chromePath = await findChrome(config.browserPath);
  const profile = profileDir();
  await fs.mkdir(profile, { recursive: true });

  // Remove any DevToolsActivePort left behind by a previous Chrome — if we
  // read a stale file, we'd try to connect to a port that nothing is bound
  // to and surface as ECONNREFUSED to the caller. Deleting before spawn
  // means the file's reappearance is a positive signal that the just-
  // spawned Chrome is actually listening.
  await fs.rm(path.join(profile, "DevToolsActivePort"), { force: true });

  const args = chromeFlags(profile, config.insecure);
  logger.info(`launching ${chromePath} (profile=${profile})`);
  const child = spawn(chromePath, args, { stdio: "ignore", detached: false });

  let earlyExitErr: Error | null = null;
  child.once("exit", (code, signal) => {
    if (code !== 0 && code !== null) {
      earlyExitErr = new Error(`Chrome exited (code=${code}, signal=${signal ?? "none"})`);
    }
  });

  const portDeadline = Date.now() + 10_000;
  let cdp: CdpClient | null = null;
  try {
    const { port, path: browserWsPath } = await readDevToolsPort(profile, portDeadline);
    if (earlyExitErr) throw earlyExitErr;
    const browserWsUrl = `ws://127.0.0.1:${port}${browserWsPath}`;
    try {
      cdp = await CdpClient.connect(browserWsUrl);
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      throw new Error(
        `Browser auth setup failed: Chrome wrote a DevTools port (${port}) but the endpoint refused our connection (${msg}). ` +
          `This is a local environment problem, NOT an Overleaf or network issue — retrying the same MCP call will hit the same error. ` +
          `Ask the user to restart Claude (Desktop or Code) so the MCP server is respawned; if the failure persists, the Chrome profile at ${profile} may need to be removed.`,
      );
    }

    // Reuse the about:blank tab Chrome opened on spawn. Creating a second
    // target makes Overleaf see two concurrent /login requests, which it
    // rejects with a generic "Session error" page.
    const targets = await cdp.send<{ targetInfos: Array<{ targetId: string; type: string }> }>(
      "Target.getTargets",
    );
    const pageTarget = targets.targetInfos.find((t) => t.type === "page");
    if (!pageTarget) throw new Error("Chrome opened without a page target");
    const targetId = pageTarget.targetId;
    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId;

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send("Page.navigate", { url: `${baseUrl}/project` }, sessionId);

    const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    await waitForDashboard(cdp, sessionId, baseUrl, child, timeoutMs);

    const cookieRes = await cdp.send<{ cookies: Cookie[] }>(
      "Network.getCookies",
      { urls: [baseUrl] },
      sessionId,
    );
    const cookies = cookieRes.cookies ?? [];
    if (!cookies.some((c) => c.name === "overleaf_session2")) {
      throw new Error("captured page but no overleaf_session2 cookie present");
    }
    const header = cookies.map((c) => `${c.name}=${c.value}`).join("; ");

    return header;
  } finally {
    if (cdp) cdp.close();
    // Don't reach into the browser process; let it exit on its own when the
    // user closes the window. The dedicated profile means it doesn't matter
    // if the window lingers after login.
    if (child.exitCode === null) {
      // Gentle close — Chrome handles SIGTERM by saving session and quitting.
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }
  }
}
