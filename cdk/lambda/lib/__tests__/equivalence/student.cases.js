const email = "learner@example.test";
const otherEmail = "other@example.test";
const userId = "10000000-0000-4000-8000-000000000001";
const groupId = "20000000-0000-4000-8000-000000000001";
const personaId = "30000000-0000-4000-8000-000000000001";
const enrollmentId = "40000000-0000-4000-8000-000000000001";
const interactionId = "50000000-0000-4000-8000-000000000001";
const chatId = "60000000-0000-4000-8000-000000000001";
const startedAt = "2026-01-15T12:00:00.000Z";
const sentAt = "2026-01-15T12:01:00.000Z";
const endedAt = "2026-01-15T12:05:00.000Z";

const groupQuery = { simulation_group_id: groupId };
const patientQuery = { ...groupQuery, patient_id: personaId };
const sessionQuery = { session_id: chatId };
const sessionPatientQuery = { ...sessionQuery, ...patientQuery };
const chatBodyIds = { ...groupQuery, persona_id: personaId, chat_id: chatId };
const registrationQuery = { user_email: email, username: "learner", first_name: "Alex", last_name: "Rivera" };
const createSessionQuery = { ...patientQuery, session_name: "First consultation" };
const enrollQuery = { student_email: email, group_access_code: "MED-PRACTICE", enrollment_type: "student" };
const scoreQuery = { ...patientQuery, student_email: email, llm_verdict: "true" };
const completionQuery = { ...groupQuery, student_email: email };
const missingEmail = { email: undefined };

const resolveSelectionText = "WITH requested AS (SELECT $1::uuid AS persona_id, $2::uuid AS group_id) SELECT p.base_model_key, o.default_base_model_key, g.debrief_model_key, o.default_debrief_model_key, g.empathy_model_key, o.default_empathy_model_key, g.empathy_sample_model_key, o.default_empathy_sample_model_key, p.voice_module_key, p.voice_model_key, p.output_guardrail AS persona_output_guardrail, g.output_guardrail AS group_output_guardrail, o.default_output_guardrail FROM requested r LEFT JOIN personas p ON p.persona_id = r.persona_id LEFT JOIN simulation_groups g ON g.simulation_group_id = COALESCE(r.group_id, p.simulation_group_id) LEFT JOIN organizations o ON o.organization_id = g.organization_id WHERE (r.persona_id IS NULL OR p.persona_id IS NOT NULL) AND (r.group_id IS NULL OR g.simulation_group_id IS NOT NULL) AND (p.persona_id IS NULL OR p.simulation_group_id = g.simulation_group_id)";

const pinnedSnapshot = {
  catalogue_version: "2026-12-06.1",
  models: { base: "claude-sonnet-4-6", debrief: "claude-sonnet-4-6", empathy_judge: "claude-haiku-5-5", empathy_sample: "claude-sonnet-4-6" },
  voice: { module: "voice_llm", model: "nova-2-sonic" },
  output_guardrail: true,
};

// Inserts the selection lookup before the first write and pins its result on the new chat.
const pinSession = (queries) => {
  const touch = queries.findIndex(({ text }) => text.startsWith('UPDATE "student_interactions"'));
  const lookup = { text: resolveSelectionText, params: [personaId, groupId], helpers: [] };
  const rewritten = [...queries.slice(0, touch), lookup, ...queries.slice(touch)];
  return rewritten.map((query) => {
    if (!query.text.startsWith('INSERT INTO "chats"')) return query;
    return {
      ...query,
      text: query.text
        .replace('"chats" (chat_id', '"chats" ( chat_id')
        .replace("status, notes)", "status, notes, config_snapshot, catalogue_version )")
        .replace("NULL ) RETURNING *;", "NULL, jsonb_build_object('resolved', $3), $4 ) RETURNING *;"),
      params: [...query.params, { __sqlJson: pinnedSnapshot }, pinnedSnapshot.catalogue_version],
    };
  });
};

const rolesRows = [{ roles: ["student"] }];
const userIdRows = [{ user_id: userId }];
const enrollmentRows = [{ enrollment_id: enrollmentId }];
const interactionRows = [{ student_interaction_id: interactionId }];
const personaRows = [{ groupId }];
const sessionContextRows = [{ groupId, personaId, interactionId, enrollmentId, userId }];
const queryTrace = (text, params) => ({ text: text.trim().replace(/\s+/g, " "), params, helpers: [] });
const ownerTrace = queryTrace(`
  SELECT u.user_id FROM chats c
  JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
  JOIN enrollments e ON e.enrollment_id = si.enrollment_id
  JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
  JOIN users u ON u.user_id = e.user_id
  WHERE c.chat_id = $1 AND u.user_email = $2;`, [chatId, email]);
