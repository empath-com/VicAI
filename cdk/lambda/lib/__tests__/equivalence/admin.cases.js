const organization_id = "0b4d7b26-a9de-4a76-82b3-e7118144b037";
const { insertNullColumns, groupColumns, organizationColumns } = require("./modelRewrites");
const simulation_group_id = "00000000-0000-4000-8000-000000000101";
const question_id = "00000000-0000-4000-8000-000000000201";
const dtp_id = "00000000-0000-4000-8000-000000000202";
const recommendation_id = "00000000-0000-4000-8000-000000000203";
const report_id = "00000000-0000-4000-8000-000000000204";
const feedback_id = "00000000-0000-4000-8000-000000000205";
const history_id = "00000000-0000-4000-8000-000000000206";
const instructor = {
  user_id: "00000000-0000-4000-8000-000000000301",
  user_email: "instructor@example.test",
  first_name: "Mara",
  last_name: "Patel",
};
const learner = {
  user_id: "00000000-0000-4000-8000-000000000302",
  user_email: "learner@example.test",
  first_name: "Alex",
  last_name: "Rivera",
};
const { user_email: instructor_email } = instructor;
const enrollmentId = "00000000-0000-4000-8000-000000000501";
const enrollmentGroup = ["SELECT organization_id FROM simulation_groups WHERE simulation_group_id = $1 FOR SHARE", [simulation_group_id]];
const enrollmentTarget = ["SELECT user_id, roles, organization_id FROM users WHERE user_email = $1 FOR SHARE", [instructor_email]];
const target = { email: instructor_email };
const created_at = "2026-03-16T15:00:00.000Z";
const previous = "2026-03-09T15:00:00.000Z";
const thresholds = {
  key_question_threshold: "0.7500",
  dtp_threshold: "0.8000",
  recommendation_threshold: null,
};
const organizationFields = {
  name: "Harbor School of Pharmacy",
  description: "Practice simulations for pharmacy students",
  type: "pharmacy",
  ai_persona: "Patient",
  user_role: "Student",
  icon_color: "#03045E",
  system_prompt: "Respond as the patient in the assigned scenario.",
};
const organization = { organization_id, ...organizationFields, ...thresholds, created_at };
const groupFields = {
  group_name: "Medication Review",
  group_description: "Practice taking a medication history",
};
const groupBody = {
  ...groupFields,
  organization_id,
  group_student_access: "true",
  system_prompt: organization.system_prompt,
};
const group = {
  ...groupBody,
  simulation_group_id,
  group_access_code: "RX24-NBG7",
  group_student_access: true,
};
const questionBody = {
  title: "Current medication use",
  question_text: "What medicines do you currently take?",
  evaluation_criteria: "Ask about prescription and nonprescription medicines.",
  category: "Medication history",
  difficulty_level: "beginner",
  is_mandatory: true,
  weight: 1.5,
  max_score: 100,
  tags: ["medication-history"],
};
const dtpBody = {
  title: "Duplicate therapy",
  expected_dtp_text: "Identify the two medicines with the same active ingredient.",
  evaluation_criteria: "Identify both products as a possible duplication.",
  tags: ["medication-safety"],
  is_required: true,
};
const recommendationBody = {
  title: "Reconcile the medication list",
  recommendation_text: "Confirm the current medication list with the patient.",
  rationale: "The chart and patient interview may list different medicines.",
  tags: ["medication-history"],
};
const bankFields = { organization_id, created_by: learner.user_id, created_at, is_active: true };
const question = { question_id, ...bankFields, ...questionBody, clinical_intent: null };
const dtp = { dtp_id, ...bankFields, ...dtpBody, clinical_intent: null };
const recommendation = {
  recommendation_id, ...bankFields, ...recommendationBody, evaluation_criteria: null,
};
const activity = {
  simulation_group_id,
  persona_id: "00000000-0000-4000-8000-000000000401",
  chat_id: "00000000-0000-4000-8000-000000000402",
  user_id: "00000000-0000-4000-8000-000000000403",
  student_email: "student@example.test",
  student_first_name: "Jo",
  student_last_name: "Chen",
  patient_name: "Taylor Morgan",
  submitted_at: created_at,
};
const previewQuery = { simulation_group_id, instructor_id: instructor.user_id };
const previewChat = {
  chat_id: activity.chat_id,
  chat_name: "Student View rehearsal",
  started_at: created_at,
  last_accessed: created_at,
  ended_at: created_at,
  status: "completed",
  notes: "Check the medication history.",
  dtp_submission: [{ text: "Possible duplication" }],
  recommendation_submission: [{ text: "Reconcile the medication list" }],
  has_debrief: true,
  persona_id: activity.persona_id,
  persona_name: activity.patient_name,
};
const systemPrompt = "Respond in character and use only the assigned patient history.";
const oldSystemPrompt = "Answer as the patient described in the scenario.";
const empathyPrompt = "Give specific feedback about how the learner acknowledged concerns. {patient_context} {user_text}";
const empathyOrgQuery = ['SELECT organization_id FROM "users" WHERE user_email = $1;', ["learner@example.test"]];
const empathyListQuery = [
  'SELECT history_id, prompt_content, empathy_tool, schema_identifier, schema_variant, schema_version, created_at FROM "empathy_prompt_history" WHERE organization_id = $1 ORDER BY created_at DESC NULLS LAST, history_id DESC;',
  [organization_id],
];
const empathySeedQuery = [
  'SELECT prompt_content, empathy_tool FROM "empathy_prompt_history" WHERE organization_id IS NULL ORDER BY created_at DESC NULLS LAST, history_id DESC LIMIT 1;',
  [],
];
const empathyRestoreQuery = [
  'SELECT prompt_content, empathy_tool FROM "empathy_prompt_history" WHERE history_id = $1 AND (organization_id = $2 OR organization_id IS NULL) LIMIT 1;',
  [history_id, organization_id],
];
const empathyInsert = (content, tool, identifier, variant) => [
  'INSERT INTO "empathy_prompt_history" (organization_id, prompt_content, empathy_tool, schema_identifier, schema_variant, schema_version) VALUES ($1, $2, $3, $4, $5, $6);',
  [organization_id, content, tool, identifier, variant, "2"],
];
const oldEmpathyPrompt = "Summarize how the learner responded to the patient's concerns. {patient_context} {user_text}";

