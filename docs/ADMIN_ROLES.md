# Admin roles and organization scope

Membership in the Cognito `superadmin` group grants admin API access without a database admin role or an organization. Manage this group manually in the Cognito console. The existing `admin` Cognito group and DB `admin` role still grant admin access, but ordinary admins need `users.organization_id`.

Students have no direct organization membership. Admin queries find them through student enrollments in `simulation_groups`; a student enrolled in two organizations can appear to both sets of admins, but each sees only the groups and activity in its own organization. Instructors have at most one organization. `POST /instructor/create_simulation_group` uses the caller's organization (or `NULL`). `POST /admin/create_simulation_group` uses the organization admin's own organization (a different supplied value is forbidden); super admins must supply `organization_id`.

`PUT /admin/user_organization` takes `{ "user_email": "...", "organization_id": "UUID or null" }` (use JSON `null` to clear it). It is super-admin-only and returns `{ user_email, organization_id, removed_instructor_enrollments }`. In the same transaction it removes instructor enrollments and instructor links in groups assigned to any other organization. Groups without an organization and student enrollments are unaffected. It returns 400 for malformed requests or a user without an instructor/admin role, and 404 for an unknown user or organization.

Organization admins can change roles and individual token limits only for staff in their organization, except that elevation can claim an unassigned user and assign the organization atomically. A non-null foreign organization prevents elevation even for student-only users. Super-admin elevation leaves the organization unchanged. Demotion clears `organization_id` when neither staff role remains. Lowering an instructor as an organization admin removes only instructor enrollments in the caller's organization; the super-admin operation retains global cleanup. Effective student membership remains enrollment-based regardless of any legacy value in the user row.

An organization admin without membership receives `403 {"error":"Forbidden: organization membership required"}` on organization routes and the catalogue. Super-admin-only routes return `403 {"error":"Forbidden: super admin required"}` to non-super admins. Direct resource operations generally return 403 for out-of-scope targets; list queries filter results.

## Route scope

Paths are relative to `/admin/`. Super admins bypass caller organization checks on all routes; paths that inherently require a resource or explicit organization ID still do.

| Scope | Methods and paths |
|---|---|
| Super admin only | `POST create_organization`, `PUT update_organization`, `DELETE delete_organization`, `PUT user_organization`, `GET system_prompts`, `POST update_system_prompt`, `POST restore_system_prompt`, `POST update_all_token_limits` |
| Organization: organizations and thresholds | `GET organizations`, `GET organization`, `GET/PUT organization_thresholds` |
| Organization: groups, access and enrollments | `GET simulation_groups`, `POST create_simulation_group`, `GET groupInstructors`, `GET instructorGroups`, `GET instructorPreviewChats`, `POST enroll_instructor`, `POST updateGroupAccess`, `POST regenerate_access_code`, `POST update_group_message_limit`, `DELETE delete_instructor_enrolments`, `DELETE delete_group_instructor_enrolments`, `DELETE delete_group`, `PUT group_model_settings` |
| Organization: users and roles | `GET users`, `GET instructors`, `POST elevate_instructor`, `POST elevate_admin`, `POST lower_instructor`, `POST lower_admin`, `POST update_user_token_limit` |
| Organization: banks | `GET/POST/PUT/DELETE question_bank`, `GET/POST/PUT/DELETE dtp_bank`, `GET/POST/PUT/DELETE recommendations_bank` |
| Organization: prompts and feedback | `GET empathy_prompts`, `POST update_empathy_prompt`, `POST restore_empathy_prompt`, `GET issue_reports`, `DELETE issue_report`, `GET/DELETE debrief_feedback` |
| Organization: stats and analytics | `GET active_students_count`, `GET completed_exercises_count`, `GET active_students_trend`, `GET completed_exercises_trend`, `POST ai_analytics_query`, `POST backfill_conversation_analytics`, `GET conversation_analytics_backfill_status` |
| Unchanged global reference data | `GET model_catalogue` (static catalogue, not tenant data; organization admins still need membership) |

For empathy prompt list, update, and body-based restore, a super admin can specify `organization_id` to target an organization; omission targets the global prompt. An explicit JSON `null` means global and overrides a query parameter. A super-admin history-ID restore without an explicit target restores within the entry's own scope. Organization admins may copy a global seed into their own organization but cannot write to global history.

All three role pipelines recognize the Cognito `superadmin` claim. No DB staff role or organization is required for super-admin resource access. Super admins still have to supply IDs that belong together.

On instructor routes, the group creator and assigned instructors retain access to groups without an organization, even if they also have the DB admin role. For groups with an organization, creators and assigned instructors must still belong to that organization. DB admins can access groups in their own organization without an assignment. Bank creates require the caller's organization; updates are scoped by the stored item's organization. Super admins are exempt from these organization limits. Persona duplication still requires its source and destination groups to share an organization because their assignments reference organization banks.

On student routes, session ownership and personal group enrollment take precedence over organization checks. An enrolled student can use groups in more than one organization, even if the student also has an admin role. DB admins who are not personally enrolled or do not own the session can use the override only in their own organization. Out-of-scope resources and mismatched related IDs return 403.

The two token-limit routes are Lambda handlers only, as before; they are not exposed in OpenAPI. No existing group or user memberships are backfilled.

## Standalone Python Lambdas and text generation

`get_all_files`, `get_profile_pictures`, `generate_presigned_url`, `delete_file`, `delete_patient` and `delete_last_message` are standalone Python Lambdas. Each ships an identical `authz_policy.py` (`tests/test_lambda_authz_policy.py` asserts the copies are byte-identical) that applies the same rules as the JS pipeline, using only the DB `users.roles` plus the Cognito `superadmin` claim:

- **Staff routes** (`/instructor/...`): the same staff predicate as above, and a supplied persona must belong to the supplied group. A claim-only super admin needs no `users` row.
- **Student routes** (`/student/...`): any enrollment in the group, a same-organization admin for a group with an organization, or a super admin. Answer-key files are returned only on `/instructor/` routes.
- **`delete_last_message`**: the session owner, a same-organization admin of the session's group, or a super admin.
- An unrecognized route, a malformed ID or a database error denies access. Authorization runs before any S3, DynamoDB or pgvector access.

Text generation (`authorize_generation`) uses the same staff predicate and honours the `superadmin` claim, so a moved instructor loses test-mode access to a group in their former organization.

## Other rules

`GET` question, DTP and recommendations banks require only membership in the requested organization (or super admin), matching bank writes; an instructor enrollment is not needed. A super admin may create an instructor-route group in any existing organization by naming it in `organization_id` (404 if it does not exist; a claim-only super admin's group has no `created_by` and no creator enrollment). Other callers may only name their own organization. `POST /student/record_session_activity` is owner-only: it has no admin or super-admin bypass.
