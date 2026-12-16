import { loadConfig, type Config } from "../config.js";
import { OverleafAuthError } from "../api/errors.js";
import { logger } from "../util/logger.js";
import { browserLogin } from "../auth/discover.js";
import { loadStored, saveStored } from "../auth/cookieStore.js";

export interface Identity {
  baseUrl: string;
  cookie: string;
  csrf: string;
  userId: string;
  userEmail: string;
}

let cached: Identity | null = null;
let pending: Promise<Identity> | null = null;

function extractMeta(html: string, name: string): string | undefined {
  const re = new RegExp(`<meta\\s+name=["']${name}["']\\s+content=["']([^"']*)["']`);
  return html.match(re)?.[1];
}

export async function validateCookie(cookie: string, config: Config = loadConfig()): Promise<Identity> {
  const url = `${config.baseUrl}/project`;
  const res = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: { Cookie: cookie, Connection: "keep-alive" },
  });
  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location && /\/login(?:\/|$)/i.test(new URL(location, url).pathname)) {
    throw new OverleafAuthError("Session cookie rejected (redirected to /login)");
  }
  if (res.status === 401) throw new OverleafAuthError("GET /project returned HTTP 401");
  if (!res.ok) {
    throw new Error(`GET /project returned HTTP ${res.status}`);
  }
  const html = await res.text();
  const userId = extractMeta(html, "ol-user_id");
  const userEmail = extractMeta(html, "ol-usersEmail") ?? "";
  const csrf = config.csrfOverride ?? extractMeta(html, "ol-csrfToken");
  if (!userId) {
    throw new Error(
      "Could not find ol-user_id meta tag on /project page. " +
        "The cookie may be invalid or this is an unsupported Overleaf version.",
    );
  }
  if (!csrf) {
    throw new Error(
      "Could not find ol-csrfToken meta tag and OL_CSRF was not set. " +
        "Pass OL_CSRF as a fallback or check that your Overleaf server emits the meta tag.",
    );
  }
  logger.info(`authenticated as ${userEmail || userId}`);
  return { baseUrl: config.baseUrl, cookie, csrf, userId, userEmail };
}

// `capture` obtains a fresh session cookie. The cookie is saved only after
// Overleaf accepts it.
export async function getIdentity(
  refresh = false,
  capture: (config: Config) => Promise<string> = browserLogin,
): Promise<Identity> {
  if (cached && !refresh) return cached;
  if (pending) return pending;
  const config = loadConfig();
  pending = (async () => {
    if (!refresh) {
      const stored = await loadStored(config.baseUrl);
      if (stored?.cookie) {
        try {
          const identity = await validateCookie(stored.cookie, config);
          logger.debug("auth: using stored cookie");
          return identity;
        } catch (err) {
          if (!(err instanceof OverleafAuthError)) throw err;
          logger.info("auth: stored session expired");
        }
      }
    }
    const cookie = await capture(config);
    let identity: Identity;
    try {
      identity = await validateCookie(cookie, config);
    } catch (err) {
      if (!(err instanceof OverleafAuthError)) throw err;
      throw new Error("Overleaf rejected the browser session. The saved session has been preserved.", { cause: err });
    }
    await saveStored(config.baseUrl, cookie);
    return identity;
  })()
    .then((id) => {
      cached = id;
      return id;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function clearIdentity(): void {
  cached = null;
}