const happyPaths = [
  {
    route: "GET /admin/instructors",
    sql: [[instructor]],
  },
  {
    route: "GET /admin/users",
    sql: [[{ ...instructor, roles: ["instructor"] }, { ...learner, roles: ["admin"] }]],
  },
  {
    route: "GET /admin/simulation_groups",
    query: { organization_id },
    sql: [[{ ...group, persona_count: 2, student_count: 12, instructor_count: 1 }]],
  },
  {
    route: "POST /admin/enroll_instructor",
    query: { simulation_group_id },
    body: { instructor_email },
    sql: [
      [{ user_id: instructor.user_id }],
      [{ enrollment_id: "00000000-0000-4000-8000-000000000501" }],
      [{ persona_id: activity.persona_id }, { persona_id: "00000000-0000-4000-8000-000000000404" }],
      [],
      [],
    ],
    intentionalChange: {
      sql: [[{ organization_id }], [{ ...instructor, organization_id, roles: ["instructor"] }], [{ enrollment_id: enrollmentId }], []],
      rewriteSql: ([auth, , insert]) => [
        auth, ...[enrollmentGroup, enrollmentTarget].map(([text, params]) => ({ text, params, helpers: [] })), insert,
        { text: "INSERT INTO student_interactions (persona_id, enrollment_id, persona_score, last_accessed, is_completed) SELECT persona_id, $1, 0, CURRENT_TIMESTAMP, FALSE FROM personas WHERE simulation_group_id = $2 ON CONFLICT (persona_id, enrollment_id) DO UPDATE SET last_accessed = CURRENT_TIMESTAMP",
          params: [enrollmentId, simulation_group_id], helpers: [] },
      ],
    },
  },
  {
    route: "POST /admin/create_simulation_group",
    body: groupBody,
    sql: [[group]],
    // New groups store NULL model selections unless the request supplies them.
    intentionalChange: { sql: [[group]], rewriteSql: insertNullColumns("simulation_groups", groupColumns) },
  },
  {
    route: "GET /admin/groupInstructors",
    name: "returns instructor IDs and preview counts including zero",
    query: { simulation_group_id },
    sql: [[{ ...instructor, preview_chat_count: 2 }, { ...learner, preview_chat_count: 0 }]],
  },
  {
    route: "GET /admin/instructorPreviewChats",
    name: "returns two chats with messages and array-or-null submissions",
    query: previewQuery,
    sql: [
      [previewChat, {
        ...previewChat,
        chat_id: "00000000-0000-4000-8000-000000000405",
        chat_name: "Earlier rehearsal",
        started_at: previous,
        ended_at: null,
        notes: null,
        dtp_submission: null,
        recommendation_submission: { unexpected: true },
        has_debrief: false,
      }],
      [
        { message_id: "1", sender_type: "user", message_content: "What do you take?", sent_at: created_at },
        { message_id: "2", sender_type: "assistant", message_content: "Only my usual tablets.", sent_at: "2026-03-16T15:00:01.000Z" },
      ],
      [{ message_id: "3", sender_type: "user", message_content: "Hello.", sent_at: previous }],
    ],
  },
  {
    route: "GET /admin/instructorGroups",
    name: "admin may query another instructor's groups by email",
    query: { instructor_email },
    sql: [[{ simulation_group_id, ...groupFields }]],
  },
  {
    route: "POST /admin/updateGroupAccess",
    query: { simulation_group_id, access: "false" },
    sql: [[]],
  },
  {
    route: "POST /admin/regenerate_access_code",
    query: { simulation_group_id },
    sql: [[{ group_access_code: "ZT46-YCJ8" }]],
  },
  {
    route: "DELETE /admin/delete_instructor_enrolments",
    query: { instructor_email },
    sql: [[{ user_id: instructor.user_id }], []],
  },
  {
    route: "DELETE /admin/delete_group_instructor_enrolments",
    query: { simulation_group_id },
    sql: [[]],
  },
  {
    route: "DELETE /admin/delete_group",
    query: { simulation_group_id },
    sdk: [
      {
        command: "ListObjectsV2Command",
        result: {
          Contents: [{ Key: `${simulation_group_id}/patient-history.txt` }],
          IsTruncated: false,
        },
      },
      { command: "DeleteObjectsCommand", result: { Deleted: [{ Key: `${simulation_group_id}/patient-history.txt` }] } },
      { command: "ListObjectsV2Command", result: { Contents: [], IsTruncated: false } },
    ],
    sql: [[]],
  },
  {
    route: "POST /admin/elevate_instructor",
    body: target,
    sdk: [{ command: "AdminGetUserCommand", result: { Username: instructor_email, Enabled: true } }],
    sql: [[{ ...instructor, roles: ["student"] }], []],
  },
  {
    route: "POST /admin/lower_instructor",
    body: target,
    sql: [[{ user_id: instructor.user_id, roles: ["instructor"] }], [], []],
    intentionalChange: {
      sql: [[{ user_id: instructor.user_id, roles: ["instructor"] }], [], []],
      rewriteSql: rows => rows.map(q => q.text.startsWith('UPDATE "users"')
        ? { ...q, text: q.text.replace("SET roles = $1", "SET roles = $1, organization_id = NULL") } : q),
    },
  },
  {
    route: "POST /admin/elevate_admin",
    name: "admin may promote an instructor with a different query email",
    query: target,
    sql: [[{ ...instructor, roles: ["instructor"] }], []],
  },
  {
    route: "POST /admin/lower_admin",
    body: target,
    sql: [[{ roles: ["admin", "instructor"] }], []],
  },
  {
    route: "GET /admin/system_prompts",
    sql: [
      [{ prompt_content: systemPrompt, created_at }],
      [{ history_id, prompt_content: oldSystemPrompt, created_at: previous }],
    ],
  },
  {
    route: "POST /admin/update_system_prompt",
    body: { prompt_content: systemPrompt },
    sql: [[]],
  },
  {
    route: "POST /admin/restore_system_prompt",
    query: { history_id },
    sql: [[{ prompt_content: oldSystemPrompt }], []],
  },
  {
    route: "POST /admin/update_user_token_limit",
    body: { user_email: instructor_email, token_limit: 25000 },
    sql: [[]],
  },
  {
    route: "POST /admin/update_all_token_limits",
    body: { token_limit: 15000 },
    sql: [[]],
  },
  {
    route: "GET /admin/empathy_prompts",
    organizationScoped: true,
    sql: [
      [{ prompt_content: empathyPrompt, created_at }],
      [{ history_id, prompt_content: oldEmpathyPrompt, created_at: previous }],
    ],
    intentionalChange: {
      sql: [[{ organization_id }], [
        { prompt_content: empathyPrompt, empathy_tool: "PRISM", created_at },
        { history_id, prompt_content: oldEmpathyPrompt, created_at: previous,
          empathy_tool: "CARE", schema_identifier: "submit_empathy_evaluation", schema_variant: "strict", schema_version: "1" },
      ]],
      queries: [empathyOrgQuery, empathyListQuery],
      body: { current_prompt: empathyPrompt, current_empathy_tool: "PRISM", history: [
        { history_id, prompt_content: oldEmpathyPrompt, created_at: previous,
          empathy_tool: "CARE", schema_identifier: "submit_empathy_evaluation", schema_variant: "strict", schema_version: "1" },
      ] },
    },
  },
  {
    route: "POST /admin/update_empathy_prompt",
    organizationScoped: true,
    body: { prompt_content: empathyPrompt, empathy_tool: "NURSE_RELAXED" },
    sql: [[]],
    intentionalChange: {
      sql: [[{ organization_id }], []],
      queries: [empathyOrgQuery, empathyInsert(empathyPrompt, "NURSE_RELAXED", "submit_nurse_evaluation_relaxed", "relaxed")],
    },
  },
  {
    route: "POST /admin/restore_empathy_prompt",
    organizationScoped: true,
    query: { history_id },
    sql: [[{ prompt_content: oldEmpathyPrompt }], []],
    intentionalChange: {
      sql: [[{ organization_id }], [{ prompt_content: oldEmpathyPrompt, empathy_tool: "PRISM" }], []],
      queries: [empathyOrgQuery, empathyRestoreQuery, empathyInsert(oldEmpathyPrompt, "PRISM", "submit_prism_evaluation", "strict")],
    },
  },
  {
    route: "POST /admin/update_empathy_prompt",
    name: "rejects a rubric missing patient context",
    body: { prompt_content: "Assess {user_text}." },
    rawBody: true,
    sql: [[]],
    intentionalChange: {
      sql: [],
      queries: [],
      statusCode: 400,
      body: JSON.stringify({ error: "prompt_content must contain {patient_context} and {user_text}" }),
    },
  },
  {
    route: "POST /admin/restore_empathy_prompt",
    name: "rejects a history rubric missing the transcript placeholder",
    organizationScoped: true,
    query: { history_id },
    sql: [[{ prompt_content: "Consider {patient_context}." }], []],
    intentionalChange: {
      sql: [[{ organization_id }], [{ prompt_content: "Consider {patient_context}.", empathy_tool: "CARE" }]],
      queries: [empathyOrgQuery, empathyRestoreQuery],
      statusCode: 400,
      body: { error: "prompt_content must contain {patient_context} and {user_text}" },
    },
  },
  {
    route: "GET /admin/organizations",
    sql: [[organization]],
  },
  {
    route: "GET /admin/organization",
    query: { organization_id },
    sql: [[organization]],
  },
  {
    route: "POST /admin/create_organization",
    body: organizationFields,
    sql: [[{
      ...organization,
      key_question_threshold: null,
      dtp_threshold: null,
    }]],
    status: 201,
    // New organizations store NULL defaults unless the request supplies them.
    intentionalChange: {
      sql: [[{ ...organization, key_question_threshold: null, dtp_threshold: null }]],
      rewriteSql: insertNullColumns("organizations", organizationColumns),
    },
  },
  {
    route: "PUT /admin/update_organization",
    query: { organization_id },
    body: { description: "Medication review and counseling simulations" },
    sql: [[{ ...organization, description: "Medication review and counseling simulations" }]],
  },
  {
    route: "DELETE /admin/delete_organization",
    query: { organization_id },
    sql: [[]],
  },
  {
    route: "GET /admin/organization_thresholds",
    query: { organization_id },
    sql: [[thresholds]],
  },
  {
    route: "PUT /admin/organization_thresholds",
    query: { organization_id },
    body: { key_question_threshold: 0.85, dtp_threshold: null },
    sql: [[{ ...thresholds, key_question_threshold: "0.8500", dtp_threshold: null }]],
  },
  {
    route: "GET /admin/question_bank",
    query: { organization_id },
    sql: [[question]],
  },
  {
    route: "POST /admin/question_bank",
    query: { organization_id },
    body: questionBody,
    sql: [[{ user_id: learner.user_id }], [question]],
    status: 201,
  },
  {
    route: "PUT /admin/question_bank",
    query: { question_id },
    body: { is_mandatory: false, weight: 2 },
    sql: [[{ ...question, is_mandatory: false, weight: 2 }]],
  },
  {
    route: "DELETE /admin/question_bank",
    query: { question_id },
    sql: [[{ question_id }]],
  },
  {
    route: "POST /admin/update_group_message_limit",
    query: { simulation_group_id },
    body: { max_messages_per_chat: "24" },
    sql: [[{ simulation_group_id, max_messages_per_chat: 24 }]],
  },
  {
    route: "GET /admin/issue_reports",
    query: { simulation_group_id },
    sql: [[{
      ...activity,
      report_id,
      issue_categories: ["technical"],
      details: "The audio stopped before the patient finished speaking.",
    }]],
  },
  {
    route: "DELETE /admin/issue_report",
    query: { report_id },
    sql: [[{ report_id }]],
  },
  {
    route: "GET /admin/debrief_feedback",
    query: { simulation_group_id },
    sql: [[{ ...activity, feedback_id, is_helpful: true, comment: "The specific examples were helpful." }]],
  },
  {
    route: "DELETE /admin/debrief_feedback",
    query: { feedback_id },
    sql: [[{ feedback_id }]],
  },
  {
    route: "GET /admin/dtp_bank",
    query: { organization_id },
    sql: [[dtp]],
  },
  {
    route: "POST /admin/dtp_bank",
    query: { organization_id },
    body: dtpBody,
    sql: [[{ user_id: learner.user_id }], [dtp]],
    status: 201,
  },
  {
    route: "PUT /admin/dtp_bank",
    query: { dtp_id },
    body: { is_required: false, is_active: false },
    sql: [[{ ...dtp, is_required: false, is_active: false }]],
  },
  {
    route: "DELETE /admin/dtp_bank",
    query: { dtp_id },
    sql: [[{ dtp_id }]],
  },
  {
    route: "GET /admin/recommendations_bank",
    query: { organization_id },
    sql: [[recommendation]],
  },
  {
    route: "POST /admin/recommendations_bank",
    query: { organization_id },
    body: recommendationBody,
    sql: [[{ user_id: learner.user_id }], [recommendation]],
    status: 201,
  },
  {
    route: "PUT /admin/recommendations_bank",
    query: { recommendation_id },
    body: { tags: ["medication-safety"], is_active: false },
    sql: [[{ ...recommendation, tags: ["medication-safety"], is_active: false }]],
  },
  {
    route: "DELETE /admin/recommendations_bank",
    query: { recommendation_id },
    sql: [[{ recommendation_id }]],
  },
];

