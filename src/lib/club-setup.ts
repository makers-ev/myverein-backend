import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { member, organization } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { calendars } from "../db/schema/calendars.js";
import { clubMembers, memberCategories } from "../db/schema/club-members.js";
import { clubRegistrations } from "../db/schema/club-registrations.js";
import { clubPrivacyNotices } from "../db/schema/club-privacy-notices.js";
import { clubPublicProfiles } from "../db/schema/club-public-profiles.js";
import { clubRoles } from "../db/schema/club-roles.js";
import { clubSettings } from "../db/schema/club-settings.js";
import { clubAnnouncements } from "../db/schema/communication.js";
import { departments } from "../db/schema/departments.js";
import { documentFolders } from "../db/schema/documents.js";
import { events } from "../db/schema/events.js";
import { forms, formVersions, memberFieldDefinitions } from "../db/schema/forms.js";
import { locations } from "../db/schema/locations.js";
import { registrationDefaults } from "./club-defaults.js";
import { hasClubPermission, type ClubPermission } from "./club-permissions.js";
import { todayBerlin } from "./member-lifecycle.js";
import { visibleStatusCondition } from "./member-read-scope.js";

/**
 * Club setup progress (Wave 17 B1/B2): the 17 "first steps" of a club with their state, computed from existence probes.
 * The result carries ONLY booleans and states -- never texts, addresses, sender names or any other content (the caller
 * may hold `club_info:write` but not the right to read, say, the privacy settings). Reading never writes anything.
 */

export const SETUP_PHASES = ["grundlagen", "mitglieder", "datenschutz", "kommunikation", "betrieb", "aussenwirkung"] as const;
export type SetupPhase = (typeof SETUP_PHASES)[number];

export type SetupState = "open" | "default" | "custom";

interface StepDef {
  key: string;
  phase: SetupPhase;
  required: boolean;
  /** Only steps that cannot be measured from data can be confirmed with "Habe ich geprueft". */
  ackable: boolean;
  /** The caller needs ALL of these to edit the target of the step (`canEdit`). */
  permissions: readonly ClubPermission[];
}

/** Catalogue order = response order (phase by phase, inside a phase as in the plan). */
export const SETUP_STEPS = [
  { key: "logo", phase: "grundlagen", required: true, ackable: false, permissions: ["branding:write"] },
  { key: "letterhead", phase: "grundlagen", required: true, ackable: false, permissions: ["branding:write"] },
  { key: "departments", phase: "grundlagen", required: true, ackable: false, permissions: ["departments:write"] },
  { key: "roles", phase: "grundlagen", required: true, ackable: true, permissions: ["roles:write"] },
  { key: "members", phase: "mitglieder", required: true, ackable: false, permissions: ["members:write"] },
  { key: "categories", phase: "mitglieder", required: true, ackable: true, permissions: ["members:write"] },
  { key: "profile_fields", phase: "mitglieder", required: false, ackable: false, permissions: ["forms:write"] },
  { key: "exit_form", phase: "mitglieder", required: true, ackable: true, permissions: ["forms:write", "members:write"] },
  { key: "privacy_notice", phase: "datenschutz", required: true, ackable: false, permissions: ["privacy:manage"] },
  { key: "consents", phase: "datenschutz", required: true, ackable: true, permissions: ["privacy:manage"] },
  { key: "retention", phase: "datenschutz", required: true, ackable: true, permissions: ["privacy:manage"] },
  { key: "mail_sender", phase: "kommunikation", required: true, ackable: false, permissions: ["announcements:write"] },
  { key: "calendar", phase: "betrieb", required: true, ackable: false, permissions: ["calendars:write"] },
  { key: "location", phase: "betrieb", required: true, ackable: false, permissions: ["locations:write"] },
  { key: "documents", phase: "betrieb", required: false, ackable: true, permissions: ["documents:manage"] },
  { key: "first_announcement", phase: "betrieb", required: false, ackable: false, permissions: ["announcements:write"] },
  { key: "public_page", phase: "aussenwirkung", required: false, ackable: false, permissions: ["public_profile:write"] },
] as const satisfies readonly StepDef[];

export type ClubSetupKey = (typeof SETUP_STEPS)[number]["key"];
export const CLUB_SETUP_KEYS = SETUP_STEPS.map((s) => s.key) as [ClubSetupKey, ...ClubSetupKey[]];
export const ACKABLE_SETUP_KEYS: readonly string[] = SETUP_STEPS.filter((s) => s.ackable).map((s) => s.key);

export interface SetupStepView {
  key: ClubSetupKey;
  phase: SetupPhase;
  required: boolean;
  state: SetupState;
  acknowledged: boolean;
  ackable: boolean;
  canEdit: boolean;
}

export interface SetupView {
  steps: SetupStepView[];
  progress: { done: number; total: number };
  dismissed: boolean;
  introPending: boolean;
}

