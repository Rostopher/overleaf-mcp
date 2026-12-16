// Interactive sign-in with Chrome. The shared-profile flow only visits the
// Overleaf dashboard. Self-hosted instances use the dedicated profile.

import { promises as fs } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import { logger } from "../util/logger.js";
import { loadConfig } from "../config.js";
import { CdpClient } from "./cdp.js";
import { findChrome } from "./chromeFinder.js";
import {
  chromeUserDataDir,
  connectEverydayChrome,
  connectMainChrome,
  launchProfileTab,
  openProfileTab,
  OVERLEAF_ORIGIN,
  type ChromeProfile,
  type LaunchTab,
} from "./chromeProfile.js";

interface CaptureOpts {
  timeoutMs?: number;
}

interface Cookie {
  name: string;
  value: string;
  domain?: string;
}

function configRoot(): string {
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support");
  if (process.platform === "win32") return process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  return process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
}

export function profileDir(): string {
  return path.join(configRoot(), "overleaf-mcp", "chrome-profile");
}

const DASHBOARD_URL = `${OVERLEAF_ORIGIN}/project`;

// The tab opens on the dashboard. Wait while the user signs in there if
// needed, then read the session cookie of the tab's own profile. Navigating
// the tab again could race a second /login request, which Overleaf rejects.
async function captureMainChromeTarget(cdp: CdpClient, targetId: string, timeoutMs: number): Promise<string> {
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const deadline = Date.now() + timeoutMs;
  let prompted = false;
  while (Date.now() < deadline) {
    const state = await cdp.send<{ result?: { value?: string } }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const path = location.pathname;
          if (location.origin !== ${JSON.stringify(OVERLEAF_ORIGIN)}) return location.protocol.startsWith('http') ? 'login' : 'loading';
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
      logger.info("Sign in to Overleaf in the Chrome tab that just opened. The CLI continues once the dashboard loads.");
      prompted = true;
    }
    if (pageState === "authenticated") {
      const cookieRes = await cdp.send<{ cookies: Cookie[] }>(
        "Network.getCookies",
        { urls: [OVERLEAF_ORIGIN] },
        sessionId,
      );
      const session = cookieRes.cookies?.find((cookie) => cookie.name === "overleaf_session2");
      if (session?.value) return `${session.name}=${session.value}`;
    }
    await delay(500);
  }
  throw new Error(`Overleaf sign-in in Chrome did not complete within ${Math.round(timeoutMs / 1000)}s.`);
}

// Closes the temporary tab and the Chrome connection whatever the outcome.
async function captureInNewTab(cdp: CdpClient, openTab: () => Promise<string>, timeoutMs: number): Promise<string> {
  let targetId: string | undefined;
  try {
    targetId = await openTab();
    return await captureMainChromeTarget(cdp, targetId, timeoutMs);
  } finally {
    if (targetId) await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
    cdp.close();
  }
}

/**
 * Automatic refresh through the user's already-running Chrome. Throws
 * MainChromeUnavailableError when remote debugging is off so the caller can
 * fall back. The Chrome Cookies database is never read directly.
 */
export async function captureCookieFromMainChrome(
  opts: CaptureOpts = {},
): Promise<string> {
  const dataDirs = [chromeUserDataDir()];
  if (process.platform === "linux") dataDirs.push(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "chromium"));
  const cdp = await connectMainChrome(dataDirs, "Allow the connection in Chrome to refresh your Overleaf sign-in.");
  return captureInNewTab(cdp, async () => {
    const { targetId } = await cdp.send<{ targetId?: string }>("Target.createTarget", {
      url: DASHBOARD_URL,
      newWindow: false,
      background: false,
    });
    if (!targetId) throw new Error("Chrome did not return a target id for the new tab.");
    return targetId;
  }, opts.timeoutMs ?? 5 * 60_000);
}

/**
 * `login --main-chrome`: capture the sign-in of the selected everyday Chrome
 * profile. Guides the user to enable remote debugging instead of falling back
 * to the dedicated profile.
 */
export async function captureCookieFromChromeProfile(
  profile: ChromeProfile,
  opts: CaptureOpts & { launch?: LaunchTab; waitMs?: number } = {},
): Promise<string> {
  const launch = opts.launch ?? launchProfileTab;
  const cdp = await connectEverydayChrome(
    profile,
    "Allow the connection in Chrome to save your Overleaf sign-in for the CLI.",
    launch,
    opts.waitMs,
  );
  return captureInNewTab(cdp, () => openProfileTab(cdp, profile, DASHBOARD_URL, launch), opts.timeoutMs ?? 5 * 60_000);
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