const enrollmentTrace = queryTrace(`
  SELECT e.enrollment_id FROM enrollments e
  JOIN users u ON u.user_id = e.user_id
  WHERE e.simulation_group_id = $1 AND u.user_email = $2;`, [groupId, email]);
const personaTrace = (group) => queryTrace(`
  SELECT p.simulation_group_id AS "groupId" FROM personas p
  WHERE p.persona_id = $1 AND ($2::uuid IS NULL OR p.simulation_group_id = $3)`, [personaId, group, group]);
const sessionContextTrace = queryTrace(`
  SELECT e.simulation_group_id AS "groupId", si.persona_id AS "personaId",
  si.student_interaction_id AS "interactionId", e.enrollment_id AS "enrollmentId", e.user_id AS "userId"
  FROM chats c JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
  JOIN enrollments e ON e.enrollment_id = si.enrollment_id
  JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
  WHERE c.chat_id = $1 AND ($2::uuid IS NULL OR e.simulation_group_id = $3)
  AND ($4::uuid IS NULL OR si.persona_id = $5)`, [chatId, groupId, groupId, personaId, personaId]);
const roleTrace = queryTrace("SELECT roles FROM users WHERE user_email = $1;", [email]);
const profile = {
  user_id: userId,
  user_email: email,
  first_name: "Alex",
  last_name: "Rivera",
  roles: ["student"],
  organization_id: null,
};
const chat = {
  chat_id: chatId,
  student_interaction_id: interactionId,
  chat_name: "First consultation",
  chat_context_embeddings: [],
  started_at: startedAt,
  last_accessed: startedAt,
  ended_at: null,
  status: "active",
  notes: null,
};
const notes = "Ask how the patient remembers their daily medication.";
const studentMessage = {
  message_id: "70000000-0000-4000-8000-000000000001",
  chat_id: chatId,
  user_id: userId,
  sender_type: "student",
  message_content: "What makes it hard to remember your medication?",
  sent_at: sentAt,
};
const aiMessage = {
  message_id: "70000000-0000-4000-8000-000000000002",
  chat_id: chatId,
  user_id: personaId,
  sender_type: "ai",
  message_content: "My work schedule changes every week.",
  sent_at: "2026-01-15T12:01:05.000Z",
};
const studentMessageBody = { message_content: studentMessage.message_content };
const aiMessageBody = { message_content: aiMessage.message_content };
const recommendation = "Discuss a reminder tied to a daily routine.";
const dtpEntries = ["Missed doses when work shifts change."];
const recommendationEntries = [{
  recommendation,
  rationale: "A consistent cue may help even when shifts change.",
}];
const concludedChat = {
  ...chat,
  status: "concluded",
  ended_at: endedAt,
  last_accessed: endedAt,
  recommendation,
  dtp_submission: dtpEntries,
  recommendation_submission: recommendationEntries,
};