/** Everything the states are derived from. Booleans and the few values needed for a comparison; never leaves this module. */
export interface SetupFacts {
  clubName: string;
  settings: {
    brandLogoKey: string | null;
    letterheadAddress: string | null;
    /** Any of representatives / contact / footer of the letterhead is filled. */
    letterheadExtrasSet: boolean;
    noticePeriodDays: number | null;
    noticeMode: string | null;
    privacyController: string | null;
    privacyContact: string | null;
    senderName: string | null;
    signature: string | null;
    publicProfileEnabled: boolean;
    acknowledged: string[];
  };
  /** Letterhead address the seed wrote from the approved founding application (null: no approved application, e.g. an old club). */
  seededLetterheadAddress: string | null;
  hasDepartment: boolean;
  hasRole: boolean;
  hasOtherMember: boolean;
  hasCategory: boolean;
  hasProfileField: boolean;
  /** Highest published version of the exit form; null = the club has no published exit form yet. */
  exitFormVersion: number | null;
  hasPublishedPrivacyNotice: boolean;
  hasCalendar: boolean;
  hasEvent: boolean;
  hasLocation: boolean;
  hasFolder: boolean;
  hasAnnouncement: boolean;
  publicPageLive: boolean;
}

const filled = (v: string | null | undefined): boolean => v != null && v.trim() !== "";

/** Pure derivation of the state of every step (unit-testable without a database). */
export function deriveSetupStates(f: SetupFacts): Record<ClubSetupKey, SetupState> {
  const s = f.settings;
  const acked = (key: ClubSetupKey) => s.acknowledged.includes(key);
  const flag = (done: boolean, standardExists: boolean): SetupState => (done ? "custom" : standardExists ? "default" : "open");
  return {
    logo: flag(filled(s.brandLogoKey), false),
    // Only the value taken over from the founding application (and nothing else) is the standard; anything else is "angepasst".
    letterhead: !filled(s.letterheadAddress) ? "open" : s.letterheadAddress!.trim() === f.seededLetterheadAddress?.trim() && !s.letterheadExtrasSet ? "default" : "custom",
    departments: flag(f.hasDepartment, false),
    roles: flag(acked("roles"), f.hasRole),
    members: flag(f.hasOtherMember, false),
    categories: flag(acked("categories"), f.hasCategory),
    profile_fields: flag(f.hasProfileField, false),
    exit_form: flag(acked("exit_form") || (f.exitFormVersion ?? 0) > 1 || s.noticePeriodDays !== null || filled(s.noticeMode), true),
    privacy_notice: flag(f.hasPublishedPrivacyNotice && filled(s.privacyController) && filled(s.privacyContact), false),
    // The standard purposes and the platform retention periods live in code, so a standard always applies.
    consents: flag(acked("consents"), true),
    retention: flag(acked("retention"), true),
    // The runtime fallback (club name as sender) always applies; a set name or signature is "angepasst".
    mail_sender: flag(filled(s.senderName) || filled(s.signature), true),
    calendar: flag(f.hasEvent, f.hasCalendar),
    location: flag(f.hasLocation, false),
    documents: flag(acked("documents"), f.hasFolder),
    first_announcement: flag(f.hasAnnouncement, false),
    public_page: flag(f.publicPageLive, false),
  };
}

/** Builds the response from the facts and the rights of the caller. */
export function buildSetupView(f: SetupFacts, roleTypes: readonly string[], dismissedAt: Date | null, introPending: boolean): SetupView {
  const states = deriveSetupStates(f);
  const steps: SetupStepView[] = SETUP_STEPS.map((def) => ({
    key: def.key,
    phase: def.phase,
    required: def.required,
    state: states[def.key],
    // Only a confirmation of an ackable step counts; stale keys of steps that cannot be confirmed are ignored.
    acknowledged: def.ackable && f.settings.acknowledged.includes(def.key),
    ackable: def.ackable,
    canEdit: def.permissions.every((p) => hasClubPermission(roleTypes, p)),
  }));
  const required = steps.filter((s) => s.required);
  return { steps, progress: { done: required.filter((s) => s.state === "custom").length, total: required.length }, dismissed: dismissedAt !== null, introPending };
}

/** Rights needed to acknowledge a step = the rights to edit its target (same list as `canEdit`). */
export function canEditSetupStep(key: ClubSetupKey, roleTypes: readonly string[]): boolean {
  const def = SETUP_STEPS.find((s) => s.key === key)!;
  return def.permissions.every((p) => hasClubPermission(roleTypes, p));
}

const exists = async (q: PromiseLike<unknown[]>): Promise<boolean> => (await q).length > 0;

