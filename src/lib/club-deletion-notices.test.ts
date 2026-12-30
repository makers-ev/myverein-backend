import { and, eq, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDatabase, db } from "../db/client.js";
import { messageDeliveries } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { createClub, dropClubs } from "../routes/forms-test-support.js";
import { cancelClubDeletion, requestClubDeletion } from "./club-deletion.js";
import { holdDeletion, unholdDeletion } from "./club-deletion-admin.js";
import { runClubDeletionSweep } from "./club-deletion-sweep.js";
import { deletionWorker, dropDeletion, loadRequest, patchRequest, runDueDeletion } from "./club-deletion-test-support.js";
import { JobRegistry } from "./jobs/registry.js";
import { JobWorker } from "./jobs/worker.js";
import * as dispatcher from "./notify/dispatcher.js";
import { EMAIL_JOB_TYPE, handleEmailDelivery, setMailSender } from "./notify/index.js";
import { reapDeadDeliveries } from "./notify/email-job.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));
// Pass-through spy: lets a test make the sending of the confirmation fail.
vi.mock("./notify/dispatcher.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./notify/dispatcher.js")>();
  return { ...original, notify: vi.fn(original.notify) };
});

/** Wave 18 review W3, W8, W11: wording per origin, notices after a hold and a cancel, no club name left in jobs or deliveries. Real queue. */

const suffix = Date.now();
const DAY = 86_400_000;

