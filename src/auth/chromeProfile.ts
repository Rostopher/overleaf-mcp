import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../config.js";
import { findChrome } from "./chromeFinder.js";
import { CdpClient } from "./cdp.js";
import { logger } from "../util/logger.js";

export const OVERLEAF_ORIGIN = "https://www.overleaf.com";
const REMOTE_DEBUGGING_PAGE = "chrome://inspect/#remote-debugging";
const APPROVAL_TIMEOUT_MS = 5 * 60_000;

export interface ChromeProfile {
  dataDir: string;
  args: string[];
}

/**
 * Runs the Chrome executable, as a shortcut would. Chrome accepts only web and
 * file URLs (and plain about:blank) from the command line; other about: and
 * chrome:// URLs open a new tab page instead.
 */
export type LaunchTab = (args: string[], url?: string) => Promise<void>;

export function chromeUserDataDir(): string {
  switch (process.platform) {
    case "win32": return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Google", "Chrome", "User Data");
    case "darwin": return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
    default: return path.join(process.env.CHROME_CONFIG_HOME || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "google-chrome");
  }
}

export async function selectChromeProfile(profile?: string): Promise<ChromeProfile> {
  if (loadConfig().baseUrl !== OVERLEAF_ORIGIN) throw new Error("Main Chrome mode supports https://www.overleaf.com.");
  const standardDir = chromeUserDataDir();
  if (profile === undefined) return { dataDir: standardDir, args: [] };
  const absolute = path.isAbsolute(profile);
  const dir = absolute ? path.normalize(profile) : path.join(standardDir, profile);
  const name = path.basename(dir);
  if ((!absolute && name !== profile) || !name || name.startsWith(".") || /[\\/:\x00-\x1f]/.test(name) ||
      !(await fs.stat(path.join(dir, "Preferences")).catch(() => undefined))?.isFile()) {
    throw new Error("Choose an existing Chrome profile. Use its directory name or the full Profile Path shown in chrome://version.");
  }
  const dataDir = path.dirname(dir);
  const args = [`--profile-directory=${name}`];
  if (path.relative(standardDir, dataDir)) args.unshift(`--user-data-dir=${dataDir}`);
  return { dataDir, args };
}

/** Launch or activate the regular browser, with Chrome's normal interactive settings. */
export async function launchProfileTab(args: string[], url?: string): Promise<void> {
  const child = spawn(await findChrome(undefined, true), url ? [...args, url] : args, { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}

export class MainChromeUnavailableError extends Error {}

export async function connectMainChrome(dataDirs: string[], purpose?: string): Promise<CdpClient> {
  for (const dir of dataDirs) {
    const file = path.join(dir, "DevToolsActivePort");
    const entry = await fs.readFile(file, "utf8").catch(() => "");
    const [port, browserPath] = entry.trim().split(/\r?\n/);
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !/^\/devtools\/browser\/[\w-]+$/.test(browserPath ?? "")) continue;
    if (purpose) logger.info(purpose);
    try { return await CdpClient.connect(`ws://127.0.0.1:${port}${browserPath}`, APPROVAL_TIMEOUT_MS); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") continue;
      const message = (err as Error).message;
      const reason = /handshake has timed out/i.test(message)
        ? `the prompt was not approved within ${APPROVAL_TIMEOUT_MS / 60_000} minutes`
        : message;
      throw new Error(`Chrome did not grant the connection (${reason}). Run the command again and click Allow in Chrome.`, { cause: err });
    }
  }
  const locations = dataDirs.map(dir => path.join(dir, "DevToolsActivePort"));
  throw new MainChromeUnavailableError(`Enable Allow remote debugging in chrome://inspect/#remote-debugging in your everyday Chrome. Checked ${locations.join(", ")}.`);
}

/**
 * Connect to the selected everyday Chrome profile. If Chrome is not accepting
 * connections, start or raise Chrome and wait for the user to enable remote
 * debugging. Chrome then asks the user to approve the connection.
 */
export async function connectEverydayChrome(
  profile: ChromeProfile,
  purpose: string,
  launch: LaunchTab = launchProfileTab,
  waitMs = 5 * 60_000,
): Promise<CdpClient> {
  try {
    return await connectMainChrome([profile.dataDir], purpose);
  } catch (err) {
    if (!(err instanceof MainChromeUnavailableError)) throw err;
  }
  // Chrome refuses to open chrome:// pages from the command line, so the user
  // opens the settings page.
  await launch(profile.args);
  logger.info(
    `Chrome is not accepting connections yet. In Chrome, paste ${REMOTE_DEBUGGING_PAGE} into the address bar, ` +
      `turn on "Allow remote debugging", then approve Chrome's connection prompt. Waiting up to ${Math.ceil(waitMs / 60_000)} min.`,
  );
  const deadline = Date.now() + waitMs;
  for (;;) {
    await delay(1000);
    try {
      // No purpose here: a stale DevToolsActivePort would repeat it every poll.
      return await connectMainChrome([profile.dataDir]);
    } catch (err) {
      if (!(err instanceof MainChromeUnavailableError) || Date.now() >= deadline) throw err;
    }
  }
}

/** Open a web URL in the selected profile and return the tab's DevTools target id. */
export async function openProfileTab(
  cdp: CdpClient,
  profile: ChromeProfile,
  url: string,
  launch: LaunchTab = launchProfileTab,
): Promise<string> {
  // Target.createTarget on the browser endpoint uses Chrome's last-used
  // profile. Launching through Chrome selects the requested profile. The
  // fragment identifies the tab and survives the server's login redirect.
  const marker = `overleaf-cli-${randomUUID()}`;
  await launch(profile.args, `${url}#${marker}`);
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>("Target.getTargets");
    const tab = targetInfos.find(t => t.type === "page" && t.url.includes(marker));
    if (tab) return tab.targetId;
    if (Date.now() >= deadline) throw new Error("Chrome did not open a tab in the selected profile. Check the --profile value.");
    await delay(150);
  }
}