/** Loads the facts with parallel existence probes (LIMIT 1/2, no counts). Read-only. */
export async function loadSetupFacts(clubId: string): Promise<{ facts: SetupFacts; dismissedAt: Date | null; introPending: boolean }> {
  const [org, row, approvedReg, ...probes] = await Promise.all([
    db.select({ name: organization.name }).from(organization).where(eq(organization.id, clubId)).limit(1),
    db.select().from(clubSettings).where(eq(clubSettings.clubId, clubId)).limit(1),
    db.select().from(clubRegistrations).where(and(eq(clubRegistrations.clubId, clubId), eq(clubRegistrations.status, "approved"))).limit(1),
    exists(db.select({ one: sql`1` }).from(departments).where(eq(departments.clubId, clubId)).limit(1)),
    exists(db.select({ one: sql`1` }).from(clubRoles).innerJoin(member, eq(member.id, clubRoles.memberId)).where(eq(member.organizationId, clubId)).limit(1)),
    // "Members" is done once somebody besides the founder is in the club (LIMIT 2).
    db.select({ one: sql`1` }).from(clubMembers).where(and(eq(clubMembers.clubId, clubId), visibleStatusCondition(todayBerlin()))).limit(2).then((r) => r.length > 1),
    exists(db.select({ one: sql`1` }).from(memberCategories).where(and(eq(memberCategories.clubId, clubId), isNull(memberCategories.archivedAt))).limit(1)),
    exists(db.select({ one: sql`1` }).from(memberFieldDefinitions).where(and(eq(memberFieldDefinitions.clubId, clubId), isNull(memberFieldDefinitions.archivedAt))).limit(1)),
    db
      .select({ version: formVersions.version })
      .from(forms)
      .innerJoin(formVersions, eq(formVersions.formId, forms.id))
      .where(and(eq(forms.clubId, clubId), eq(forms.purpose, "austritt"), isNull(forms.archivedAt), eq(formVersions.status, "published")))
      .orderBy(desc(formVersions.version))
      .limit(1),
    exists(db.select({ one: sql`1` }).from(clubPrivacyNotices).where(and(eq(clubPrivacyNotices.clubId, clubId), isNotNull(clubPrivacyNotices.publishedAt))).limit(1)),
    exists(db.select({ one: sql`1` }).from(calendars).where(eq(calendars.clubId, clubId)).limit(1)),
    exists(db.select({ one: sql`1` }).from(events).innerJoin(calendars, eq(calendars.id, events.calendarId)).where(eq(calendars.clubId, clubId)).limit(1)),
    exists(db.select({ one: sql`1` }).from(locations).where(eq(locations.clubId, clubId)).limit(1)),
    exists(db.select({ one: sql`1` }).from(documentFolders).where(eq(documentFolders.clubId, clubId)).limit(1)),
    exists(db.select({ one: sql`1` }).from(clubAnnouncements).where(eq(clubAnnouncements.clubId, clubId)).limit(1)),
    exists(db.select({ one: sql`1` }).from(clubPublicProfiles).where(and(eq(clubPublicProfiles.clubId, clubId), isNotNull(clubPublicProfiles.publishedAt))).limit(1)),
  ] as const);
  const [hasDepartment, hasRole, hasOtherMember, hasCategory, hasProfileField, exitRows, hasPublishedPrivacyNotice, hasCalendar, hasEvent, hasLocation, hasFolder, hasAnnouncement, hasPublishedProfile] = probes as unknown as [
    boolean, boolean, boolean, boolean, boolean, Array<{ version: number }>, boolean, boolean, boolean, boolean, boolean, boolean, boolean,
  ];
  const s = row[0];
  const acknowledged = Array.isArray(s?.setupAcknowledged) ? s.setupAcknowledged.filter((k): k is string => typeof k === "string") : [];
  return {
    facts: {
      clubName: org[0]?.name ?? "",
      settings: {
        brandLogoKey: s?.brandLogoKey ?? null,
        letterheadAddress: s?.letterheadAddress ?? null,
        letterheadExtrasSet: filled(s?.letterheadRepresentatives) || filled(s?.letterheadContact) || filled(s?.letterheadFooter),
        noticePeriodDays: s?.noticePeriodDays ?? null,
        noticeMode: s?.noticeMode ?? null,
        privacyController: s?.privacyController ?? null,
        privacyContact: s?.privacyContact ?? null,
        senderName: s?.senderName ?? null,
        signature: s?.signature ?? null,
        publicProfileEnabled: s?.publicProfileEnabled ?? false,
        acknowledged,
      },
      seededLetterheadAddress: approvedReg[0] ? registrationDefaults(approvedReg[0]).letterheadAddress : null,
      hasDepartment,
      hasRole,
      hasOtherMember,
      hasCategory,
      hasProfileField,
      exitFormVersion: exitRows[0]?.version ?? null,
      hasPublishedPrivacyNotice,
      hasCalendar,
      hasEvent,
      hasLocation,
      hasFolder,
      hasAnnouncement,
      publicPageLive: hasPublishedProfile && (s?.publicProfileEnabled ?? false),
    },
    dismissedAt: s?.setupDismissedAt ?? null,
    introPending: s?.setupIntroPending ?? false,
  };
}

/** The setup overview of a club for a caller with the given club roles. Read-only. */
export async function loadSetupView(clubId: string, roleTypes: readonly string[]): Promise<SetupView> {
  const { facts, dismissedAt, introPending } = await loadSetupFacts(clubId);
  return buildSetupView(facts, roleTypes, dismissedAt, introPending);
}