describe("club deletion notices: review findings", () => {
  const clubs: Array<Awaited<ReturnType<typeof createClub>>> = [];
  const requestIds: string[] = [];

  beforeAll(async () => {
    for (const label of ["a", "b", "c"]) clubs.push(await createClub(`delnot${label}`, suffix, label === "a" ? { plain: null } : {}));
  }, 60_000);
  afterAll(async () => {
    setMailSender(null);
    for (const id of requestIds) await dropDeletion(id);
    await dropClubs(clubs.map((c) => c.clubId), clubs.flatMap((c) => c.userIds));
    await closeDatabase();
  }, 60_000);

  const request = async (i: number, origin: "owner" | "platform" = "owner") => {
    const row = await requestClubDeletion({ clubId: clubs[i]!.clubId, userId: clubs[i]!.founder.userId, reason: null, origin });
    requestIds.push(row.id);
    return row;
  };
  const sent = (eventKey: string, requestId: string) => db.select().from(messageDeliveries).where(and(eq(messageDeliveries.eventKey, eventKey), like(messageDeliveries.refId, `${requestId}%`)));
  const texts = (rows: Array<{ content: unknown }>) => rows.map((r) => JSON.stringify(r.content)).join("\n");
  const mailWorker = (requestId: string) => {
    const registry = new JobRegistry();
    registry.registerJob(EMAIL_JOB_TYPE, handleEmailDelivery);
    return new JobWorker({ registry, backoffBaseMs: 0, only: sql`${jobs.payload}->>'deliveryId' IN (SELECT id::text FROM message_deliveries WHERE ref_id LIKE ${`${requestId}%`})` });
  };

  it("members who were told about a deletion are told that it was cancelled; nobody is when it was never announced", async () => {
    const first = await request(0);
    await cancelClubDeletion({ clubId: clubs[0]!.clubId, userId: clubs[0]!.founder.userId });
    await deletionWorker(first.id).drain();
    expect(await sent("club_deletion.announced", first.id)).toHaveLength(0);
    expect(await sent("club_deletion.cancelled", first.id)).toHaveLength(0);

    const second = await request(0);
    await deletionWorker(second.id).drain();
    expect(texts(await sent("club_deletion.announced", second.id))).toMatch(/Der Vorsitz hat beantragt.*der Vorsitz kann die Löschung abbrechen/);
    await cancelClubDeletion({ clubId: clubs[0]!.clubId, userId: clubs[0]!.founder.userId });
    await deletionWorker(second.id).drain();
    const rows = await sent("club_deletion.cancelled", second.id);
    expect(rows.filter((r) => r.channel === "email").map((r) => r.userId).sort()).toEqual([...clubs[0]!.userIds].sort());
    expect(texts(rows)).toMatch(/wurde abgebrochen/);
  });

  it("a deletion of the platform neither blames the chairperson nor offers a cancel the owner does not have", async () => {
    const row = await request(1, "platform");
    await patchRequest(row.id, { requestedAt: new Date(Date.now() - 8 * DAY) });
    await runClubDeletionSweep();
    await deletionWorker(row.id).drain();
    await patchRequest(row.id, { scheduledFor: new Date(Date.now() + 0.5 * DAY) });
    await runClubDeletionSweep();
    await deletionWorker(row.id).drain();
    const announced = texts(await sent("club_deletion.announced", row.id));
    const reminders = await sent("club_deletion.reminder", row.id);
    expect(new Set(reminders.map((r) => r.refId)).size).toBe(2);
    for (const text of [announced, texts(reminders)]) {
      expect(text).toContain("Der Betreiber von MyVerein löscht");
      expect(text).not.toMatch(/Vorsitz|abbrechen/);
    }
    expect(texts(reminders)).toMatch(/Vereinsarchiv herunterladen/);
  });

  it("the 2-day reminder comes again after a hold that moved the date, and the members learn the new date", async () => {
    const id = requestIds.at(-1)!;
    const actor = clubs[1]!.founder.userId;
    const before = (await sent("club_deletion.reminder", id)).length;
    await holdDeletion(id, actor, "Prüfung durch den Betreiber");
    // The hold outlasts the date.
    await patchRequest(id, { scheduledFor: new Date(Date.now() - 3 * DAY) });
    const released = await unholdDeletion(id, actor, "Prüfung abgeschlossen");
    await runClubDeletionSweep(new Date(Date.now() + 60_000));
    await deletionWorker(id).drain();
    const reminders = await sent("club_deletion.reminder", id);
    expect(reminders.length).toBe(before + 2); // in-app and e-mail for the new date
    expect(reminders.filter((r) => r.refId === `${id}#reminder_2d#${released.scheduledFor.toISOString().slice(0, 10)}`)).toHaveLength(2);
    expect(texts((await sent("club_deletion.announced", id)).filter((r) => r.refId !== id))).toMatch(/Der Termin hat sich geändert/);
  });

  it("a reminder that fell into a hold is not lost: the release makes it due again", async () => {
    const row = await request(2);
    await patchRequest(row.id, { scheduledFor: new Date(Date.now() + 1.9 * DAY) });
    await runClubDeletionSweep();
    await holdDeletion(row.id, clubs[2]!.founder.userId, "Prüfung durch den Betreiber");
    await deletionWorker(row.id).drain();
    expect(await sent("club_deletion.reminder", row.id)).toHaveLength(0);
    await unholdDeletion(row.id, clubs[2]!.founder.userId, "Prüfung abgeschlossen");
    await runClubDeletionSweep(new Date(Date.now() + 60_000));
    await deletionWorker(row.id).drain();
    expect(await sent("club_deletion.reminder", row.id)).toHaveLength(2);
  });

  it("the confirmation leaves no club name behind: not in the mail that was sent, nor in a job that failed for good", async () => {
    const id = requestIds.at(-1)!;
    const name = `Forms delnotc ${suffix}`;
    // The queue tries twice, both fail: the job is dead, the name and the owners are gone from it.
    await patchRequest(id, { scheduledFor: new Date(Date.now() - 1000) });
    await runClubDeletionSweep();
    await deletionWorker(id, { notify: null }).drain();
    expect(await loadRequest(id)).toMatchObject({ status: "deleted" });
    const confirmation = and(like(jobs.dedupeKey, `%${id}%`), sql`${jobs.payload}->>'kind' = 'confirmation'`);
    const [job] = await db.update(jobs).set({ maxAttempts: 2 }).where(confirmation).returning();
    expect(JSON.stringify(job!.payload)).toContain(name);
    vi.mocked(dispatcher.notify).mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("down"));
    await deletionWorker(id).drain();
    await deletionWorker(id).drain();
    expect((await db.select().from(jobs).where(confirmation))[0]).toMatchObject({ status: "dead", payload: { requestId: id, kind: "confirmation", scrubbed: true } });

    // Killed on its last attempt (no handler ran to the end): the sweeper scrubs it.
    await db.update(jobs).set({ payload: job!.payload }).where(eq(jobs.id, job!.id));
    await runClubDeletionSweep();
    expect((await db.select().from(jobs).where(eq(jobs.id, job!.id)))[0]!.payload).toEqual({ requestId: id, kind: "confirmation", scrubbed: true });

    // The normal case: the mail names the club, afterwards its stored text is empty; a delivery whose job died is wiped as well.
    await db.update(jobs).set({ payload: job!.payload, status: "queued", attempts: 0, runAt: new Date(), finishedAt: null }).where(eq(jobs.id, job!.id));
    await deletionWorker(id).drain();
    const mail = async () => (await sent("club_deletion.confirmed", id)).find((r) => r.channel === "email")!;
    const queued = await mail();
    expect(JSON.stringify(queued.content)).toContain(name);
    const mailJob = sql`${jobs.payload}->>'deliveryId' = ${queued.id}`;
    await db.update(jobs).set({ status: "dead" }).where(mailJob);
    await reapDeadDeliveries();
    expect((await mail()).status).toBe("failed");
    expect(JSON.stringify((await mail()).content)).not.toContain(name);

    await db.update(messageDeliveries).set({ content: queued.content, status: "queued", errorCode: null }).where(eq(messageDeliveries.id, queued.id));
    await db.update(jobs).set({ status: "queued", attempts: 0, runAt: new Date(), finishedAt: null }).where(mailJob);
    const outbox: string[] = [];
    setMailSender(async (m) => {
      outbox.push(m.html);
    });
    await mailWorker(id).drain();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toContain(name);
    expect((await mail()).status).toBe("sent");
    expect(texts(await sent("club_deletion.confirmed", id))).not.toContain(name);
    expect(await runDueDeletion(id)).toMatchObject({ status: "deleted" }); // a repeated sweep changes nothing
  }, 60_000);
});