// Each SQL result is in call order, including auth checks and writes without RETURNING.
module.exports = [
  {
    route: "POST /student/create_user",
    name: "registers a new student",
    query: registrationQuery,
    sql: [
      [],
      [{ ...profile, username: "learner", time_account_created: startedAt, last_sign_in: startedAt }],
    ],
  },
  {
    route: "GET /student/get_user_roles",
    query: { user_email: email },
    sql: [rolesRows],
  },
  {
    route: "GET /student/get_name",
    query: null,
    sql: [[{ first_name: "Alex" }]],
  },
  {
    route: "GET /student/simulation_group",
    query: { email },
    sql: [
      userIdRows,
      [{ simulation_group_id: groupId, group_name: "Medication interview", group_student_access: true }],
    ],
  },
  {
    route: "GET /student/simulation_group_page",
    name: "computes the persona assessment mode",
    query: groupQuery,
    sql: [
      userIdRows,
      // The SELECT uses enrollment_id in a join but does not project it for the optional log.
      [{
        persona_id: personaId,
        persona_name: "Morgan Lee",
        persona_age: 46,
        persona_gender: "female",
        persona_number: 1,
        llm_completion: true,
        voice_enabled: true,
        student_interaction_id: interactionId,
        persona_score: 0,
        last_accessed: startedAt,
        persona_context_embedding: null,
        is_completed: false,
        max_messages_per_chat: 20,
        has_dtps: true,
        has_recommendations: true,
        has_questions: true,
      }],
    ],
  },
  {
    route: "GET /student/patient",
    query: patientQuery,
    sql: [
      userIdRows,
      interactionRows,
      [], // Touch the student interaction.
      [{ ...concludedChat, overall_score: 85 }],
      enrollmentRows,
      [], // Log patient access.
    ],
  },
  {
    route: "POST /student/create_session",
    query: createSessionQuery,
    sql: [
      userIdRows,
      interactionRows,
      [], // Touch the student interaction.
      [chat],
      enrollmentRows,
      [], // Log session creation.
    ],
    // The session pins its resolved model selection; the lookup runs before any write.
    intentionalChange: {
      sql: [
        userIdRows,
        interactionRows,
        [{}], // Resolve the selection: all inherited, so the catalogue defaults apply.
        [], // Touch the student interaction.
        [chat],
        enrollmentRows,
        [], // Log session creation.
      ],
      rewriteSql: pinSession,
    },
  },
  {
    route: "DELETE /student/delete_session",
    query: sessionPatientQuery,
    sql: [
      rolesRows,
      userIdRows, // Session ownership.
      userIdRows, // Student lookup.
      [], // Touch the student interaction.
      [chat],
      enrollmentRows,
      [], // Log session deletion.
    ],
  },
  {
    route: "GET /student/get_messages",
    query: sessionQuery,
    sql: [rolesRows, userIdRows, [studentMessage, aiMessage]],
  },
  {
    route: "POST /student/create_message",
    name: "accepts a message below the configured limit",
    query: sessionPatientQuery,
    body: studentMessageBody,
    sql: [
      rolesRows,
      userIdRows, // Session ownership.
      [{ max_messages_per_chat: 20 }],
      [{ count: 0 }],
      [studentMessage],
      [], // Touch the chat.
      userIdRows,
      enrollmentRows,
      [], // Log message creation.
    ],
  },
  {
    route: "POST /student/create_ai_message",
    query: sessionPatientQuery,
    body: aiMessageBody,
    sql: [
      rolesRows,
      userIdRows, // Session ownership.
      [aiMessage],
      [], // Touch the chat.
      userIdRows,
      enrollmentRows,
      [], // Log AI message creation.
    ],
  },
  {
    route: "POST /student/enroll_student",
    name: "creates student enrollment and its first interaction",
    query: enrollQuery,
    sql: [
      userIdRows,
      [{ simulation_group_id: groupId }],
      enrollmentRows,
      [{ persona_id: personaId }],
      [], // Insert the persona's interaction via Promise.all.
    ],
    status: 201,
  },
  {
    route: "GET /session/messages",
    query: sessionQuery,
    sql: [[studentMessage, aiMessage]],
  },
  {
    route: "POST /student/update_persona_score",
    name: "updates the score for a positive LLM verdict",
    query: scoreQuery,
    sql: [
      rolesRows,
      enrollmentRows, // Verify enrollment.
      userIdRows,
      [{ student_interaction_id: interactionId, persona_score: 0 }],
      [], // Write the new score.
    ],
  },
  {
    route: "GET /student/get_notes",
    query: sessionQuery,
    sql: [rolesRows, userIdRows, [{ notes }]],
  },
  {
    route: "GET /student/patient_voice_id",
    query: { patient_id: personaId },
    sql: [[{ voice_id: "Joanna" }]],
  },
  {
    route: "PUT /student/update_notes",
    query: sessionQuery,
    body: { notes },
    sql: [rolesRows, userIdRows, [{ ...chat, notes, last_accessed: sentAt }]],
  },
  {
    route: "GET /student/get_completion_status",
    query: completionQuery,
    sql: [
      userIdRows,
      [{ student_interaction_id: interactionId, is_completed: true, persona_name: "Morgan Lee" }],
    ],
  },
  {
    route: "GET /student/patient_context",
    query: patientQuery,
    sql: [
      rolesRows,
      enrollmentRows, // Verify enrollment.
      [{ system_prompt: "Role-play a patient in a medication interview." }],
      [{
        persona_name: "Morgan Lee",
        persona_age: 46,
        persona_prompt: "You sometimes miss medication when your work shifts change.",
        voice_persona_prompt: "Speak conversationally and answer one question at a time.",
        llm_completion: true,
      }],
    ],
  },
  {
    route: "GET /student/voice_enabled",
    query: groupQuery,
    sql: [[{ admin_voice_enabled: true, instructor_voice_enabled: true }]],
  },
  {
    route: "GET /student/get_debrief",
    name: "returns the completed debrief on the first fetch",
    query: sessionQuery,
    sql: [
      userIdRows,
      [{ chat_id: chatId }],
      [{
        status: "concluded",
        dtp_submission: dtpEntries,
        recommendation_submission: recommendationEntries,
      }],
      [{ generated_text: JSON.stringify({ overall_score: 85, summary: "Identified a barrier to adherence." }) }],
    ],
  },
  {
    route: "POST /student/conclude_interaction",
    name: "concludes a full assessment with structured submissions and triggers debrief",
    query: sessionPatientQuery,
    body: {
      recommendation,
      dtpSubmission: { entries: dtpEntries },
      recommendationSubmission: { entries: recommendationEntries },
    },
    sql: [
      [{ count: 1 }], // Assigned DTPs.
      [{ count: 1 }], // Assigned recommendations.
      [{ count: 2 }], // Assigned questions.
      [concludedChat],
      [], // Mark the student interaction complete.
      userIdRows,
      enrollmentRows,
      [], // Log chat conclusion.
    ],
    // The local harness supplies TEXT_GEN_FUNCTION_NAME; this is the async invocation receipt.
    sdk: [{ command: "InvokeCommand", result: { StatusCode: 202 } }],
    // Phase 4 adds the eligible-chat enqueue and a second async invocation, after the unchanged debrief.
    get intentionalChange() {
      return {
        sql: [...this.sql, [{ chat_id: chatId }]],
        appendedQueries: [[
          `INSERT INTO conversation_analytics_jobs (chat_id, status)
           SELECT c.chat_id, 'pending' FROM chats c
           JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
           JOIN enrollments e ON e.enrollment_id = si.enrollment_id
           JOIN users u ON u.user_id = e.user_id
           JOIN simulation_groups g ON g.simulation_group_id = e.simulation_group_id
           WHERE c.chat_id = $1 AND c.status = 'concluded' AND u.user_email = $2
             AND e.enrollment_type = 'student' AND g.analytics_enabled
           ON CONFLICT (chat_id) DO UPDATE SET status = 'pending', last_error = NULL, updated_at = clock_timestamp()
           WHERE conversation_analytics_jobs.attempts < 3 AND
             ((conversation_analytics_jobs.status = 'failed' AND
               COALESCE(conversation_analytics_jobs.last_error, '') NOT LIKE 'Permanent: %') OR
              (conversation_analytics_jobs.status IN ('pending', 'processing') AND
               conversation_analytics_jobs.updated_at < clock_timestamp() - interval '6 minutes'))
           RETURNING chat_id;`.replace(/\s+/g, " "),
          [chatId, "learner@example.test"],
        ]],
        extraSdk: [{ command: "InvokeCommand", result: { StatusCode: 202 } }],
        appendedCalls: [{
          module: "lambda", command: "InvokeCommand", input: {
            FunctionName: "test-text-gen", InvocationType: "Event",
            Payload: JSON.stringify({ conversationAnalytics: true, chat_id: chatId }),
          },
        }],
      };
    },
  },
  {
    route: "GET /student/persona_media",
    query: { persona_id: personaId },
    sql: [[{
      media_id: "80000000-0000-4000-8000-000000000001",
      persona_id: personaId,
      media_type: "image",
      url: "https://media.example.test/medication-label.png",
      title: "Medication label",
      description: "Label for the medication discussed in the interview.",
      created_at: startedAt,
    }]],
  },
  {
    route: "POST /student/debrief_feedback",
    body: { ...chatBodyIds, is_helpful: false, comment: "I wanted a more specific example." },
    sql: [userIdRows, [{ feedback_id: "90000000-0000-4000-8000-000000000001" }]],
  },
  {
    route: "POST /student/issue_report",
    body: { ...chatBodyIds, issue_categories: ["technical"], details: "The audio stopped during the conversation." },
    sql: [userIdRows, [{ report_id: "a0000000-0000-4000-8000-000000000001" }]],
  },
  {
    route: "GET /student/me",
    query: null,
    sql: [[profile]],
  },
  {
    route: "GET /student/group_patient_stats",
    query: groupQuery,
    sql: [
      userIdRows,
      [{
        persona_id: personaId,
        attempt_count: 2,
        best_coverage: "85.00",
        has_active_chat: true,
        last_chat_accessed: endedAt,
      }],
    ],
  },
  // Exercise the preflight mismatch guard for every route, including routes that do not consume the email fields.
  ...[
    ["POST /student/create_user", "user_email", registrationQuery],
    ["GET /student/get_user_roles", "user_email"],
    ["GET /student/get_name", "user_email"],
    ["GET /student/simulation_group", "email"],
    ["GET /student/simulation_group_page", "email", groupQuery],
    ["GET /student/patient", "email", patientQuery],
    ["POST /student/create_session", "email", createSessionQuery],
    ["DELETE /student/delete_session", "email", sessionPatientQuery],
    ["GET /student/get_messages", "email", sessionQuery],
    ["POST /student/create_message", "email", sessionPatientQuery, studentMessageBody],
    ["POST /student/create_ai_message", "email", sessionPatientQuery, aiMessageBody],
    ["POST /student/enroll_student", "student_email", enrollQuery],
    ["GET /session/messages", "email", sessionQuery],
    ["POST /student/update_persona_score", "student_email", scoreQuery],
    ["GET /student/get_notes", "email", sessionQuery],
    ["GET /student/patient_voice_id", "email"],
    ["PUT /student/update_notes", "email", sessionQuery, { notes }],
    ["GET /student/get_completion_status", "student_email", completionQuery],
    ["GET /student/patient_context", "email", patientQuery],
    ["GET /student/voice_enabled", "email", groupQuery],
    ["GET /student/get_debrief", "email", sessionQuery],
    ["POST /student/conclude_interaction", "email", sessionPatientQuery],
    ["GET /student/persona_media", "email"],
    ["POST /student/debrief_feedback", "email"],
    ["POST /student/issue_report", "email"],
    ["GET /student/me", "email"],
    ["GET /student/group_patient_stats", "email", groupQuery],
  ].map(([route, field, query, body]) => ({
    route,
    name: `rejects a mismatched ${field}`,
    query: { ...query, [field]: otherEmail },
    body,
    sql: [],
    status: 401,
    kind: "denial",
    happy: false,
  })),
  // These reach route-local checks after passing the preflight mismatch guard.
  ...[
    ["DELETE /student/delete_session", sessionPatientQuery],
    ["GET /student/get_messages", sessionQuery],
    ["POST /student/create_message", sessionPatientQuery, studentMessageBody],
    ["POST /student/create_ai_message", sessionPatientQuery, aiMessageBody],
    ["GET /student/get_notes", sessionQuery],
    ["PUT /student/update_notes", sessionQuery, { notes }],
  ].map(([route, query, body]) => ({
    route,
    name: "forbids access to a chat the student does not own",
    query,
    body,
    sql: [rolesRows, []],
    status: 403,
    kind: "denial",
    happy: false,
  })),
  ...[
    ["POST /student/update_persona_score", scoreQuery],
    ["GET /student/patient_context", patientQuery],
  ].map(([route, query]) => ({
    route,
    name: "forbids access without group enrollment",
    query,
    sql: [rolesRows, []],
    status: 403,
    kind: "denial",
    happy: false,
  })),
  {
    route: "GET /student/get_debrief",
    name: "forbids access to another student's debrief",
    query: sessionQuery,
    sql: [userIdRows, []],
    status: 403,
    kind: "denial",
    happy: false,
  },
  ...[
    { route: "POST /student/create_user", name: "requires query parameters" },
    { route: "GET /student/get_user_roles", name: "requires an email", authorizer: missingEmail },
    { route: "GET /student/get_name", name: "requires an email", authorizer: missingEmail },
    { route: "GET /student/simulation_group", name: "requires an email", authorizer: missingEmail, rawBody: true },
    { route: "GET /student/simulation_group_page", name: "requires simulation_group_id", query: {}, rawBody: true },
    { route: "GET /student/patient", name: "requires patient_id", query: groupQuery },
    { route: "POST /student/create_session", name: "requires session_name", query: patientQuery },
    { route: "DELETE /student/delete_session", name: "requires session_id", query: patientQuery },
    { route: "GET /student/get_messages", name: "requires session_id", query: {} },
    { route: "POST /student/create_message", name: "requires a request body", query: sessionPatientQuery },
    { route: "POST /student/create_ai_message", name: "requires a request body", query: sessionPatientQuery },
    { route: "POST /student/enroll_student", name: "requires group_access_code", query: { student_email: email } },
    { route: "GET /session/messages", name: "requires session_id", query: {} },
    {
      route: "POST /student/update_persona_score",
      name: "requires llm_verdict",
      query: { ...patientQuery, student_email: email },
    },
    { route: "GET /student/get_notes", name: "requires session_id", query: {} },
    { route: "GET /student/patient_voice_id", name: "requires patient_id", query: {} },
    { route: "PUT /student/update_notes", name: "requires a request body", query: sessionQuery },
    {
      route: "GET /student/get_completion_status",
      name: "requires an explicit student_email even with an authorizer email",
      query: groupQuery,
    },
    { route: "GET /student/patient_context", name: "requires patient_id", query: groupQuery },
    { route: "GET /student/voice_enabled", name: "requires simulation_group_id", query: {} },
    { route: "GET /student/get_debrief", name: "requires session_id", query: {} },
    { route: "POST /student/conclude_interaction", name: "requires patient_id", query: { ...sessionQuery, ...groupQuery } },
    { route: "GET /student/persona_media", name: "requires persona_id", query: {} },
    { route: "POST /student/debrief_feedback", name: "requires a helpfulness value", body: chatBodyIds },
    { route: "POST /student/issue_report", name: "requires issue_categories", body: chatBodyIds },
    { route: "GET /student/me", name: "requires the authorizer email", authorizer: missingEmail },
    { route: "GET /student/group_patient_stats", name: "requires simulation_group_id", query: {} },
  ].map((testCase) => ({ ...testCase, sql: [], status: 400, kind: "missing-param", happy: false })),
  ...[
    {
      route: "POST /student/create_user",
      name: "updates an existing user",
      query: registrationQuery,
      sql: [[profile], [{ ...profile, username: "learner", last_sign_in: startedAt }]],
      status: 200,
    },
    { route: "GET /student/get_user_roles", name: "returns not found for an unknown user", sql: [[]], status: 404 },
    { route: "GET /student/get_name", name: "returns not found for an unknown user", sql: [[]], status: 404 },
    {
      route: "GET /student/simulation_group",
      name: "returns not found for an unknown user with a disallowed origin",
      query: { email },
      origin: "https://untrusted.example.invalid",
      sql: [[]],
      status: 404,
    },
    {
      route: "GET /student/simulation_group_page",
      name: "returns not found for an unknown student",
      query: groupQuery,
      sql: [[]],
      status: 404,
    },
    {
      route: "GET /student/patient",
      name: "returns not found when the student has no interaction",
      query: patientQuery,
      sql: [userIdRows, []],
      status: 404,
    },
    {
      route: "POST /student/create_session",
      name: "returns not found when the student has no interaction",
      query: createSessionQuery,
      sql: [userIdRows, []],
      status: 404,
    },
    {
      route: "DELETE /student/delete_session",
      name: "returns not found if the chat is gone by deletion time",
      query: sessionPatientQuery,
      sql: [rolesRows, userIdRows, userIdRows, [], []],
      status: 404,
    },
    {
      route: "GET /student/get_messages",
      name: "lets an admin read an empty chat in their organization",
      query: sessionQuery,
      sql: [[{ roles: ["admin"] }], []],
      intentionalChange: {
        sql: [[], [{ roles: ["admin"] }], [{}], []],
        rewriteSql: ([role, messages]) => [
          ownerTrace,
          role,
          { text: "SELECT 1 FROM chats c JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id JOIN enrollments e ON e.enrollment_id = si.enrollment_id JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id JOIN simulation_groups sg ON sg.simulation_group_id = e.simulation_group_id JOIN users u ON u.organization_id = sg.organization_id WHERE c.chat_id = $1 AND u.user_email = $2;", params: [chatId, email], helpers: [] },
          messages,
        ],
      },
      status: 200,
    },
    {
      route: "POST /student/create_message",
      name: "rejects messages at the configured limit after checking ownership",
      query: sessionPatientQuery,
      body: studentMessageBody,
      sql: [rolesRows, userIdRows, [{ max_messages_per_chat: 20 }], [{ count: 20 }]],
      status: 403,
    },
    {
      route: "POST /student/create_ai_message",
      name: "rejects malformed JSON before checking ownership",
      query: sessionPatientQuery,
      requestBody: "{",
      sql: [],
      status: 400,
    },
    {
      route: "POST /student/enroll_student",
      name: "returns not found for an unknown access code",
      query: enrollQuery,
      sql: [userIdRows, []],
      status: 404,
    },
    {
      route: "GET /session/messages",
      name: "returns a route error when message retrieval fails",
      query: sessionQuery,
      sql: [{ reject: "Message lookup failed" }],
      status: 500,
    },
    {
      route: "POST /student/update_persona_score",
      name: "preserves a perfect score after a negative verdict",
      query: { ...scoreQuery, llm_verdict: "false" },
      sql: [rolesRows, enrollmentRows, userIdRows, [{ student_interaction_id: interactionId, persona_score: 100 }]],
      status: 200,
    },
    {
      route: "GET /student/get_notes",
      name: "returns not found if the chat disappears after the ownership check",
      query: sessionQuery,
      sql: [rolesRows, userIdRows, []],
      status: 404,
    },
    {
      route: "GET /student/patient_voice_id",
      name: "returns not found for an unknown patient",
      query: { patient_id: personaId },
      sql: [[]],
      status: 404,
    },
    {
      route: "PUT /student/update_notes",
      name: "returns not found if the chat disappears before the update",
      query: sessionQuery,
      body: { notes },
      sql: [rolesRows, userIdRows, []],
      status: 404,
    },
    {
      route: "GET /student/get_completion_status",
      name: "returns not found for an unknown student",
      query: completionQuery,
      sql: [[]],
      status: 404,
    },
    {
      route: "GET /student/patient_context",
      name: "returns not found when the persona context is missing",
      query: patientQuery,
      sql: [rolesRows, enrollmentRows, [{ system_prompt: "Role-play a patient." }], []],
      status: 404,
    },
    {
      route: "GET /student/voice_enabled",
      name: "returns not found for an unknown group",
      query: groupQuery,
      sql: [[]],
      status: 404,
    },
    {
      route: "GET /student/get_debrief",
      name: "returns the not-concluded status for an active chat without polling",
      query: sessionQuery,
      sql: [userIdRows, [{ chat_id: chatId }], [{ status: "active" }]],
      status: 200,
    },
    {
      route: "POST /student/conclude_interaction",
      name: "requires a nonblank recommendation for a full assessment",
      query: sessionPatientQuery,
      body: { recommendation: " " },
      sql: [[{ count: 1 }], [{ count: 1 }], [{ count: 2 }]],
      status: 400,
    },
    {
      route: "GET /student/persona_media",
      name: "returns a route error when media retrieval fails",
      query: { persona_id: personaId },
      sql: [{ reject: "Persona media lookup failed" }],
      status: 500,
    },
    {
      route: "POST /student/debrief_feedback",
      name: "rejects a nonboolean helpfulness value",
      body: { ...chatBodyIds, is_helpful: "false" },
      sql: [],
      status: 400,
    },
    {
      route: "POST /student/issue_report",
      name: "rejects an empty issue category list",
      body: { ...chatBodyIds, issue_categories: [] },
      sql: [],
      status: 400,
    },
    {
      route: "GET /student/me",
      name: "persists the admin role for a Cognito admin",
      authorizer: { cognitoGroups: JSON.stringify(["admin"]) },
      sql: [[profile], [{ ...profile, roles: ["student", "admin"] }]],
      status: 200,
    },
    {
      route: "GET /student/group_patient_stats",
      name: "returns not found for an unknown student",
      query: groupQuery,
      sql: [[]],
      status: 404,
    },
    { route: "GET /student/unknown", name: "rejects an unsupported route", sql: [], status: 400 },
  ].map((testCase) => ({ ...testCase, kind: "secondary", happy: false })),
  {
    route: "GET /student/persona_media",
    name: "denies an admin without enrollment or matching group organization",
    query: { persona_id: personaId },
    sql: [[{ persona_id: personaId, media_type: "image" }]],
    happy: false,
    intentionalChange: {
      sql: [personaRows, [], [{ roles: ["admin"] }], []],
      rewriteSql: () => [
        personaTrace(null), enrollmentTrace, roleTrace,
        queryTrace(`SELECT 1 FROM simulation_groups sg JOIN users u ON u.organization_id = sg.organization_id
          WHERE sg.simulation_group_id = $1 AND u.user_email = $2;`, [groupId, email]),
      ],
      statusCode: 403,
      body: { error: "Forbidden" },
    },
  },
].map((entry) => {
  if (!entry.sql?.length) return entry;
  if (entry.route === "GET /student/persona_media" && entry.intentionalChange) return entry;
  const { route, sql } = entry;
  const changed = (sql, rewriteSql, other = {}) => ({ ...entry, intentionalChange: { sql, rewriteSql, ...other } });
  const forbidden = { statusCode: 403, body: { error: "Forbidden" } };
  if (["GET /student/simulation_group_page", "GET /student/get_completion_status", "GET /student/group_patient_stats",
    "GET /student/voice_enabled"].includes(route)) {
    if (!sql[0].length) return changed([[], rolesRows], () => [enrollmentTrace, roleTrace], forbidden);
    return changed([enrollmentRows, ...sql], (queries) => [enrollmentTrace, ...queries.map((query) => {
      if (route === "GET /student/group_patient_stats" && query.text.includes("GROUP BY si.persona_id")) {
        query.text = query.text.replace('LEFT JOIN "chats"', 'JOIN "personas" p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id LEFT JOIN "chats"');
      }
      if (route === "GET /student/get_completion_status" && query.text.includes("si.is_completed")) {
        query.text = query.text.replace('JOIN "personas" p ON si.persona_id = p.persona_id JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id',
          'JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id JOIN "personas" p ON si.persona_id = p.persona_id AND p.simulation_group_id = e.simulation_group_id');
      }
      return query;
    })]);
  }
  if (["GET /student/patient", "POST /student/create_session", "GET /student/patient_voice_id", "GET /student/persona_media",
    "GET /student/patient_context", "POST /student/update_persona_score"].includes(route)) {
    const persona = personaTrace(entry.query?.simulation_group_id ?? null);
    if (route === "GET /student/patient_voice_id" && !sql[0].length) {
      return changed([[]], () => [persona], forbidden);
    }
    const legacyGuard = sql[0] === rolesRows;
    if (legacyGuard && !sql[1].length) {
      return changed([personaRows, [], rolesRows], () => [persona, enrollmentTrace, roleTrace]);
    }
    const previous = entry.intentionalChange;
    return changed([personaRows, enrollmentRows, ...(previous?.sql ?? sql).slice(legacyGuard ? 2 : 0)], (trace) => {
      const queries = (previous?.rewriteSql ?? ((queries) => queries))(trace).slice(legacyGuard ? 2 : 0);
      if (route === "GET /student/patient_context") {
        queries[1].text += " AND simulation_group_id = $2";
        queries[1].params.push(groupId);
      }
      return [persona, enrollmentTrace, ...queries];
    });
  }
  if (route === "GET /student/get_debrief") {
    return sql[1].length
      ? changed([userIdRows, ...sql.slice(2)], (trace) => [ownerTrace, ...trace.slice(2)])
      : changed([[], rolesRows], () => [ownerTrace, roleTrace]);
  }
  if (route === "GET /session/messages") {
    return changed([userIdRows, ...sql], (trace) => [ownerTrace, ...trace]);
  }
  if (["POST /student/debrief_feedback", "POST /student/issue_report"].includes(route)) {
    return changed([userIdRows, sessionContextRows, ...sql], (trace) => [ownerTrace, sessionContextTrace, ...trace]);
  }
  if (route === "POST /student/conclude_interaction") {
    const previous = entry.intentionalChange;
    if (!previous) return changed([userIdRows, sessionContextRows, ...sql], (trace) => [ownerTrace, sessionContextTrace, ...trace]);
    const [enqueue, params] = previous.appendedQueries[0];
    return changed([userIdRows, sessionContextRows, ...sql.slice(0, 5), sql[7], [{ chat_id: chatId }]], (trace) => {
      const update = trace[3];
      update.text = update.text.replace('UPDATE "chats"', 'UPDATE "chats" c').replace(
        "WHERE chat_id = $4 RETURNING *;",
        `FROM "student_interactions" si JOIN "enrollments" e ON e.enrollment_id = si.enrollment_id
         JOIN "personas" p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
         WHERE c.chat_id = $4 AND c.student_interaction_id = si.student_interaction_id
         AND si.student_interaction_id = $5 AND e.enrollment_id = $6 AND e.simulation_group_id = $7 AND p.persona_id = $8
         RETURNING c.*;`.replace(/\s+/g, " "),
      );
      update.params.push(interactionId, enrollmentId, groupId, personaId);
      trace[4].text = trace[4].text.replace(" = $1;", " = $1 AND enrollment_id = $2 AND persona_id = $3;");
      trace[4].params.push(enrollmentId, personaId);
      return [ownerTrace, sessionContextTrace, ...trace.slice(0, 5), trace[7]];
    }, {
      appendedQueries: [[enqueue.replace(" JOIN users u ON u.user_id = e.user_id", "").replace("AND u.user_email = $2",
        "AND si.student_interaction_id = $2 AND si.persona_id = $3 AND e.enrollment_id = $4 AND g.simulation_group_id = $5"),
      [params[0], interactionId, personaId, enrollmentId, groupId]]],
      extraSdk: previous.extraSdk, appendedCalls: previous.appendedCalls,
      rewriteSdk: (calls) => calls.map((call) => {
        if (call.module !== "lambda" || call.command !== "InvokeCommand") return call;
        const { headers, requestContext, ...payload } = JSON.parse(call.input.Payload);
        return { ...call, input: { ...call.input, Payload: JSON.stringify(payload) } };
      }),
    });
  }
  // Frozen routes consulted roles before ownership. Live routes consult roles only on denial.
  if (sql[0] !== rolesRows || sql.length < 2) return entry;
  const [role, owner, ...rest] = sql;
  if (!owner.length) return changed([owner, role], () => [ownerTrace, roleTrace]);
  const hasContext = ["POST /student/create_message", "POST /student/create_ai_message", "DELETE /student/delete_session"].includes(route);
  if (route === "DELETE /student/delete_session") {
    return changed([owner, sessionContextRows, rest[2], ...(rest[2].length ? [rest[1], rest[4]] : [])], (trace) => {
      const [, , , touch, deletion, , log] = trace;
      deletion.text = deletion.text.replace("WHERE chat_id = $1", "WHERE chat_id = $1 AND student_interaction_id = $2");
      deletion.params.push(interactionId);
      touch.text = touch.text.replace(/\( SELECT .+\);$/, "$1;");
      touch.params = [interactionId];
      if (log) {
        log.text = log.text.replace(") VALUES ( uuid_generate_v4(), $1, $2, $3, $4, CURRENT_TIMESTAMP, 'session deletion' );",
          ") SELECT uuid_generate_v4(), u.user_id, $1, $2, $3, CURRENT_TIMESTAMP, 'session deletion' FROM \"users\" u WHERE u.user_id = $4 AND u.user_email = $5;");
        log.params = [groupId, personaId, enrollmentId, userId, email];
      }
      return [ownerTrace, sessionContextTrace, deletion, ...(rest[2].length ? [touch, log] : [])];
    });
  }
  return changed([owner, ...(hasContext ? [sessionContextRows] : []), ...rest],
    ([, , ...trace]) => [ownerTrace, ...(hasContext ? [sessionContextTrace] : []), ...trace]);
});
