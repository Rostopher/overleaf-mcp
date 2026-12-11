// Recheck the saved identity on the next attempt. A project-level 403 can
// occur with a valid account, so it must not evict the credential on disk.
//
// Lives in its own module to break a would-be cycle: socket.ts imports
// withAuthRetry, but disconnectActive lives in socket.ts. Resolved here via
// a dynamic import.

import { OverleafAuthError } from "../api/errors.js";
import { logger } from "../util/logger.js";
import { clearIdentity } from "./identity.js";

export async function withAuthRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof OverleafAuthError)) throw err;
    logger.info(`auth error, attempting recovery: ${err.message}`);
    clearIdentity();
    const { disconnectActive } = await import("../api/socket.js");
    disconnectActive();
    return await fn();
  }
}
