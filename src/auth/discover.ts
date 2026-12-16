import type { Config } from "../config.js";
import { logger } from "../util/logger.js";
import { captureCookie, captureCookieFromMainChrome } from "./browserLogin.js";
import { MainChromeUnavailableError } from "./chromeProfile.js";

export async function browserLogin(config: Config): Promise<string> {
  // Custom servers and explicit browser settings retain their dedicated profile.
  if (config.baseUrl === "https://www.overleaf.com" && !config.browserPath && !config.insecure) {
    try {
      return await captureCookieFromMainChrome();
    } catch (err) {
      if (!(err instanceof MainChromeUnavailableError)) throw err;
      logger.info(`auth: main Chrome unavailable, using the dedicated profile: ${err.message}`);
    }
  }
  return captureCookie(config.baseUrl);
}