const groupWithEmptyEmail = {
  roles: ["student"],
  cognitoGroups: ["admin"],
  authorizer: { email: "" },
};

const roleDenials = happyPaths.map(({ route, query, body }) => ({
  route,
  name: "neither DB roles nor Cognito groups grant admin access",
  kind: "denial",
  happy: false,
  status: 403,
  roles: ["editor", "student"],
  cognitoGroups: ["instructor"],
  query,
  body,
}));

const localDenials = [
  ...["question_bank", "dtp_bank", "recommendations_bank"].map((bank) => {
    const route = `POST /admin/${bank}`;
    const { query, body } = happyPaths.find((testCase) => testCase.route === route);
    return {
      route,
      name: "Cognito admin with an empty authorizer email cannot create a bank item",
      status: 401,
      ...groupWithEmptyEmail,
      query,
      body,
    };
  }),
  {
    route: "POST /admin/lower_admin",
    name: "admin cannot demote their own account",
    authorizer: { email: learner.user_email },
    body: { email: learner.user_email },
    status: 400,
  },
].map((testCase) => ({ kind: "denial", happy: false, ...testCase }));

function missing(route, name, input = {}) {
  return { route, name, kind: "missing-param", happy: false, status: 400, ...input };
}

const missingParams = [
  missing("GET /admin/instructors", "empty authorizer email and missing query email", {
    ...groupWithEmptyEmail, rawBody: true,
  }),
  missing("POST /admin/enroll_instructor", "missing target instructor email", {
    query: { simulation_group_id }, rawBody: true,
  }),
  missing("POST /admin/create_simulation_group", "missing group description", {
    body: { group_name: groupFields.group_name, group_student_access: false },
  }),
  missing("POST /admin/create_simulation_group", "missing group body", { rawBody: true }),
  missing("GET /admin/groupInstructors", "missing simulation group ID"),
  missing("GET /admin/instructorPreviewChats", "missing both query parameters"),
  missing("GET /admin/instructorPreviewChats", "missing instructor ID", { query: { simulation_group_id } }),
  missing("GET /admin/instructorPreviewChats", "missing simulation group ID", {
    query: { instructor_id: instructor.user_id },
  }),
  missing("GET /admin/instructorGroups", "missing instructor ID and email", { query: {} }),
  missing("POST /admin/updateGroupAccess", "missing access flag", { query: { simulation_group_id } }),
  missing("POST /admin/regenerate_access_code", "missing simulation group ID"),
  missing("DELETE /admin/delete_instructor_enrolments", "missing target instructor email", { rawBody: true }),
  missing("DELETE /admin/delete_group_instructor_enrolments", "missing simulation group ID", { rawBody: true }),
  missing("DELETE /admin/delete_group", "missing simulation group ID", { rawBody: true }),
  missing("POST /admin/elevate_instructor", "missing target email"),
  missing("POST /admin/lower_instructor", "missing target email"),
  missing("POST /admin/elevate_admin", "missing target email"),
  missing("POST /admin/lower_admin", "missing target email"),
  missing("POST /admin/update_system_prompt", "missing prompt content", { rawBody: true }),
  missing("POST /admin/restore_system_prompt", "missing history ID and prompt content", { rawBody: true }),
  missing("POST /admin/update_user_token_limit", "missing token limit and user email", { rawBody: true }),
  missing("POST /admin/update_all_token_limits", "missing token limit", { rawBody: true }),
  missing("POST /admin/update_empathy_prompt", "missing prompt content", { rawBody: true }),
  missing("POST /admin/restore_empathy_prompt", "missing history ID and prompt content", { rawBody: true }),
  missing("GET /admin/organization", "missing organization ID", { query: {} }),
  missing("POST /admin/create_organization", "missing organization name", { body: { type: organization.type } }),
  missing("PUT /admin/update_organization", "missing organization ID", { body: { type: organization.type } }),
  missing("DELETE /admin/delete_organization", "missing organization ID"),
  missing("GET /admin/organization_thresholds", "missing organization ID"),
  missing("PUT /admin/organization_thresholds", "missing threshold fields", {
    query: { organization_id }, body: {},
  }),
  missing("GET /admin/question_bank", "missing organization ID"),
  missing("POST /admin/question_bank", "missing organization ID", { body: questionBody }),
  missing("PUT /admin/question_bank", "missing question ID", { body: { is_mandatory: false } }),
  missing("DELETE /admin/question_bank", "missing question ID"),
  missing("POST /admin/update_group_message_limit", "missing request body", { query: { simulation_group_id } }),
  missing("GET /admin/issue_reports", "missing simulation group ID"),
  missing("DELETE /admin/issue_report", "missing report ID"),
  missing("GET /admin/debrief_feedback", "missing simulation group ID"),
  missing("DELETE /admin/debrief_feedback", "missing feedback ID"),
  missing("GET /admin/dtp_bank", "missing organization ID"),
  missing("POST /admin/dtp_bank", "missing organization ID", { body: dtpBody }),
  missing("PUT /admin/dtp_bank", "missing DTP ID", { body: { is_required: false } }),
  missing("DELETE /admin/dtp_bank", "missing DTP ID"),
  missing("GET /admin/recommendations_bank", "missing organization ID"),
  missing("POST /admin/recommendations_bank", "missing organization ID", { body: recommendationBody }),
  missing("PUT /admin/recommendations_bank", "missing recommendation ID", { body: { is_active: false } }),
  missing("DELETE /admin/recommendations_bank", "missing recommendation ID"),
];

