import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";

import { captureCookieFromChromeProfile } from "../../src/auth/browserLogin.js";
import { connectEverydayChrome, MainChromeUnavailableError, type ChromeProfile } from "../../src/auth/chromeProfile.js";

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
}

// Stands in for Chrome's browser-level DevTools endpoint. Runtime.evaluate
// replays `pageStates`; the last state repeats.
async function fakeChrome(pageStates: string[]) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const targets: TargetInfo[] = [];
  const navigations: string[] = [];
  const closed: string[] = [];
  server.on("connection", (ws) => ws.on("message", (raw) => {
    const { id, method, params, sessionId } = JSON.parse(raw.toString());
    const results: Record<string, () => unknown> = {
      "Target.getTargets": () => ({ targetInfos: targets }),
      "Target.attachToTarget": () => ({ sessionId: `session-${params.targetId}` }),
      "Page.navigate": () => (navigations.push(params.url), { frameId: "frame" }),
      "Runtime.evaluate": () => ({ result: { value: pageStates.length > 1 ? pageStates.shift() : pageStates[0] } }),
      "Network.getCookies": () => ({
        cookies: [
          { name: "GCLB", value: "affinity" },
          { name: "overleaf_session2", value: "s%3Asecret" },
        ],
      }),
      "Target.closeTarget": () => (closed.push(params.targetId), { success: true }),
    };
    ws.send(JSON.stringify({ id, sessionId, result: results[method]?.() ?? {} }));
  }));
  return {
    port: (server.address() as AddressInfo).port,
    targets,
    navigations,
    closed,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function profileDir(): Promise<ChromeProfile> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "overleaf-chrome-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  return { dataDir, args: ["--profile-directory=Default"] };
}

describe("login --main-chrome", () => {
  it("waits for remote debugging, then saves the session of the selected profile", async () => {
    const chrome = await fakeChrome(["loading", "login", "authenticated"]);
    cleanups.push(chrome.close);
    const profile = await profileDir();
    const launches: Array<{ args: string[]; url?: string }> = [];
    const launch = async (args: string[], url?: string) => {
      launches.push({ args, url });
      if (url === undefined) {
        // Chrome is raised; the user turns on "Allow remote debugging" and
        // Chrome publishes its port.
        await writeFile(path.join(profile.dataDir, "DevToolsActivePort"), `${chrome.port}\n/devtools/browser/test-id\n`);
      } else {
        chrome.targets.push({ targetId: "overleaf-tab", type: "page", url });
      }
    };

    const cookie = await captureCookieFromChromeProfile(profile, { launch, timeoutMs: 10_000 });

    assert.equal(cookie, "overleaf_session2=s%3Asecret");
    assert.deepEqual(launches.map((l) => l.args), [["--profile-directory=Default"], ["--profile-directory=Default"]]);
    assert.equal(launches[0].url, undefined);
    // Chrome accepts only web URLs from the command line; the tab opens on the
    // dashboard and is not navigated again.
    assert.match(launches[1].url ?? "", /^https:\/\/www\.overleaf\.com\/project#overleaf-cli-[\da-f-]{36}$/);
    assert.deepEqual(chrome.navigations, []);
    assert.deepEqual(chrome.closed, ["overleaf-tab"]);
  });

  it("reports a refused connection instead of waiting for remote debugging", async () => {
    const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient: () => false });
    await once(chrome, "listening");
    cleanups.push(() => new Promise<void>((resolve) => chrome.close(() => resolve())));
    const profile = await profileDir();
    const { port } = chrome.address() as AddressInfo;
    await writeFile(path.join(profile.dataDir, "DevToolsActivePort"), `${port}\n/devtools/browser/test-id\n`);
    let launched = false;

    await assert.rejects(
      connectEverydayChrome(profile, "approve", async () => { launched = true; }),
      /Chrome did not grant the connection \(Unexpected server response: 401\)/,
    );
    assert.equal(launched, false);
  });

  it("stops waiting when remote debugging stays off", async () => {
    const profile = await profileDir();
    await assert.rejects(
      connectEverydayChrome(profile, "approve", async () => undefined, 10),
      MainChromeUnavailableError,
    );
  });

  it("closes its tab when sign-in does not complete in time", async () => {
    const chrome = await fakeChrome(["login"]);
    cleanups.push(chrome.close);
    const profile = await profileDir();
    await writeFile(path.join(profile.dataDir, "DevToolsActivePort"), `${chrome.port}\n/devtools/browser/test-id\n`);
    const launch = async (_args: string[], url?: string) => {
      chrome.targets.push({ targetId: "overleaf-tab", type: "page", url: url ?? "" });
    };

    await assert.rejects(
      captureCookieFromChromeProfile(profile, { launch, timeoutMs: 700 }),
      /did not complete within/,
    );
    assert.deepEqual(chrome.closed, ["overleaf-tab"]);
  });
});
