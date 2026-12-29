import type { Context } from "hono";

import { ClubDeletionPendingError, openDeletionOf } from "../lib/club-deletion-state.js";
import { ClubSuspendedError, suspensionOf } from "../lib/club-platform.js";

/**
 * `deletionGate` (Wave 18 B3), run by `clubGuard` right after `dpaGate`. While the deletion of the club is requested (grace
 * period) or on hold, every WRITING request answers `403 CLUB_DELETION_PENDING`; reading stays open. While the deletion is
 * running (`deleting`) nothing but the status route is reachable. The exemptions (`EXEMPT`, same spirit as the `dpaGate` list):
 * cancelling the deletion, the preview, the archive export, the rights of data subjects (export, erasure requests, revoking a
 * consent) and the self-service writes of the person themself, so nobody loses a right because the club is closing down.
 */
const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export const DELETION_GATE_EXEMPT: RegExp[] = [
  // The deletion itself: cancelling is the way out; the other routes decide on their own (409 for a second request).
  /^(?:POST|DELETE|GET) \/clubs\/[^/]+\/deletion(?:\/preview)?$/,
  // Taking the data along (archive of the club) is the purpose of the grace period.
  /^(?:POST|GET) \/clubs\/[^/]+\/archive-export(?:\/|$)/,
  // Rights of data subjects.
  /\/data-export$/,
  /\/erasure(?:-request|\/plan|\/execute)$/,
  /^(?:POST|PATCH) \/data-subject-requests/,
  /^DELETE \/club-members\/[^/]+\/consents\/[^/]+$/,
  // Self-service of the person themself (and their guardian):
  /^PATCH \/club-members\/me$/,
  /^PUT \/club-members\/[^/]+\/visibility$/,
  /^DELETE \/club-members\/me\/photo$/,
  /^POST \/club-exit-requests$/,
  /^POST \/club-exit-requests\/[^/]+\/withdraw$/,
  /^DELETE \/absences\/[^/]+$/,
  /^DELETE \/guardian\/wards\/[^/]+\/absences\/[^/]+$/,
  /^(?:PUT|PATCH|POST|DELETE) \/notification-preferences/,
  /^(?:POST|DELETE) \/push-tokens/,
  /^POST \/club-inbox\/[^/]+\/read$/,
];

// While the deletion runs: the status, and the cancel route (which answers 409 deletion_running instead of a confusing lock).
const RUNNING_ALLOWED = /^(?:GET|DELETE) \/clubs\/[^/]+\/deletion$/;

/**
 * What stays reachable in a club that is suspended by the platform AND has an open deletion (Wave 18 review W1): the state, the cancel,
 * the archive and the export of the own data (also for a ward). Without it the owner could neither take the data along nor stop the
 * deletion before it is final. Every route keeps its own permission check; without an open deletion the suspension locks everything.
 */
const SUSPENDED_ALLOWED: RegExp[] = [
  /^(?:GET|DELETE) \/clubs\/[^/]+\/deletion$/,
  /^(?:POST|GET) \/clubs\/[^/]+\/archive-export(?:\/|$)/,
  /^GET \/club-members\/me\/data-export$/,
  /^GET \/guardian\/wards\/[^/]+\/data-export$/,
];

/** Suspension check of `clubGuard` (`403 CLUB_SUSPENDED`) with the exemption above. */
export async function suspensionGate(c: Context, clubId: string): Promise<void> {
  const suspension = await suspensionOf(clubId);
  if (!suspension) return;
  if (SUSPENDED_ALLOWED.some((re) => re.test(`${c.req.method} ${c.req.path}`)) && (await openDeletionOf(clubId))) return;
  throw new ClubSuspendedError(suspension);
}

export async function deletionGate(c: Context, clubId: string): Promise<void> {
  const key = `${c.req.method} ${c.req.path}`;
  const open = await openDeletionOf(clubId);
  if (!open) return;
  if (open.status === "deleting") {
    if (RUNNING_ALLOWED.test(key)) return;
    throw new ClubDeletionPendingError(open);
  }
  if (!WRITE_METHODS.has(c.req.method)) return;
  if (DELETION_GATE_EXEMPT.some((re) => re.test(key))) return;
  throw new ClubDeletionPendingError(open);
}
