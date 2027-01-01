# Graph Report - myverein-backend  (2026-12-30)

## Corpus Check
- 701 files · ~800,266 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 9 file(s) not represented in the graph (top: (none) 7, .example 1, .conf 1)

## Summary
- 6069 nodes · 24571 edges · 163 communities (141 shown, 22 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 244 edges (avg confidence: 0.85)
- Token cost: 401,435 input · 0 output

## Graph Freshness
- Built from commit: `d7fb3bea`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- hono
- rights-matrix.test.ts
- club-deletion-job.ts
- errors.ts
- reminders.ts
- Backend Service
- dispatcher.ts
- club-member-custom-fields.ts
- event-notify.ts
- routes/club-members.ts
- handlers.ts
- schema/forms.ts
- guardian.ts
- form-schema.ts
- Shared-Postgres audit trail enables transactional audit writes
- shutdown() function
- routes/acknowledgements.ts
- routes/time-tracking.ts
- ref_node_crypto
- .constructor
- hasClubPermission
- .constructor
- schema/communication.ts
- lib/ballots.ts
- erasure.ts
- .constructor
- form-submissions.ts
- lib/media.ts
- club-deletion-registration.test.ts
- club-permissions.ts
- club-exit-requests.test.ts
- Single central AppError-to-HTTP mapping point
- member-invites.ts
- writeAudit
- notification-preferences.ts
- package.json
- logger.ts
- minutes.ts
- pdf/registry.ts
- lib/beta-requests.ts
- public-clubs.ts
- event-guests.ts
- schema/meetings.ts
- lib/club-archive.ts
- schema/documents.ts
- public-profile.ts
- seed-demo.ts
- lib/metrics.ts
- pg
- routes/club-exit-requests.ts
- routes/club-registrations.ts
- schema/club-members.ts
- assembly-rules.ts
- lib/member-cards.ts
- public-events.ts
- lib/club-setup.ts
- routes/sponsors.ts
- club-members-lifecycle.test.ts
- backend
- routes/locations.ts
- club-announcements.ts
- demo/assembly.ts
- association-report.ts
- lib/documents.ts
- lib/club-leads.ts
- assembly-invitation.ts
- Better Auth Instance (auth.ts)
- assembly-attendance.ts
- meeting-assembly.ts
- render.ts
- member-import.ts
- retention.test.ts
- privacy-notice.ts
- lib/event-series.ts
- recurrence.ts
- routes/meetings.ts
- lib/event-attendance.ts
- accountOf
- backend-reviewer agent
- routes/member-documents.ts
- migration-counts.test.ts
- ics.ts
- contributors.ts
- shiftDays
- backend
- event-test-support.ts
- routes/event-series.ts
- availability-hints.ts
- effectiveStatus
- members.ts
- club-branding.ts
- elections.test.ts
- admin-club-registrations.ts
- ballots.test.ts
- schema/privacy.ts
- member-csv.ts
- schema/event-series.ts
- categories.ts
- routes/audit-log.ts
- scripts
- places.ts
- schema/locations.ts
- email.ts
- assembly-voting-roll.test.ts
- image-sanitize.ts
- createEventFixture
- src/worker.ts
- admin-stats.ts
- lib/club-platform.ts
- assembly-invitations.test.ts
- club-members-b5.test.ts
- compilerOptions
- holidays-de.ts
- lib/attendance-report.ts
- event-series-refill.ts
- inventory-status.ts
- jobs-metrics.ts
- schema/availability.ts
- exit-notice.ts
- time.ts
- xlsx.ts
- document-retention-sync.ts
- media-url.ts
- safe-external-url.ts
- lib/media-gate.test.ts
- public-beta-requests.metrics.test.ts
- accounts Resource (App-Owned)
- clubGuard middleware
- demo/communication.ts
- Getting started
- emailTemplate.ts
- recordConsent
- Repo Lead Orchestration Workflow
- deploy.sh
- build
- Adding a new API route
- /admin/activity-stats Route
- docker-entrypoint.sh
- ObjectWriter
- loadParticipation
- club_roles table
- MyVerein Backend
- Better Auth Backend Template
- auth.ts welcome-notification hook (databaseHooks.user.create)
- drizzle-orm
- auth.ts password-reset callbackURL fallback
- GET /events.ics
- In-Memory Rate Limiting Decision
- adminGuard middleware
- /internal/stats Route
- beta-requests.test.ts
- lib/email.ts module
- errors.ts module
- _template_website-view-only
- sendResetPassword Hook
- sendVerificationEmail Hook
- Orchestration

## God Nodes (most connected - your core abstractions)
1. `drizzle-orm` - 454 edges
2. `db` - 385 edges
3. `writeAudit()` - 257 edges
4. `hono` - 230 edges
5. `vitest` - 226 edges
6. `clubMembers` - 196 edges
7. `user table` - 166 edges
8. `hasClubPermission()` - 157 edges
9. `todayBerlin()` - 156 edges
10. `organization` - 154 edges

## Surprising Connections (you probably didn't know these)
- `MyVerein Backend` --references--> `MyVerein Logo`  [INFERRED]
  README.md → assets/myverein-logo.png
- `backend-reviewer agent` --conceptually_related_to--> `CI backend job`  [INFERRED]
  .claude/agents/backend-reviewer.md → .github/workflows/ci.yml
- `Postgres DB Service` --semantically_similar_to--> `CI GitHub Actions workflow`  [INFERRED] [semantically similar]
  compose.yml → .github/workflows/ci.yml
- `sendEmail() (src/lib/email.ts)` --references--> `Resend/SMTP email precedence decision`  [INFERRED]
  src/lib/email.ts → README.md
- `notification_state Table` --references--> `Better Auth Backend README`  [EXTRACTED]
  src/db/schema/notifications.ts → README.md

## Import Cycles
- 2-file cycle: `src/db/schema/assembly.ts -> src/db/schema/meetings.ts -> src/db/schema/assembly.ts`
- 2-file cycle: `src/lib/member-cards.ts -> src/lib/member-lifecycle.ts -> src/lib/member-cards.ts`
- 3-file cycle: `src/lib/consent.ts -> src/lib/member-lifecycle.ts -> src/lib/member-cards.ts -> src/lib/consent.ts`
- 4-file cycle: `src/lib/club-members.ts -> src/lib/member-lifecycle.ts -> src/lib/member-cards.ts -> src/lib/consent.ts -> src/lib/club-members.ts`
- 4-file cycle: `src/lib/consent.ts -> src/lib/member-photos.ts -> src/lib/member-lifecycle.ts -> src/lib/member-cards.ts -> src/lib/consent.ts`
- 5-file cycle: `src/lib/consent.ts -> src/lib/member-photos.ts -> src/lib/guardian-scope.ts -> src/lib/member-lifecycle.ts -> src/lib/member-cards.ts -> src/lib/consent.ts`

## Hyperedges (group relationships)
- **Welcome Notification Override Flow** — src_auth_auth_ts_user_create_hook, src_db_schema_notifications_ts_notificationtemplate, src_routes_admin_notification_templates_ts_patch, src_db_schema_notifications_ts_notification [EXTRACTED 0.95]
- **Notification Translations Migration Flow** — migration_0003, migration_0004, migration_0005, src_db_schema_notifications_ts_notification, src_db_schema_notifications_ts_notificationtemplate [EXTRACTED 0.95]
- **Request auth/guard pipeline** — readme_session_guard, readme_club_guard, readme_admin_guard [EXTRACTED 1.00]
- **Club/membership data model** — readme_organization_club, readme_club_memberships, readme_club_roles, readme_member_role [EXTRACTED 1.00]
- **Backend build, review and CI pipeline** — claude_agents_api_dev_agent, claude_agents_backend_reviewer_agent, github_workflows_ci_workflow [INFERRED 0.75]

## Communities (163 total, 22 thin omitted)

### Community 0 - "hono"
Cohesion: 0.02
Nodes (169): hono, closeDatabase(), auditLog, AuditLogRow, NewAuditLogRow, clubMembers, documentFolders, documents (+161 more)

### Community 1 - "rights-matrix.test.ts"
Cohesion: 0.03
Nodes (100): clubPlans, clubStatusHistory, JOB_STATUSES, JobStatus, dpaAcceptances, app, AppType, baseSecureHeaders (+92 more)

### Community 2 - "club-deletion-job.ts"
Cohesion: 0.02
Nodes (181): session, calendarFeedTokens, clubArchiveExports, CLUB_DELETION_STATUSES, ClubDeletionEventRow, clubDeletionEvents, ClubDeletionProposalRow, clubDeletionProposals (+173 more)

### Community 3 - "errors.ts"
Cohesion: 0.04
Nodes (120): @hono/zod-validator, zod, MemberCardRow, ReportScope, AUDIT_EVENTS, auditContext, AuditEventSpec, AuditEventType (+112 more)

### Community 4 - "reminders.ts"
Cohesion: 0.03
Nodes (102): clubMemberInvites, ADR-0003, clubSettings, ClubSettingsRow, AnnouncementAudience, InventoryDamageReportRow, inventoryDamageReportsRelations, InventoryItemRow (+94 more)

### Community 5 - "Backend Service"
Cohesion: 0.18
Nodes (7): Backend Service, Postgres DB Service, pgdata Volume, CI GitHub Actions workflow, npm scripts (lint/build/test/migrate), deploy.sh Script, Jenkins Pipeline Example

### Community 6 - "dispatcher.ts"
Cohesion: 0.03
Nodes (102): CommunicationChannel, normalizeEmail(), isClubSuspended(), sentWhileSuspended(), isValidTimezone(), LOGO_CID, categoryOf(), DeliveryInsert (+94 more)

### Community 7 - "club-member-custom-fields.ts"
Cohesion: 0.03
Nodes (100): FIELD_EDITABLE_BY, FIELD_VISIBLE_TO, MemberFieldDefinitionRow, addDays(), CREDENTIAL_STATUSES, CredentialExpiry, credentialExpiry(), CredentialStatus (+92 more)

### Community 8 - "event-notify.ts"
Cohesion: 0.05
Nodes (101): helperShifts, helperSignups, helperStations, helperSwapRequests, SWAP_STATUSES, SwapStatus, notifyAbsence(), handleAgeTransitionMemberNotify() (+93 more)

### Community 9 - "routes/club-members.ts"
Cohesion: 0.03
Nodes (89): ClubMemberInviteRow, memberNumberTaken(), formatCredential(), listDefinitions(), DEFAULT_LEVELS, FieldLevels, HAS, levelAllows() (+81 more)

### Community 10 - "handlers.ts"
Cohesion: 0.03
Nodes (86): AGE_TRANSITION_INTERVAL_MS, AGE_TRANSITION_JOB_TYPE, AGE_TRANSITION_MEMBER_JOB_TYPE, handlePublishAnnouncement(), AudienceLimitError, BALLOT_REMINDER_HOURS, BALLOT_SWEEP_INTERVAL_MS, BALLOT_SWEEP_JOB_TYPE (+78 more)

### Community 11 - "schema/forms.ts"
Cohesion: 0.04
Nodes (82): ADR-0004, ClubApplicationRow, clubApplications, clubApplicationsRelations, NewClubApplicationRow, FieldEditableBy, FieldVisibleTo, FORM_PURPOSES (+74 more)

### Community 12 - "guardian.ts"
Cohesion: 0.04
Nodes (79): ABSENCE_KINDS, ABSENCE_NOTE_MAX, AbsenceReportRow, absenceReports, WardEventResponseRow, wardEventResponses, calendarVisibility, calendarVisibilityRelations (+71 more)

### Community 13 - "form-schema.ts"
Cohesion: 0.04
Nodes (80): ApplicationListExtras, ApplicationReview, buildApplicationReview(), subjectAge(), clubCategories(), consentEvidenceOf(), DefinitionLookup, DuplicateHint (+72 more)

### Community 16 - "routes/acknowledgements.ts"
Cohesion: 0.05
Nodes (77): DocumentFolderRow, DocumentPermissionRow, DocumentRow, DocumentVersionRow, ACK_NOTICE, Audience, derivedStatus(), derivedStatusSql (+69 more)

### Community 17 - "routes/time-tracking.ts"
Cohesion: 0.04
Nodes (73): clubMemberDepartments, eventRegistrationSettings, EventRideRequestRow, eventRideRequests, EventRideRow, eventRides, LocationBookingRow, RateCardRow (+65 more)

### Community 18 - "ref_node_crypto"
Cohesion: 0.04
Nodes (59): MEDIA_KINDS, MEDIA_VISIBILITIES, NewMediaFileRow, ARCHIVE_EXPORT_JOB_TYPE, app, call, suffix, putObject() (+51 more)

### Community 19 - ".constructor"
Cohesion: 0.04
Nodes (77): CalendarRow, EventRow, normalizeGender(), ClubPermission, assertEventScope(), hasClubWidePermission(), loadClubEvent(), loadVisibleEvent() (+69 more)

### Community 20 - "hasClubPermission"
Cohesion: 0.05
Nodes (78): assertOwner(), shapeDeletionStatus(), verifyFreshAuth(), hasClubPermission(), canEditSetupStep(), answerCell(), loadParticipants(), consentTextSha256() (+70 more)

### Community 21 - ".constructor"
Cohesion: 0.04
Nodes (77): ConsentAction, ConsentGivenBy, withdrawAbsence(), ActingRelation, actingRelation(), assertConfirmName(), normalizeName(), isUuid() (+69 more)

### Community 22 - "schema/communication.ts"
Cohesion: 0.03
Nodes (56): clubLeads, LEAD_SOURCES, LEAD_STATUSES, AnnouncementStatus, clubAnnouncements, DELIVERY_STATUSES, DeliveryStatus, MessageDeliveryRow (+48 more)

### Community 23 - "lib/ballots.ts"
Cohesion: 0.04
Nodes (75): BALLOT_AUDIENCES, BALLOT_KINDS, BALLOT_MODES, BALLOT_OPTION_KINDS, BALLOT_STATUSES, BallotOptionRow, ballotOptions, BallotRow (+67 more)

### Community 24 - "erasure.ts"
Cohesion: 0.05
Nodes (57): ERROR_CODES, readme, sources(), srcRoot, ErrorCode, recordKeyReturnsForRemovedAccount(), itemsBoundToAccount(), unlinkAccount() (+49 more)

### Community 25 - ".constructor"
Cohesion: 0.07
Nodes (56): member, clubMemberStatusHistory, FormSubmissionRow, convertLead(), assertRejoinAllowed(), ensureClubMember(), findCategoryByKey(), lockCategoryShared() (+48 more)

### Community 26 - "form-submissions.ts"
Cohesion: 0.07
Nodes (62): applicationPendingError(), createApplicationForSubmission(), assertGuardianMayApply(), checkChildAnswers(), childUnsupportedError(), countOpenChildApplications(), supportsChildApplication(), ensureClubFormDefaults() (+54 more)

### Community 27 - "lib/media.ts"
Cohesion: 0.05
Nodes (56): ARCHIVE_OWNER, MediaFileRow, MediaKind, MediaVisibility, UNATTACHED_OWNER, documentResponse(), applyMediaHeaders(), assertQuota() (+48 more)

### Community 28 - "club-deletion-registration.test.ts"
Cohesion: 0.05
Nodes (47): clubRegistrations, NewNotificationRow, NewNotificationStateRow, NewNotificationTemplateRow, notification, NotificationRow, notificationState, NotificationStateRow (+39 more)

### Community 29 - "club-permissions.ts"
Cohesion: 0.06
Nodes (47): CalendarFeedTokenRow, CalendarDefaultSource, DEFAULT_CALENDAR_NAME, ensureClubHasCalendar(), ensureDefaultCalendar(), founderUserId(), lockClubCalendars(), callerDepartmentIds() (+39 more)

### Community 30 - "club-exit-requests.test.ts"
Cohesion: 0.05
Nodes (44): club(), setRules(), setRules(), setRules(), Actor, app, call(), childMember() (+36 more)

### Community 32 - "member-invites.ts"
Cohesion: 0.07
Nodes (43): ClubExternalInviteRow, clubExternalInvites, ExternalAccessAssignmentRow, externalAccessAssignments, assertClubNotDeleting(), assertClubNotPendingDeletion(), ClubDeletionPendingError, accountLinkLockKey() (+35 more)

### Community 33 - "writeAudit"
Cohesion: 0.08
Nodes (51): ElectionCandidateRow, ElectionRow, MAJORITY_KINDS, whitelistPayload(), writeAudit(), insertBallot(), addMonths(), answerElection() (+43 more)

### Community 34 - "notification-preferences.ts"
Cohesion: 0.05
Nodes (45): addressOf(), AudienceCandidate, AudienceRecipient, AudienceSummary, DbExecutor, defaultAudienceLimit(), EXCLUDED_RECIPIENT_STATUSES, EXTERNAL (+37 more)

### Community 35 - "package.json"
Cohesion: 0.05
Nodes (49): author, dependencies, @better-auth/expo@^1.6.25, dotenv@^17.4.2, drizzle-orm@^0.45.2, fflate@^0.8.3, hono@^4.13.18, @hono/zod-validator@^0.8.0 (+41 more)

### Community 36 - "logger.ts"
Cohesion: 0.07
Nodes (43): locationKeyHolders, AGE_TRANSITION_REASON, roleTypesWithPermission(), DocumentRetentionResult, groupBy(), runDocumentRetention(), defaultMaxAttempts(), deleteFinishedJobs() (+35 more)

### Community 37 - "minutes.ts"
Cohesion: 0.09
Nodes (47): MINUTES_CONFIRM_ROLES, deliverySummary(), addMinutesAmendment(), approveMinutes(), archiveMinutes(), assertMayConfirm(), attachMinutes(), attendanceSnapshot() (+39 more)

### Community 38 - "pdf/registry.ts"
Cohesion: 0.06
Nodes (38): CARD_SIZE, DEFAULT_PDF_LIMITS, Doc, engine, PDF_ENGINE_ID, PDF_ENGINE_VERSION, PdfBlock, PdfBranding (+30 more)

### Community 39 - "lib/beta-requests.ts"
Cohesion: 0.08
Nodes (39): BETA_REQUEST_STATUSES, BetaRequestRow, betaRequests, BetaRequestStatus, BetaMail, buildCredentialsMail(), buildDeclineMail(), CREDENTIALS_SUBJECT (+31 more)

### Community 40 - "public-clubs.ts"
Cohesion: 0.07
Nodes (44): ClubAnnouncementRow, AnnouncementLimits, announcementLimits(), assertWithinSendLimits(), LimitContext, LimitMode, sentSince(), violation() (+36 more)

### Community 41 - "event-guests.ts"
Cohesion: 0.11
Nodes (46): EventAttendeeRow, EventRegistrationSettingsRow, cancelGuest(), clubName(), confirmGuest(), confirmUrl(), currentAnswers(), deleteAfterFor() (+38 more)

### Community 42 - "schema/meetings.ts"
Cohesion: 0.05
Nodes (38): meetingAgendaItems, meetingMinutes, meetingMinutesAmendments, MEETING_TYPES, meetingAttendance, meetingAttendanceRelations, MeetingAttendanceRow, MeetingInviteeRow (+30 more)

### Community 43 - "lib/club-archive.ts"
Cohesion: 0.11
Nodes (40): ClubArchiveExportRow, addAnnouncements(), addBallotResults(), addConsents(), addDocuments(), pathOf(), addEvents(), addForms() (+32 more)

### Community 44 - "schema/documents.ts"
Cohesion: 0.06
Nodes (39): ClubInfoPageRow, clubInfoPages, clubInfoPagesRelations, clubInfoPageVersions, NewClubInfoPageRow, ACK_GIVEN_BY, ACK_STATUSES, AckStatus (+31 more)

### Community 45 - "public-profile.ts"
Cohesion: 0.09
Nodes (40): ClubPublicProfileRow, clubPublicProfiles, PublicProfileContent, openDeletionOf(), eventByPublicToken(), publicMediaUrls(), syncPublicOptIn(), latestPublishedNotice() (+32 more)

### Community 46 - "seed-demo.ts"
Cohesion: 0.09
Nodes (36): ensureConsentPurposes(), ACCOUNT_SPECS, createUsers(), CLUB_ADDRESS, createClub(), demoAssemblyRules(), DEPARTMENTS, PAGES (+28 more)

### Community 47 - "lib/metrics.ts"
Cohesion: 0.08
Nodes (30): better-auth@^1.7.14, better-auth, countFailedLogin(), assertAllowedLabels(), BETA_DECISIONS, BETA_REQUEST_RESULTS, BusinessCounterName, businessCounters (+22 more)

### Community 48 - "pg"
Cohesion: 0.10
Nodes (20): pg, q(), scratch, seed(), scratch, scratch, count(), q() (+12 more)

### Community 49 - "routes/club-exit-requests.ts"
Cohesion: 0.07
Nodes (39): ClubExitRequestRow, clubExitRequests, EXIT_KINDS, EXIT_STATUSES, proposeDeletion(), isUniqueViolation(), closeExitSubmission(), insertExitSubmission() (+31 more)

### Community 50 - "routes/club-registrations.ts"
Cohesion: 0.07
Nodes (38): RFC-5987, CLAIMABLE_ROLES, ClaimableRole, CLUB_LEGAL_FORMS, ClubLegalForm, ClubRegistrationDocumentRow, clubRegistrationDocumentsRelations, ClubRegistrationRow (+30 more)

### Community 51 - "schema/club-members.ts"
Cohesion: 0.09
Nodes (33): ClubMemberDepartmentRow, clubMemberDepartmentsRelations, ClubMemberRow, clubMembersRelations, LEFT_STATUSES, memberCategoriesRelations, MemberCategoryRow, MemberStatus (+25 more)

### Community 52 - "assembly-rules.ts"
Cohesion: 0.07
Nodes (32): QuorumResult, ABSTAIN_RULES, AbstainRule, AssemblyRulesPatch, assemblyRulesPatchSchema, assemblyRulesSchema, emptyAssemblyRules(), INVITATION_FORMS (+24 more)

### Community 53 - "lib/member-cards.ts"
Cohesion: 0.10
Nodes (38): PHOTO_PURPOSE_KEY, MAX_PHOTO_BYTES, signedMediaUrl(), assertCardSecret(), b64ToUuid(), CARD_TOKEN_PREFIX, CARD_TOKEN_TTL_DAYS, cardState() (+30 more)

### Community 54 - "public-events.ts"
Cohesion: 0.08
Nodes (33): RateLimitEventRow, rateLimitEvents, guestByManageToken(), MAX_PARTY_SIZE, auditViolation(), clientIp(), dbRateLimit(), enforceLimit() (+25 more)

### Community 55 - "lib/club-setup.ts"
Cohesion: 0.08
Nodes (29): ClubPrivacyNoticeRow, clubPrivacyNotices, keep(), registrationDefaults(), seedClubDefaults(), ensureDefaultCategories(), ACKABLE_SETUP_KEYS, buildSetupView() (+21 more)

### Community 56 - "routes/sponsors.ts"
Cohesion: 0.08
Nodes (35): SPONSOR_VISIBILITIES, SponsorContactRow, sponsorContacts, SponsorRow, IMAGE_TYPES, signedMediaUrls(), boardPhotoUrls(), publicSponsorRows() (+27 more)

### Community 57 - "club-members-lifecycle.test.ts"
Cohesion: 0.07
Nodes (27): app, Applicant, apply(), applyOk(), json, newApplicant(), signUpAndVerify(), suffix (+19 more)

### Community 58 - "backend"
Cohesion: 0.06
Nodes (35): build, depends_on, env_file, environment, healthcheck, ports, restart, volumes (+27 more)

### Community 59 - "routes/locations.ts"
Cohesion: 0.07
Nodes (31): LocationWifiNetworkRow, locationWifiNetworks, locationWifiNetworksRelations, NewLocationWifiNetworkRow, WIFI_SECURITY_TYPES, WifiSecurity, attachUploadedImage(), escapeWifiField() (+23 more)

### Community 60 - "club-announcements.ts"
Cohesion: 0.07
Nodes (29): ANNOUNCEMENT_STATUSES, COMMUNICATION_CHANNELS, assertPublishAt(), audienceSchema, AuthorScope, authorScopeOf(), bodySchema, canAuthor() (+21 more)

### Community 61 - "demo/assembly.ts"
Cohesion: 0.15
Nodes (29): freezeVotingRoll(), hashContent(), ballotReminderKey(), runBallotSweep(), castVote(), closeBallot(), countBallot(), finalizeBallot() (+21 more)

### Community 62 - "association-report.ts"
Cohesion: 0.08
Nodes (28): AGE_MODES, ageFor(), ageGroupIndex(), ageGroupLabels(), AgeMode, AssociationReport, collator, computeAssociationReport() (+20 more)

### Community 63 - "lib/documents.ts"
Cohesion: 0.12
Nodes (29): addDoc(), addUploadedVersion(), assertMemberLimits(), createUploadedDocument(), listVersions(), MAX_DOCUMENTS_PER_MEMBER, MAX_VERSIONS_PER_DOCUMENT, maxBytesPerMember() (+21 more)

### Community 64 - "lib/club-leads.ts"
Cohesion: 0.08
Nodes (29): ClubLeadRow, LeadStatus, ClubTextBlock, AccountChange, changesAfterUserUpdate(), HookContext, langOfHook(), rememberBeforeUserUpdate() (+21 more)

### Community 65 - "assembly-invitation.ts"
Cohesion: 0.11
Nodes (28): MeetingAgendaItemRow, meetingInvitationDeliveries, MeetingInvitationRow, meetingInvitations, meetings, audienceOf(), canonicalJson(), composeInvitationMessage() (+20 more)

### Community 66 - "Better Auth Instance (auth.ts)"
Cohesion: 0.11
Nodes (27): Add Notification Translations JSONB (0003), Backfill Notification Translations (0004), Drop Notification Legacy DE/EN Columns (0005), Mobile expoClient() Plugin, NEW-ARCHITECTURE-README §7, Better Auth Backend README, auth-schema.ts (Better Auth tables), Better Auth Instance (auth.ts) (+19 more)

### Community 67 - "assembly-attendance.ts"
Cohesion: 0.11
Nodes (26): meetingProxies, MeetingRow, computeQuorum(), deriveAll(), Eligibility, evaluateQuorum(), grantProxy(), GrantProxyArgs (+18 more)

### Community 68 - "meeting-assembly.ts"
Cohesion: 0.08
Nodes (27): VOTE_KINDS, AgendaItem, canManage(), createItemSchema, InvitationRow, itemFields, listQuerySchema, loadInvitation() (+19 more)

### Community 69 - "render.ts"
Cohesion: 0.13
Nodes (29): loadBranding(), schedule(), scheduleCancellationConfirmation(), scheduleInvitationPdf(), scheduleMinutesPdf(), getPdfEngine(), looksLikePdf(), getTemplate() (+21 more)

### Community 70 - "member-import.ts"
Cohesion: 0.10
Nodes (30): CsvDelimiter, detectDelimiter(), envInt(), importMaxBytes(), importMaxRows(), normalizeHeader(), unescapeFormula(), analyzeImport() (+22 more)

### Community 71 - "retention.test.ts"
Cohesion: 0.08
Nodes (18): clubRegistrationDocuments, consentRecords, consentTexts, MAJORITY_NOTIFY_JOB_TYPE, ids, NOW, suffix, userIds (+10 more)

### Community 72 - "privacy-notice.ts"
Cohesion: 0.12
Nodes (24): sha256Hex(), dpaChecksum(), days(), generateNoticeDraft(), NOTICE_MAX, NOTICE_MIN, publishNotice(), CategoryContext (+16 more)

### Community 73 - "lib/event-series.ts"
Cohesion: 0.14
Nodes (29): assertValidRule(), createSeries(), CreateSeriesInput, editAll(), editedSeries(), editThisAndFollowing(), emptyRuleDefaults, exceptionDates() (+21 more)

### Community 74 - "recurrence.ts"
Cohesion: 0.11
Nodes (28): SeriesEdit, daysBetweenDates(), ms(), daysInMonth(), ExpandOptions, ExpandResult, expandSeries(), isoDate() (+20 more)

### Community 75 - "routes/meetings.ts"
Cohesion: 0.11
Nodes (27): canReadAllMeetings(), denyGuests(), loadClubMeeting(), callerClubMemberId(), clubMembersByIds(), allowedParticipationModes(), assertParticipation(), CHECK_IN_LEAD_MS (+19 more)

### Community 76 - "lib/event-attendance.ts"
Cohesion: 0.13
Nodes (20): ATTENDANCE_SOURCES, ATTENDANCE_STATUSES, AttendanceSource, AttendanceStatus, eventAttendance, eventAttendanceCorrections, EventAttendanceRow, EventAttendanceSheetRow (+12 more)

### Community 77 - "accountOf"
Cohesion: 0.16
Nodes (25): endOfLocalDay(), answer(), ask(), idOf(), seedAcknowledgements(), proxyVotes(), seedAbsences(), row() (+17 more)

### Community 78 - "backend-reviewer agent"
Cohesion: 0.40
Nodes (4): api-dev agent, backend-reviewer agent, CI backend job, Better Auth

### Community 79 - "routes/member-documents.ts"
Cohesion: 0.08
Nodes (25): mediaOfVersion(), PersonalRelation, cleanText(), FORBIDDEN_RANGES, MULTILINE_ALLOWED, assertDepartment(), clubLeadRoutes, createSchema (+17 more)

### Community 80 - "migration-counts.test.ts"
Cohesion: 0.11
Nodes (20): FINGERPRINT, PreMember, PRESERVED, q(), scratch, seed(), count(), q() (+12 more)

### Community 81 - "ics.ts"
Cohesion: 0.17
Nodes (22): buildIcs(), compactDate(), dateTimeProp(), escapeIcsText(), foldLine(), followsRule(), IcsOptions, local() (+14 more)

### Community 82 - "contributors.ts"
Cohesion: 0.09
Nodes (20): memberCategories, ClubMembershipRow, clubMemberships, clubMembershipsRelations, NewClubMembershipRow, ADR-0003, DbExecutor, absences (+12 more)

### Community 83 - "shiftDays"
Cohesion: 0.11
Nodes (22): giveRole(), eventSpecs(), sat(), seedAvailability(), DemoCtx, isoWeekday(), nextWeekday(), shiftDays() (+14 more)

### Community 84 - "backend"
Cohesion: 0.08
Nodes (23): env, runs-on, services, steps, BETTER_AUTH_SECRET, DATABASE_URL, POSTGRES_DB, POSTGRES_PASSWORD (+15 more)

### Community 85 - "event-test-support.ts"
Cohesion: 0.21
Nodes (9): eventAttendees, eventAttendeesRelations, NewEventAttendeeRow, Today, EventFixture, HOUR, TestUser, locationRoutes (+1 more)

### Community 86 - "routes/event-series.ts"
Cohesion: 0.09
Nodes (20): EventSeriesRow, editOccurrence(), OccurrenceEdit, SeriesEditResult, assertClubLocation(), CONTROL_FIELDS, createSchema, dateStr (+12 more)

### Community 87 - "availability-hints.ts"
Cohesion: 0.17
Nodes (20): AvailabilityHints, availabilityHints(), calendarPool(), departmentMembers(), HintPool, MAX_POOL, MAX_WINDOW_DAYS, poolColumns (+12 more)

### Community 88 - "effectiveStatus"
Cohesion: 0.17
Nodes (19): MEMBER_STATUSES, loadInvitationRecipients(), computeClubStats(), clubRoleTypesOf(), suggestHelpers(), CardState, notifyInviter(), ageOn() (+11 more)

### Community 89 - "members.ts"
Cohesion: 0.12
Nodes (18): memberFieldVisibility, yearsAgo(), cred(), DEFINITIONS, DefSpec, seedCustomFields(), SIZES, DeptStep (+10 more)

### Community 90 - "club-branding.ts"
Cohesion: 0.12
Nodes (18): DEFAULT_ACCENT_COLOR, DEFAULT_PRIMARY_COLOR, contrastAgainstWhite(), imageDimensions(), luminance(), DOCUMENT_OWNER_TYPES, MAX_LOGO_BYTES, assertContrast() (+10 more)

### Community 91 - "elections.test.ts"
Cohesion: 0.15
Nodes (18): clubRoleTerms, electionCandidates, elections, app, ballot(), call(), election(), Json (+10 more)

### Community 92 - "admin-club-registrations.ts"
Cohesion: 0.15
Nodes (18): inBackground(), transitionOf(), registerKey(), registerKeyMatches(), assertValidClubSlug(), isReservedSlug(), SLUG_MAX_LENGTH, slugifyClubName() (+10 more)

### Community 93 - "ballots.test.ts"
Cohesion: 0.14
Nodes (17): ballotVoters, ballotVotesOpen, ballotVotesSecret, app, call(), checkIn(), cm, create() (+9 more)

### Community 94 - "schema/privacy.ts"
Cohesion: 0.12
Nodes (18): CONSENT_ACTIONS, CONSENT_GIVEN_BY, ConsentPurposeRow, consentPurposes, ConsentRecordRow, ConsentTextRow, DataSubjectRequestRow, dataSubjectRequests (+10 more)

### Community 95 - "member-csv.ts"
Cohesion: 0.18
Nodes (16): RFC-4180, CSV_BOM, csvCell(), CsvLimitError, CsvLimits, CsvParseError, escapeFormula(), isRealIsoDate() (+8 more)

### Community 96 - "schema/event-series.ts"
Cohesion: 0.13
Nodes (16): eventSeries, EventSeriesExceptionRow, eventSeriesExceptions, SERIES_EXCEPTION_KINDS, SeriesExceptionKind, NewEventSeriesRow, SERIES_FREQUENCIES, SeriesFrequency (+8 more)

### Community 97 - "categories.ts"
Cohesion: 0.21
Nodes (18): absenceReportsOld(), applicationsRejected(), auditRows(), BATCH, betaRequestsOld(), clubDeletionLogOld(), clubLeadsOld(), consentProofs() (+10 more)

### Community 98 - "routes/audit-log.ts"
Cohesion: 0.17
Nodes (17): auditKindOf(), READ_EVENT_PATTERN, buildCsv(), auditLogRoutes, baseSelect(), conditionsOf(), dateTime, exportCsv() (+9 more)

### Community 99 - "scripts"
Cohesion: 0.12
Nodes (17): scripts, auth:generate, build, db:generate, db:migrate, db:migrate:runtime, db:verify-counts, dev (+9 more)

### Community 100 - "places.ts"
Cohesion: 0.12
Nodes (15): CLUB_LINK_CATEGORIES, CLUB_LINK_VISIBILITIES, ClubLinkCategory, ClubLinkRow, clubLinks, clubLinksRelations, ClubLinkVisibility, NewClubLinkRow (+7 more)

### Community 101 - "schema/locations.ts"
Cohesion: 0.12
Nodes (15): LocationLinkRow, locationLinks, locationLinksRelations, NewLocationLinkRow, KEY_HISTORY_ACTIONS, KeyHistoryAction, LOCATION_VISIBILITIES, LocationKeyHistoryRow (+7 more)

### Community 102 - "email.ts"
Cohesion: 0.14
Nodes (13): nodemailer@^10.0.9, resend@^6.18.1, nodemailer, resend, EmailAttachment, formatFrom(), sendEmail(), createTransportMock (+5 more)

### Community 103 - "assembly-voting-roll.test.ts"
Cohesion: 0.16
Nodes (13): ballots, meetingVotingRoll, app, call(), checkIn(), cm, Json, json() (+5 more)

### Community 104 - "image-sanitize.ts"
Cohesion: 0.29
Nodes (12): assertPlausibleSize(), COPIED_JPEG_MARKERS, isSof(), KEPT_PNG_CHUNKS, KEPT_WEBP_CHUNKS, MalformedImageError, MAX_SEGMENTS, PNG_SIGNATURE (+4 more)

### Community 105 - "createEventFixture"
Cohesion: 0.16
Nodes (5): Hit, Search, createEventFixture(), joined(), signUp()

### Community 106 - "src/worker.ts"
Cohesion: 0.19
Nodes (9): @hono/node-server@^2.1.6, @hono/node-server, metricsApp, parseMetricsPort(), startMetricsServer(), metricsPort, metricsServer, shutdown() (+1 more)

### Community 107 - "admin-stats.ts"
Cohesion: 0.31
Nodes (10): ActivityBucketResult, computeActivityBuckets(), dayKey(), DayRow, generateDayKeys(), generateWeekKeys(), periodKeyFn(), weekKey() (+2 more)

### Community 108 - "lib/club-platform.ts"
Cohesion: 0.20
Nodes (11): ClubSuspendedError, DEFAULT_REGISTER_PORTAL_URL, registerCheckOf(), registerPortalUrl(), Suspension, suspensionOf(), suspensionsOf(), DELETION_GATE_EXEMPT (+3 more)

### Community 109 - "assembly-invitations.test.ts"
Cohesion: 0.19
Nodes (11): addItem(), app, call(), cm, Json, json(), newMeeting(), RULES (+3 more)

### Community 110 - "club-members-b5.test.ts"
Cohesion: 0.21
Nodes (12): Actor, app, call(), data(), daysFromNow(), iso(), Json, json() (+4 more)

### Community 111 - "compilerOptions"
Cohesion: 0.14
Nodes (13): compilerOptions, jsx, jsxImportSource, module, outDir, rootDir, skipLibCheck, strict (+5 more)

### Community 112 - "holidays-de.ts"
Cohesion: 0.31
Nodes (10): bussUndBettag(), easterSunday(), GERMAN_STATES, GermanState, holidayOn(), holidaysOf(), isGermanState(), iso() (+2 more)

### Community 113 - "lib/attendance-report.ts"
Cohesion: 0.33
Nodes (11): counted(), Counts, entriesOfMember(), eventFilter(), EventReportRow, MemberEntry, MemberRow, reportByEvent() (+3 more)

### Community 114 - "event-series-refill.ts"
Cohesion: 0.24
Nodes (11): addMonthsUtc(), HORIZON_MONTHS, lockSeries(), handleSeriesRefill(), REFILL_BATCH, refillForRead(), RefillResult, refillSeries() (+3 more)

### Community 115 - "inventory-status.ts"
Cohesion: 0.30
Nodes (10): addDaysUTC(), effectiveLoanStatus(), isLoanOverdue(), isMaintenanceDue(), LoanOverdueInput, maintenanceDueDate(), MaintenanceDueInput, now (+2 more)

### Community 116 - "jobs-metrics.ts"
Cohesion: 0.17
Nodes (7): createJobsReader(), JOBS_CACHE_TTL_MS, JOBS_MAX_AGE_MS, JOBS_QUERY_TIMEOUT_MS, JobsBacklog, jobsPending, readJobsBacklog

### Community 117 - "schema/availability.ts"
Cohesion: 0.22
Nodes (8): AvailabilityExceptionRow, availabilityExceptions, availabilityExceptionsRelations, AvailabilitySlotRow, availabilitySlots, availabilitySlotsRelations, NewAvailabilityExceptionRow, NewAvailabilitySlotRow

### Community 118 - "exit-notice.ts"
Cohesion: 0.33
Nodes (8): NOTICE_MODES, NoticeMode, addDays(), earliestExitDate(), lastDayOfMonth(), pad(), parts(), shapeRequest()

### Community 119 - "time.ts"
Cohesion: 0.24
Nodes (9): EntrySpec, firstOfNextMonth(), FIXED_ENTRIES, PUTZTAG, seedTimeTracking(), Source, startOfLastYear(), Status (+1 more)

### Community 120 - "xlsx.ts"
Cohesion: 0.44
Nodes (6): fflate, buildXlsx(), cellXml(), columnLetter(), XlsxCell, xmlEscape()

### Community 121 - "document-retention-sync.ts"
Cohesion: 0.36
Nodes (7): syncExitRetention(), addYears(), classOfDocType(), DOCUMENT_RETENTION_CLASSES, DocumentRetentionClass, RetentionStart, retentionUntilFor()

### Community 122 - "media-url.ts"
Cohesion: 0.47
Nodes (7): backendBase(), buildMediaUrl(), buildPublicMediaUrl(), mediaUrlTtlMs(), secret(), signMediaKey(), verifyMediaSignature()

### Community 123 - "safe-external-url.ts"
Cohesion: 0.42
Nodes (7): capLength(), externalUrlSchema, isIpLiteral(), MAX_EXTERNAL_URL_LENGTH, normalizeExternalUrl(), normalizeMailto(), normalizeTel()

### Community 124 - "lib/media-gate.test.ts"
Cohesion: 0.32
Nodes (5): code(), files, rel(), sourceFiles(), SRC

### Community 125 - "public-beta-requests.metrics.test.ts"
Cohesion: 0.29
Nodes (5): app, count(), expectCounted(), state, valid

### Community 126 - "accounts Resource (App-Owned)"
Cohesion: 0.25
Nodes (5): account Table (Better Auth Credential Storage), accounts Resource (App-Owned), audit_log Table, Previous Keycloak-Based Stack, sessionGuard Middleware

### Community 127 - "clubGuard middleware"
Cohesion: 0.25
Nodes (4): audit_log table, clubGuard middleware, club-members.ts (reference route), sessionGuard middleware

### Community 128 - "demo/communication.ts"
Cohesion: 0.32
Nodes (7): assertMayAddress(), schedulePublish(), sendAnnouncement(), ANNOUNCEMENTS, seedAnnouncements(), seedNotificationPreferences(), user()

### Community 129 - "Getting started"
Cohesion: 0.29
Nodes (7): code:block1 (cp .env.example .env   # set BETTER_AUTH_SECRET and POSTGRES), code:block2 (npm install), code:block3 (curl http://localhost:3000/health), Docker (recommended), Getting started, Host mode, Scripts

### Community 130 - "emailTemplate.ts"
Cohesion: 0.07
Nodes (52): Better Auth (single identity provider), ADR-010 (branding config convention), primaryColor constant, Backend README, Rebranding This Template Section, auth.ts (Better Auth instance), AccountNoticeKind, AccountNoticeTarget (+44 more)

### Community 131 - "recordConsent"
Cohesion: 0.52
Nodes (6): recordConsent(), seedConsents(), at(), grant(), revoke(), userFor()

### Community 132 - "Repo Lead Orchestration Workflow"
Cohesion: 0.33
Nodes (4): api-dev Subagent, backend-reviewer Subagent, Adding a New API Route Checklist, AppError / toAppError Error Handling

### Community 133 - "deploy.sh"
Cohesion: 0.60
Nodes (5): check_env_file(), deploy(), restart(), seed_admin(), deploy.sh script

### Community 134 - "build"
Cohesion: 0.40
Nodes (4): build, network, services, backend

### Community 135 - "Adding a new API route"
Cohesion: 0.40
Nodes (5): Adding a new API route, code:ts (app.route("/widgets", widgetRoutes);), code:ts (export const widgetRoutes = new Hono<ClubEnv>();), code:ts (const createWidgetSchema = z.object({ name: z.string().max(1), code:block9 (npm run db:generate   # writes a migration from the schema d)

### Community 136 - "/admin/activity-stats Route"
Cohesion: 0.40
Nodes (4): /admin/activity-stats Route, adminGuard Middleware, _template_better-auth-admin, Notification system (lazy-state model)

### Community 157 - "club_roles table"
Cohesion: 0.25
Nodes (6): club_memberships table, club-permissions.ts / hasClubPermission, club_roles table, guardian_links table, member.role (coarse Better Auth role), Organization (Club)

### Community 167 - "MyVerein Backend"
Cohesion: 0.08
Nodes (23): MyVerein Logo, API reference, Architecture, code:groovy (pipeline {), code:bash (curl -si -X POST https://api.example.com/api/auth/sign-in/em), code:mermaid (flowchart LR), code:mermaid (flowchart TD), code:block5 (src/) (+15 more)

### Community 332 - "Better Auth Backend Template"
Cohesion: 0.28
Nodes (7): Better Auth Backend Template, Better Auth Library, _template_better-auth-mobile, _template_better-auth-website, Drizzle ORM, Hono, Postgres Database

### Community 344 - "auth.ts welcome-notification hook (databaseHooks.user.create)"
Cohesion: 0.50
Nodes (4): notification_template table, appName constant, auth.ts welcome-notification hook (databaseHooks.user.create), APP_NAME export

### Community 347 - "drizzle-orm"
Cohesion: 0.02
Nodes (196): RFC-6265, dotenv, drizzle-orm, vitest, account(), mails, sfx, userIds (+188 more)

### Community 353 - "beta-requests.test.ts"
Cohesion: 0.15
Nodes (7): account table (OAuth/credential), addr(), app, call, insertRequest(), mail, suffix

### Community 473 - "Orchestration"
Cohesion: 0.50
Nodes (3): Available subagents in this repo, Graphify, Orchestration

## Ambiguous Edges - Review These
- `adminGuard middleware` → `/internal/stats endpoint`  [AMBIGUOUS]
  README.md · relation: conceptually_related_to

## Knowledge Gaps
- **106 isolated node(s):** `RFC-6265`, `ADR-0003`, `ADR-0006`, `ADR-0009`, `ADR-0003` (+101 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 2261 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **22 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `drizzle-orm` connect `drizzle-orm` to `hono`, `rights-matrix.test.ts`, `club-deletion-job.ts`, `errors.ts`, `reminders.ts`, `dispatcher.ts`, `club-member-custom-fields.ts`, `event-notify.ts`, `routes/club-members.ts`, `handlers.ts`, `schema/forms.ts`, `guardian.ts`, `form-schema.ts`, `routes/acknowledgements.ts`, `routes/time-tracking.ts`, `ref_node_crypto`, `.constructor`, `hasClubPermission`, `.constructor`, `schema/communication.ts`, `lib/ballots.ts`, `erasure.ts`, `.constructor`, `form-submissions.ts`, `lib/media.ts`, `club-deletion-registration.test.ts`, `club-permissions.ts`, `club-exit-requests.test.ts`, `member-invites.ts`, `writeAudit`, `notification-preferences.ts`, `package.json`, `logger.ts`, `minutes.ts`, `lib/beta-requests.ts`, `public-clubs.ts`, `event-guests.ts`, `schema/meetings.ts`, `lib/club-archive.ts`, `schema/documents.ts`, `public-profile.ts`, `seed-demo.ts`, `pg`, `routes/club-exit-requests.ts`, `routes/club-registrations.ts`, `schema/club-members.ts`, `assembly-rules.ts`, `lib/member-cards.ts`, `public-events.ts`, `lib/club-setup.ts`, `routes/sponsors.ts`, `club-members-lifecycle.test.ts`, `routes/locations.ts`, `club-announcements.ts`, `demo/assembly.ts`, `lib/documents.ts`, `lib/club-leads.ts`, `assembly-invitation.ts`, `assembly-attendance.ts`, `meeting-assembly.ts`, `render.ts`, `member-import.ts`, `retention.test.ts`, `privacy-notice.ts`, `lib/event-series.ts`, `routes/meetings.ts`, `lib/event-attendance.ts`, `accountOf`, `routes/member-documents.ts`, `migration-counts.test.ts`, `contributors.ts`, `event-test-support.ts`, `routes/event-series.ts`, `availability-hints.ts`, `members.ts`, `club-branding.ts`, `elections.test.ts`, `admin-club-registrations.ts`, `ballots.test.ts`, `schema/privacy.ts`, `schema/event-series.ts`, `categories.ts`, `routes/audit-log.ts`, `places.ts`, `schema/locations.ts`, `assembly-voting-roll.test.ts`, `admin-stats.ts`, `lib/club-platform.ts`, `assembly-invitations.test.ts`, `club-members-b5.test.ts`, `lib/attendance-report.ts`, `event-series-refill.ts`, `jobs-metrics.ts`, `schema/availability.ts`, `time.ts`, `document-retention-sync.ts`, `demo/communication.ts`, `emailTemplate.ts`, `beta-requests.test.ts`?**
  _High betweenness centrality (0.127) - this node is a cross-community bridge._
- **What connects `RFC-6265`, `ADR-0003`, `ADR-0006` to the rest of the system?**
  _106 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `hono` be split into smaller, more focused modules?**
  _Cohesion score 0.021331609566903685 - nodes in this community are weakly interconnected._
- **Why does `db` connect `drizzle-orm` to `hono`, `rights-matrix.test.ts`, `club-deletion-job.ts`, `errors.ts`, `reminders.ts`, `dispatcher.ts`, `club-member-custom-fields.ts`, `event-notify.ts`, `routes/club-members.ts`, `handlers.ts`, `schema/forms.ts`, `guardian.ts`, `form-schema.ts`, `routes/acknowledgements.ts`, `routes/time-tracking.ts`, `ref_node_crypto`, `.constructor`, `hasClubPermission`, `.constructor`, `schema/communication.ts`, `lib/ballots.ts`, `erasure.ts`, `.constructor`, `form-submissions.ts`, `lib/media.ts`, `club-deletion-registration.test.ts`, `club-permissions.ts`, `club-exit-requests.test.ts`, `member-invites.ts`, `writeAudit`, `notification-preferences.ts`, `logger.ts`, `minutes.ts`, `lib/beta-requests.ts`, `public-clubs.ts`, `event-guests.ts`, `schema/meetings.ts`, `lib/club-archive.ts`, `schema/documents.ts`, `public-profile.ts`, `seed-demo.ts`, `routes/club-exit-requests.ts`, `routes/club-registrations.ts`, `schema/club-members.ts`, `lib/member-cards.ts`, `public-events.ts`, `lib/club-setup.ts`, `routes/sponsors.ts`, `club-members-lifecycle.test.ts`, `routes/locations.ts`, `club-announcements.ts`, `demo/assembly.ts`, `lib/documents.ts`, `lib/club-leads.ts`, `assembly-invitation.ts`, `assembly-attendance.ts`, `meeting-assembly.ts`, `render.ts`, `retention.test.ts`, `privacy-notice.ts`, `routes/meetings.ts`, `lib/event-attendance.ts`, `accountOf`, `routes/member-documents.ts`, `shiftDays`, `event-test-support.ts`, `routes/event-series.ts`, `availability-hints.ts`, `members.ts`, `club-branding.ts`, `elections.test.ts`, `admin-club-registrations.ts`, `ballots.test.ts`, `schema/privacy.ts`, `schema/event-series.ts`, `categories.ts`, `routes/audit-log.ts`, `places.ts`, `assembly-voting-roll.test.ts`, `createEventFixture`, `admin-stats.ts`, `lib/club-platform.ts`, `assembly-invitations.test.ts`, `club-members-b5.test.ts`, `lib/attendance-report.ts`, `event-series-refill.ts`, `jobs-metrics.ts`, `schema/availability.ts`, `time.ts`, `demo/communication.ts`, `emailTemplate.ts`, `beta-requests.test.ts`?**
  _High betweenness centrality (0.072) - this node is a cross-community bridge._
- **Should `rights-matrix.test.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.026390644753476612 - nodes in this community are weakly interconnected._
- **Why does `vitest` connect `drizzle-orm` to `hono`, `rights-matrix.test.ts`, `club-deletion-job.ts`, `errors.ts`, `reminders.ts`, `dispatcher.ts`, `club-member-custom-fields.ts`, `handlers.ts`, `guardian.ts`, `form-schema.ts`, `routes/time-tracking.ts`, `ref_node_crypto`, `schema/communication.ts`, `erasure.ts`, `.constructor`, `lib/media.ts`, `club-deletion-registration.test.ts`, `club-permissions.ts`, `club-exit-requests.test.ts`, `member-invites.ts`, `package.json`, `logger.ts`, `pdf/registry.ts`, `lib/beta-requests.ts`, `schema/meetings.ts`, `schema/documents.ts`, `seed-demo.ts`, `lib/metrics.ts`, `pg`, `routes/club-exit-requests.ts`, `assembly-rules.ts`, `public-events.ts`, `lib/club-setup.ts`, `club-members-lifecycle.test.ts`, `association-report.ts`, `Better Auth Instance (auth.ts)`, `assembly-attendance.ts`, `retention.test.ts`, `recurrence.ts`, `lib/event-attendance.ts`, `migration-counts.test.ts`, `ics.ts`, `event-test-support.ts`, `availability-hints.ts`, `effectiveStatus`, `elections.test.ts`, `admin-club-registrations.ts`, `ballots.test.ts`, `member-csv.ts`, `email.ts`, `assembly-voting-roll.test.ts`, `image-sanitize.ts`, `createEventFixture`, `src/worker.ts`, `admin-stats.ts`, `assembly-invitations.test.ts`, `club-members-b5.test.ts`, `holidays-de.ts`, `inventory-status.ts`, `jobs-metrics.ts`, `schema/availability.ts`, `exit-notice.ts`, `xlsx.ts`, `media-url.ts`, `safe-external-url.ts`, `lib/media-gate.test.ts`, `public-beta-requests.metrics.test.ts`, `beta-requests.test.ts`?**
  _High betweenness centrality (0.049) - this node is a cross-community bridge._

### Low-confidence Hints
_AMBIGUOUS edges — the extractor was unsure. Verify before acting on these._

- **What is the exact relationship between `adminGuard middleware` and `/internal/stats endpoint`?**
  _Edge tagged AMBIGUOUS (relation: conceptually_related_to) - confidence is low._