function secondary(route, name, status, overrides = {}) {
  const { query, body } = happyPaths.find((testCase) => testCase.route === route);
  return { route, name, kind: "secondary", happy: false, status, query, body, ...overrides };
}

function noRows(route, name, status = 200) {
  return secondary(route, name, status, { sql: [[]] });
}

const secondaryPaths = [
  secondary("GET /admin/instructors", "Cognito bootstrap falls back to query email", 200, {
    ...groupWithEmptyEmail,
    query: { instructor_email },
    sql: [[instructor]],
  }),
  noRows("GET /admin/users", "no users"),
  secondary("GET /admin/simulation_groups", "list groups without an organization filter", 200, {
    query: null,
    sql: [[{ ...group, persona_count: 2, student_count: 12, instructor_count: 1 }]],
  }),
  secondary("POST /admin/enroll_instructor", "target instructor not found", 400, {
    sql: [[]], intentionalChange: { sql: [[{ organization_id }], []], queries: [enrollmentGroup, enrollmentTarget] },
  }),
  secondary("POST /admin/create_simulation_group", "default prompt and organization with access disabled", 200, {
    body: { ...groupFields, group_student_access: false },
    sql: [[{ ...groupFields, simulation_group_id, organization_id: null, group_student_access: false }]],
    intentionalChange: {
      sql: [],
      queries: [],
      statusCode: 400,
      body: { error: "organization_id is required" },
    },
  }),
  noRows("GET /admin/groupInstructors", "group has no instructors"),
  secondary("GET /admin/instructorPreviewChats", "preview chat query fails", 500, {
    query: previewQuery,
    sql: [{ reject: "Unable to fetch preview chats" }],
  }),
  secondary("GET /admin/instructorGroups", "look up groups by instructor ID instead of email", 200, {
    query: { instructor_id: instructor.user_id },
    sql: [[{ simulation_group_id, ...groupFields }]],
  }),
  secondary("POST /admin/updateGroupAccess", "enable access with mixed-case true", 200, {
    query: { simulation_group_id, access: "TrUe" },
    sql: [[]],
  }),
  noRows("POST /admin/regenerate_access_code", "group not found", 404),
  noRows("DELETE /admin/delete_instructor_enrolments", "target instructor not found", 404),
  secondary("DELETE /admin/delete_group_instructor_enrolments", "enrolment deletion fails", 500, {
    sql: [{ reject: "Unable to delete instructor enrolments" }],
  }),
  secondary("DELETE /admin/delete_group", "no storage objects to delete", 200, {
    sdk: [
      { command: "ListObjectsV2Command", result: { Contents: [] } },
      { command: "ListObjectsV2Command", result: { Contents: [] } },
    ],
    sql: [[]],
  }),
  secondary("POST /admin/elevate_instructor", "target already has instructor role", 200, {
    sdk: [{ command: "AdminGetUserCommand", result: { Username: instructor_email, Enabled: true } }],
    sql: [[{ ...instructor, roles: ["instructor"] }]],
  }),
  noRows("POST /admin/lower_instructor", "target is not an instructor", 400),
  secondary("POST /admin/elevate_admin", "target needs instructor role before promotion", 400, {
    sql: [[{ ...instructor, roles: ["student"] }]],
  }),
  secondary("POST /admin/lower_admin", "target does not have admin role", 400, {
    sql: [[{ roles: ["instructor"] }]],
  }),
  secondary("GET /admin/system_prompts", "empty prompt history", 200, { sql: [[], []] }),
  secondary("POST /admin/update_system_prompt", "blank prompt content", 400, {
    body: { prompt_content: " " }, rawBody: true,
  }),
  noRows("POST /admin/restore_system_prompt", "history entry not found", 404),
  secondary("POST /admin/update_user_token_limit", "token limit below minimum", 400, {
    body: { user_email: instructor_email, token_limit: 999 }, rawBody: true,
  }),
  secondary("POST /admin/update_all_token_limits", "token limit below minimum", 400, {
    body: { token_limit: 999 }, rawBody: true,
  }),
  secondary("GET /admin/empathy_prompts", "empty organization history falls back to the global seed", 200, {
    organizationScoped: true,
    sql: [[], []],
    intentionalChange: {
      // The global seed supplies the current prompt, but never appears in organization history.
      sql: [[{ organization_id }], [], [{ prompt_content: empathyPrompt, empathy_tool: "CARE" }]],
      queries: [empathyOrgQuery, empathyListQuery, empathySeedQuery],
      body: { current_prompt: empathyPrompt, current_empathy_tool: "CARE", history: [] },
    },
  }),
  secondary("POST /admin/update_empathy_prompt", "blank prompt content", 400, {
    body: { prompt_content: " " }, rawBody: true,
  }),
  secondary("POST /admin/restore_empathy_prompt", "history entry not found in caller organization", 404, {
    organizationScoped: true,
    sql: [[]], intentionalChange: {
      sql: [[{ organization_id }], []], queries: [empathyOrgQuery, empathyRestoreQuery],
      statusCode: 403, body: { error: "Forbidden: resource is outside your organization" },
    },
  }),
  noRows("GET /admin/organizations", "no organizations"),
  noRows("GET /admin/organization", "organization not found", 404),
  secondary("POST /admin/create_organization", "malformed JSON in request body", 500, {
    requestBody: '{"name":',
  }),
  noRows("PUT /admin/update_organization", "organization not found", 404),
  secondary("DELETE /admin/delete_organization", "organization deletion fails", 500, {
    sql: [{ reject: "Unable to delete organization" }],
  }),
  noRows("GET /admin/organization_thresholds", "organization not found", 404),
  secondary("PUT /admin/organization_thresholds", "threshold outside supported range", 400, {
    body: { key_question_threshold: 1.5 },
  }),
  noRows("GET /admin/question_bank", "question bank is empty"),
  noRows("POST /admin/question_bank", "caller has no users table record", 400),
  noRows("PUT /admin/question_bank", "question not found", 404),
  noRows("DELETE /admin/question_bank", "question not found", 404),
  secondary("POST /admin/update_group_message_limit", "reject a nonpositive limit", 400, {
    body: { max_messages_per_chat: 0 },
  }),
  noRows("GET /admin/issue_reports", "no issue reports"),
  noRows("DELETE /admin/issue_report", "issue report not found", 404),
  noRows("GET /admin/debrief_feedback", "no debrief feedback"),
  noRows("DELETE /admin/debrief_feedback", "debrief feedback not found", 404),
  noRows("GET /admin/dtp_bank", "DTP bank is empty"),
  noRows("POST /admin/dtp_bank", "caller has no users table record", 400),
  noRows("PUT /admin/dtp_bank", "DTP item not found", 404),
  noRows("DELETE /admin/dtp_bank", "DTP item not found", 404),
  noRows("GET /admin/recommendations_bank", "recommendations bank is empty"),
  noRows("POST /admin/recommendations_bank", "caller has no users table record", 400),
  noRows("PUT /admin/recommendations_bank", "recommendation not found", 404),
  noRows("DELETE /admin/recommendations_bank", "recommendation not found", 404),
];

module.exports = [
  ...happyPaths,
  ...roleDenials,
  ...localDenials,
  ...missingParams,
  ...secondaryPaths,
  {
    route: "GET /admin/not_a_route",
    name: "unsupported admin route",
    kind: "secondary",
    status: 400,
    happy: false,
  },
];
