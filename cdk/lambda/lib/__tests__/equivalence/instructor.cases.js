"use strict";

const { insertNullColumns, addViewColumns, personaColumns, groupColumns } = require("./modelRewrites");

const groupId = "10000000-0000-4000-8000-000000000001";
const personaId = "10000000-0000-4000-8000-000000000002";
const instructorId = "10000000-0000-4000-8000-000000000003";
const studentId = "10000000-0000-4000-8000-000000000004";
const enrollmentId = "10000000-0000-4000-8000-000000000005";
const interactionId = "10000000-0000-4000-8000-000000000006";
const chatId = "10000000-0000-4000-8000-000000000007";
const orgId = "10000000-0000-4000-8000-000000000008";
const questionId = "10000000-0000-4000-8000-000000000009";
const groupQuestionId = "10000000-0000-4000-8000-000000000010";
const mediaId = "10000000-0000-4000-8000-000000000011";
const dtpId = "10000000-0000-4000-8000-000000000012";
const groupDtpId = "10000000-0000-4000-8000-000000000013";
const recommendationId = "10000000-0000-4000-8000-000000000014";
const groupRecommendationId = "10000000-0000-4000-8000-000000000015";
const historyId = "10000000-0000-4000-8000-000000000016";

const instructorEmail = "learner@example.test";
const student = {
  user_id: studentId,
  user_email: "student@example.test",
  username: "sam",
  first_name: "Sam",
  last_name: "Lee",
};
const timestamp = "2026-04-15T10:00:00.000Z";
const groupQuery = { simulation_group_id: groupId };
const personaQuery = { persona_id: personaId };
const groupPersonaQuery = { ...groupQuery, ...personaQuery };
const orgQuery = { organization_id: orgId };
const instructorLookup = [{ user_id: instructorId }];
const studentLookup = [{ user_id: studentId }];
const authorized = [{ "?column?": 1 }];
const editGroupOwnershipQuery = [
  "SELECT 1 FROM users u WHERE u.user_email = $1 AND ( EXISTS ( SELECT 1 FROM simulation_groups sg WHERE sg.simulation_group_id = $2 AND sg.created_by = u.user_id ) OR EXISTS ( SELECT 1 FROM group_instructors gi WHERE gi.simulation_group_id = $3 AND gi.user_id = u.user_id ) OR EXISTS ( SELECT 1 FROM enrollments e WHERE e.simulation_group_id = $4 AND e.user_id = u.user_id AND e.enrollment_type = 'instructor' ) );",
  [instructorEmail, groupId, groupId, groupId],
];
// Math.random is pinned to 0.5 by the harness, so every generated character is "S".
const ACCESS_CODE_UPDATE = [
  'UPDATE "simulation_groups" SET group_access_code = $1 WHERE simulation_group_id = $2 RETURNING *;',
  ["SSSS-SSSS-SSSS-SSSS", groupId],
];
const editPersonaMembershipQuery = [
  'SELECT persona_prompt, voice_persona_prompt, voice_module_key, voice_model_key FROM "personas" WHERE persona_id = $1 AND simulation_group_id = $2;',
  [personaId, groupId],
];

const groupBody = {
  group_name: "Medication review workshop",
  group_description: "Practice a patient medication review.",
  group_student_access: true,
};
const group = {
  ...groupQuery,
  ...groupBody,
  created_by: instructorId,
  group_access_code: "ABCD-EFGH-IJKL-MNOP",
};
const patientBody = {
  persona_name: "Morgan Chen",
  persona_age: 63,
  persona_gender: "female",
  persona_prompt: "You are Morgan, here for a routine medication review.",
  voice_persona_prompt: "Speak calmly and pause between answers.",
};
const patient = {
  ...personaQuery,
  ...patientBody,
  voice_id: "tiffany",
  voice_enabled: true,
  llm_completion: false,
};
const patientNumber = { ...personaQuery, persona_name: patient.persona_name, persona_number: 1 };
const message = {
  message_content: "How do you take your medication at home?",
  sender_type: "student",
  sent_at: timestamp,
};
const questionBody = {
  title: "Medication adherence",
  question_text: "How many doses did you miss last week?",
  evaluation_criteria: "Ask about missed doses in a specific timeframe.",
  is_mandatory: true,
  tags: ["adherence"],
};
const question = {
  question_id: questionId,
  ...orgQuery,
  ...questionBody,
};
const dtpBody = {
  title: "Missed doses",
  expected_dtp_text: "Inconsistent use of the prescribed medication.",
  is_required: true,
  tags: ["adherence"],
};
const dtp = { dtp_id: dtpId, ...orgQuery, ...dtpBody };
const recommendationBody = {
  title: "Use a pill organizer",
  recommendation_text: "Discuss using a weekly pill organizer.",
  rationale: "Support consistent use of the prescribed medication.",
  tags: ["adherence"],
};
const recommendation = { recommendation_id: recommendationId, ...orgQuery, ...recommendationBody };
const questionAssignment = {
  group_question_id: groupQuestionId,
  question_id: questionId,
  ...groupPersonaQuery,
  order: 0,
  added_by: instructorId,
  added_at: timestamp,
};
const dtpAssignment = {
  group_dtp_id: groupDtpId,
  dtp_id: dtpId,
  ...groupPersonaQuery,
  sort_order: 0,
  added_by: instructorId,
  added_at: timestamp,
};
const recommendationAssignment = {
  group_recommendation_id: groupRecommendationId,
  recommendation_id: recommendationId,
  ...groupPersonaQuery,
  sort_order: 0,
  added_by: instructorId,
  added_at: timestamp,
};
const mediaBody = {
  title: "Medication list",
  description: "Current home medications.",
  media_type: "image",
  url: "https://example.test/medication-list.png",
};
const media = { media_id: mediaId, ...personaQuery, ...mediaBody, created_at: timestamp };
const file = {
  ...personaQuery,
  filename: "medication-list",
  filetype: "pdf",
  filepath: `${groupId}/${personaId}/documents/medication-list.pdf`,
  ingestion_status: "completed",
};
const debriefPrompt = "Summarize how the learner assessed adherence.";
const systemPrompt = "Keep the simulation focused on the medication review.";

const happyPaths = [
  {
    route: "GET /instructor/student_group",
    sql: [instructorLookup, [group]],
  },
  {
    route: "GET /instructor/groups",
    query: { email: instructorEmail },
    sql: [instructorLookup, [{ ...group, persona_count: 1, student_count: 1, instructor_count: 1 }]],
  },
  {
    route: "GET /instructor/analytics",
    query: { ...groupQuery, start_date: "2026-04-01", end_date: "2026-04-30" },
    sql: [
      [{ ...patientNumber, student_message_count: "4", ai_message_count: "4" }],
      [{ ...personaQuery, access_count: "2" }],
      [{ ...personaQuery, ai_score_percentage: "50.0", llm_completion: true }],
      [{ ...personaQuery, instructor_completion_percentage: "100.0" }],
    ],
  },
  {
    route: "PUT /instructor/update_metadata",
    query: { ...personaQuery, filename: file.filename, filetype: file.filetype },
    body: { metadata: "Medication list supplied at intake.", display_name: "Intake medications" },
    sql: [
      [{ ...file, metadata: null, display_name: null }],
      [{ ...file, metadata: "Medication list supplied at intake.", display_name: "Intake medications" }],
    ],
  },
  {
    route: "POST /instructor/create_patient",
    query: {
      ...groupQuery,
      persona_name: patient.persona_name,
      persona_number: "1",
      persona_age: "63",
      persona_gender: patient.persona_gender,
      voice_id: patient.voice_id,
    },
    body: {
      persona_prompt: patient.persona_prompt,
      voice_persona_prompt: patient.voice_persona_prompt,
    },
    sql: [[], [{ ...patient, ...groupQuery, persona_number: 1 }], [], [{ enrollment_id: enrollmentId }], []],
    status: 201,
    // Authorize the group first; omitted model and voice selections are stored as NULL.
    intentionalChange: {
      sql: [authorized, [], [{ ...patient, ...groupQuery, persona_number: 1 }], [], [{ enrollment_id: enrollmentId }], []],
      prependedQueries: [editGroupOwnershipQuery],
      rewriteSql: insertNullColumns("personas", personaColumns),
    },
  },
  {
    route: "PUT /instructor/reorder_patient",
    query: { ...personaQuery, persona_number: "2" },
    body: { persona_name: patient.persona_name },
    sql: [[], []],
  },
  {
    route: "PUT /instructor/edit_patient",
    query: groupPersonaQuery,
    body: { ...patientBody, voice_enabled: false, voice_id: "tiffany" },
    sql: [[], [], []],
    // Live route requires access to the supplied group and persona membership,
    // updates only within that group, and retains replaced prompts in history.
    intentionalChange: {
      sql: [authorized, [{ persona_prompt: "Old text prompt", voice_persona_prompt: "Old voice prompt" }],
        [], [{ persona_id: personaId }], [], [], []],
      queries: [
        editGroupOwnershipQuery,
        editPersonaMembershipQuery,
        ['SELECT * FROM "personas" WHERE simulation_group_id = $1 AND persona_name = $2 AND persona_id != $3;',
          [groupId, patientBody.persona_name, personaId]],
        ['UPDATE "personas" SET persona_name = $1, persona_age = $2, persona_gender = $3, persona_prompt = $4, voice_enabled = $5, voice_id = $6, voice_persona_prompt = $7 WHERE persona_id = $8 AND simulation_group_id = $9 RETURNING persona_id;',
          [patientBody.persona_name, patientBody.persona_age, patientBody.persona_gender, patientBody.persona_prompt,
            false, "tiffany", patientBody.voice_persona_prompt, personaId, groupId]],
        ...[["text", "Old text prompt"], ["voice", "Old voice prompt"]].map(([kind, content]) => [
          'INSERT INTO "persona_prompt_history" (persona_id, prompt_kind, prompt_content, modified_by) VALUES ( $1, $2, $3, (SELECT user_id FROM "users" WHERE user_email = $4) );',
          [personaId, kind, content, instructorEmail]]),
        ['INSERT INTO "user_engagement_log" ( log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type ) VALUES ( uuid_generate_v4(), (SELECT user_id FROM "users" WHERE user_email = $1), $2, $3, NULL, CURRENT_TIMESTAMP, \'instructor_edited_patient\' );',
          [instructorEmail, groupId, personaId]],
      ],
    },
  },
  {
    route: "PUT /instructor/prompt",
    query: groupQuery,
    body: { prompt: systemPrompt },
    sql: [authorized, [{ system_prompt: "Keep the conversation on topic." }], [{ ...group, system_prompt: systemPrompt }], []],
  },
  {
    route: "GET /instructor/view_students",
    query: groupQuery,
    sql: [[student]],
  },
  {
    route: "DELETE /instructor/delete_student",
    query: groupQuery,
    body: { user_email: student.user_email },
    sql: [
      studentLookup,
      [{ enrollment_id: enrollmentId, user_id: studentId, ...groupQuery, enrollment_type: "student" }],
      [],
    ],
  },
  {
    route: "GET /instructor/view_patients",
    query: groupQuery,
    sql: [[{ ...patient, has_dtps: true, has_recommendations: true, has_questions: true }]],
    // Instructors read each persona's model and voice selection only after group authorization.
    intentionalChange: {
      sql: [authorized, [{ ...patient, has_dtps: true, has_recommendations: true, has_questions: true }]],
      prependedQueries: [editGroupOwnershipQuery],
      rewriteSql: addViewColumns,
    },
  },
  {
    route: "DELETE /instructor/delete_patient",
    query: personaQuery,
    sql: [authorized, []],
  },
  {
    route: "GET /instructor/get_prompt",
    query: groupQuery,
    sql: [[{ system_prompt: systemPrompt }]],
  },
  {
    route: "GET /instructor/get_debrief_prompt",
    query: groupQuery,
    sql: [[{ debrief_prompt: debriefPrompt }]],
  },
  {
    route: "PUT /instructor/debrief_prompt",
    query: groupQuery,
    body: { prompt: debriefPrompt },
    sql: [
      [{ debrief_prompt: "Summarize the conversation." }],
      instructorLookup,
      [{ ...group, debrief_prompt: debriefPrompt }],
      [],
      [],
    ],
  },
  { route: "GET /instructor/get_default_debrief_prompt" },
  { route: "GET /instructor/get_default_system_prompt" },
  { route: "GET /instructor/get_default_persona_prompt" },
  {
    route: "GET /instructor/get_prompt_history",
    query: { ...groupQuery, type: "debrief" },
    sql: [[{
      id: historyId,
      text: debriefPrompt,
      saved_at: timestamp,
      modified_by_email: instructorEmail,
      modified_by_first_name: "Casey",
      modified_by_last_name: "Patel",
    }]],
  },
  {
    route: "GET /instructor/view_student_messages",
    query: { ...groupQuery, student_email: student.user_email },
    sql: [studentLookup, [message]],
  },
  {
    route: "PUT /instructor/generate_access_code",
    query: groupQuery,
    sql: [[group]],
    // Live route checks group ownership first. The frozen copy had no check, but GENRx2
    // routed this path to the admin Lambda, so neither version was reachable.
    intentionalChange: {
      sql: [authorized, [group]],
      queries: [editGroupOwnershipQuery, ACCESS_CODE_UPDATE],
    },
  },
  {
    route: "GET /instructor/get_access_code",
    query: groupQuery,
    sql: [authorized, [{ group_access_code: group.group_access_code }]],
  },
  {
    route: "GET /instructor/previous_prompts",
    query: groupQuery,
    sql: [[{ timestamp, previous_prompt: "Keep the conversation on topic." }]],
  },
  {
    route: "GET /instructor/student_patients_messages",
    query: { ...groupQuery, student_email: student.user_email },
    sql: [
      studentLookup,
      [patientNumber],
      [{
        chat_id: chatId,
        chat_name: "Medication review",
        notes: "Ask about missed doses.",
        status: "completed",
        dtp_submission: JSON.stringify([{ text: dtp.expected_dtp_text }]),
        recommendation_submission: [{ text: recommendation.recommendation_text }],
      }],
      [message],
    ],
  },
  {
    route: "GET /instructor/get_completion_status",
    query: { ...groupQuery, student_email: student.user_email },
    sql: [studentLookup, [{ student_interaction_id: interactionId, is_completed: true, persona_name: patient.persona_name }]],
  },
  {
    route: "PUT /instructor/toggle_completion",
    query: { student_interaction_id: interactionId },
    sql: [[{ is_completed: false }], []],
  },
  {
    route: "PUT /instructor/toggle_llm_completion",
    query: personaQuery,
    sql: [[{ llm_completion: false }], []],
  },
  {
    route: "GET /instructor/ingestion_status",
    query: groupPersonaQuery,
    sql: [[
      { filename: file.filename, filetype: file.filetype, filepath: file.filepath, ingestion_status: file.ingestion_status },
      { filename: "medication-list", filetype: "pdf", filepath: `${groupId}/${personaId}/info/medication-list.pdf`, ingestion_status: "pending" },
    ]],
  },
  {
    route: "POST /instructor/update_voice_settings",
    query: { ...groupQuery, instructor_voice_enabled: "false" },
    sql: [[{ ...group, instructor_voice_enabled: false }]],
  },
  {
    route: "POST /instructor/create_simulation_group",
    body: groupBody,
    sql: [instructorLookup, [group], []],
    status: 201,
    intentionalChange: {
      sql: [instructorLookup, [group], []],
      rewriteSql(queries) {
        const withModels = insertNullColumns("simulation_groups", groupColumns)(queries);
        withModels[1].text = withModels[1].text.replace("SELECT user_id", "SELECT user_id, organization_id");
        withModels[2].text = withModels[2].text.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`)
          .replace("simulation_group_id, group_name", "simulation_group_id, organization_id, group_name")
          .replace("uuid_generate_v4(), $2", "uuid_generate_v4(), $1, $2");
        withModels[2].params.unshift(null);
        return withModels;
      },
    },
  },
  {
    route: "GET /instructor/question_bank",
    query: orgQuery,
    sql: [authorized, [question]],
  },
  {
    route: "POST /instructor/question_bank",
    query: orgQuery,
    body: questionBody,
    sql: [instructorLookup, [{ ...question, created_by: instructorId, created_at: timestamp }]],
    status: 201,
  },
  {
    route: "PUT /instructor/question_bank",
    query: { question_id: questionId },
    body: { tags: ["adherence", "interview"], clinical_intent: "Identify adherence barriers." },
    sql: [[{ ...question, tags: ["adherence", "interview"], clinical_intent: "Identify adherence barriers." }]],
  },
  {
    route: "DELETE /instructor/question_bank",
    query: { question_id: questionId },
    sql: [[{ question_id: questionId }]],
  },
  {
    route: "GET /instructor/simulation_group_questions",
    query: groupPersonaQuery,
    sql: [[{ ...questionAssignment, title: question.title, question_text: question.question_text }]],
  },
  {
    route: "POST /instructor/simulation_group_questions",
    query: groupQuery,
    body: { persona_id: personaId, question_id: [questionId], weight_override: 2 },
    sql: [instructorLookup, [{ ...questionAssignment, weight_override: 2, max_score_override: null }]],
    status: 201,
  },
  {
    route: "DELETE /instructor/simulation_group_questions",
    query: { ...groupPersonaQuery, question_id: questionId },
    sql: [[{ group_question_id: groupQuestionId }]],
  },
  {
    route: "PUT /instructor/simulation_group_questions",
    query: { group_question_id: groupQuestionId },
    body: { order: 2, max_score_override: 5 },
    sql: [[{ group_question_id: groupQuestionId }], [{ ...questionAssignment, order: 2, max_score_override: 5 }]],
  },
  {
    route: "GET /instructor/question_interactions",
    query: { ...groupPersonaQuery, student_email: student.user_email },
    sql: [[{ ...groupPersonaQuery, question_id: questionId, student_id: studentId, chat_id: chatId, created_at: timestamp }]],
  },
  {
    route: "GET /instructor/key_question_coverage",
    query: groupQuery,
    sql: [[{ ...personaQuery, persona_name: patient.persona_name, avg_coverage: "75.0", students_debriefed: "1" }]],
  },
  {
    route: "GET /instructor/patient_key_question_analytics",
    query: groupPersonaQuery,
    sql: [[{ question_id: questionId, question_title: question.title, students_answered: "1" }]],
  },
  {
    route: "GET /instructor/student_progress",
    query: groupPersonaQuery,
    sql: [[{ user_id: studentId, student_name: "Sam Lee", is_completed: true, student_interaction_id: interactionId, chat_count: "1" }]],
  },
  {
    route: "GET /instructor/get_debrief",
    query: { ...groupQuery, session_id: chatId },
    sql: [
      [{ chat_id: chatId }],
      [{ generated_text: JSON.stringify({ summary: "The student asked about missed doses." }) }],
    ],
  },
  {
    route: "GET /instructor/persona_media",
    query: personaQuery,
    sql: [[media]],
  },
  {
    route: "POST /instructor/persona_media",
    query: personaQuery,
    body: mediaBody,
    sql: [[media]],
    status: 201,
  },
  {
    route: "PUT /instructor/persona_media",
    query: { media_id: mediaId },
    body: { ...mediaBody, title: "Updated medication list" },
    sql: [[{ ...media, title: "Updated medication list" }]],
  },
  {
    route: "DELETE /instructor/persona_media",
    query: { media_id: mediaId },
    sql: [[{ media_id: mediaId }]],
  },
  {
    route: "GET /instructor/completed_sessions",
    query: groupQuery,
    sql: [[{
      chat_id: chatId,
      chat_name: "Medication review",
      last_accessed: timestamp,
      first_name: student.first_name,
      last_name: student.last_name,
      ...personaQuery,
      persona_name: patient.persona_name,
    }]],
  },
  {
    route: "GET /instructor/simulation_group_dtps",
    query: groupPersonaQuery,
    sql: [[{ ...dtpAssignment, title: dtp.title, expected_dtp_text: dtp.expected_dtp_text }]],
  },
  {
    route: "POST /instructor/simulation_group_dtps",
    query: groupQuery,
    body: { persona_id: personaId, dtp_id: [dtpId] },
    sql: [instructorLookup, [{ max_order: -1 }], [dtpAssignment]],
    status: 201,
  },
  {
    route: "PUT /instructor/simulation_group_dtps",
    query: groupQuery,
    body: { order: [{ group_dtp_id: groupDtpId, sort_order: 2 }] },
    sql: [[{ ...dtpAssignment, sort_order: 2 }]],
  },
  {
    route: "DELETE /instructor/simulation_group_dtps",
    query: { group_dtp_id: groupDtpId },
    sql: [[{ group_dtp_id: groupDtpId }], []],
  },
  {
    route: "GET /instructor/simulation_group_recommendations",
    query: groupPersonaQuery,
    sql: [[{ ...recommendationAssignment, title: recommendation.title, recommendation_text: recommendation.recommendation_text }]],
  },
  {
    route: "POST /instructor/simulation_group_recommendations",
    query: groupQuery,
    body: { persona_id: personaId, recommendation_id: [recommendationId] },
    sql: [instructorLookup, [{ max_order: -1 }], [recommendationAssignment]],
    status: 201,
  },
  {
    route: "PUT /instructor/simulation_group_recommendations",
    query: groupQuery,
    body: { order: [{ group_recommendation_id: groupRecommendationId, sort_order: 2 }] },
    sql: [[{ ...recommendationAssignment, sort_order: 2 }]],
  },
  {
    route: "DELETE /instructor/simulation_group_recommendations",
    query: { group_recommendation_id: groupRecommendationId },
    sql: [[{ group_recommendation_id: groupRecommendationId }], []],
  },
  {
    route: "GET /instructor/dtp_bank",
    query: orgQuery,
    sql: [authorized, [dtp]],
  },
  {
    route: "POST /instructor/dtp_bank",
    query: orgQuery,
    body: dtpBody,
    sql: [instructorLookup, [{ ...dtp, created_by: instructorId, created_at: timestamp }]],
    status: 201,
  },
  {
    route: "PUT /instructor/dtp_bank",
    query: { dtp_id: dtpId },
    body: { is_required: false, evaluation_criteria: "Identify barriers to taking doses." },
    sql: [[{ ...dtp, is_required: false, evaluation_criteria: "Identify barriers to taking doses." }]],
  },
  {
    route: "DELETE /instructor/dtp_bank",
    query: { dtp_id: dtpId },
    sql: [[{ dtp_id: dtpId }]],
  },
  {
    route: "GET /instructor/recommendations_bank",
    query: orgQuery,
    sql: [authorized, [recommendation]],
  },
  {
    route: "POST /instructor/recommendations_bank",
    query: orgQuery,
    body: recommendationBody,
    sql: [instructorLookup, [{ ...recommendation, created_by: instructorId, created_at: timestamp }]],
    status: 201,
  },
  {
    route: "PUT /instructor/recommendations_bank",
    query: { recommendation_id: recommendationId },
    body: { rationale: "Make the weekly regimen easier to follow.", tags: [] },
    sql: [[{ ...recommendation, rationale: "Make the weekly regimen easier to follow.", tags: [] }]],
  },
  {
    route: "DELETE /instructor/recommendations_bank",
    query: { recommendation_id: recommendationId },
    sql: [[{ recommendation_id: recommendationId }]],
  },
  {
    route: "GET /instructor/dtp_coverage",
    query: groupQuery,
    sql: [[{ ...personaQuery, persona_name: patient.persona_name, avg_dtp_coverage: "100.0", students_debriefed: "1" }]],
  },
  {
    route: "GET /instructor/recommendation_coverage",
    query: groupQuery,
    sql: [[{ ...personaQuery, persona_name: patient.persona_name, avg_recommendation_coverage: "100.0", students_debriefed: "1" }]],
  },
  {
    route: "GET /instructor/patient_dtp_analytics",
    query: groupPersonaQuery,
    sql: [[{ dtp_id: dtpId, title: dtp.title, students_matched: "1" }]],
  },
  {
    route: "GET /instructor/patient_recommendation_analytics",
    query: groupPersonaQuery,
    sql: [[{ recommendation_id: recommendationId, title: recommendation.title, students_matched: "1" }]],
  },
];

const requests = new Map(happyPaths.map(({ route, query, body }) => [route, { route, query, body }]));
function variant(key, kind, name, status, overrides = {}) {
  const [method, resource] = key.split(" ");
  const request = requests.get(`${method} /instructor/${resource}`);
  if (!request) throw new Error(`Unknown instructor case route: ${key}`);
  return { ...request, kind, name, status, happy: false, ...overrides };
}

const roleDenials = [...requests.values()].map((request) => ({
  ...request,
  kind: "denial",
  name: "database role is not instructor or admin",
  status: 403,
  happy: false,
  roles: ["student"],
  authorizer: { cognitoGroups: JSON.stringify(["instructor"]) },
}));

// Unlike the query-email mismatch, these 401s occur after the database role gate.
const emptyEmailDenial = { authorizer: { email: "" }, skipRoleCheck: false };
const localDenials = [
  ["PUT prompt", "group ownership denied", 403, { sql: [[]] }],
  ["DELETE delete_patient", "persona ownership denied", 403, { sql: [[]] }],
  ["GET get_access_code", "group ownership denied", 403, { sql: [[]] }],
  ["GET question_bank", "organization membership denied", 403, { sql: [[]] }],
  ["GET dtp_bank", "organization membership denied", 403, { sql: [[]] }],
  ["GET recommendations_bank", "organization membership denied", 403, { sql: [[]] }],
  ["POST question_bank", "authorizer email is empty", 401, emptyEmailDenial],
  ["POST dtp_bank", "authorizer email is empty", 401, emptyEmailDenial],
  ["POST recommendations_bank", "authorizer email is empty", 401, emptyEmailDenial],
  // The legacy access check deliberately conceals out-of-group sessions with a 404.
  ["GET get_debrief", "session does not belong to group", 404, { sql: [[]] }],
].map(([key, name, status, overrides]) => variant(key, "denial", name, status, overrides));

const queryDenials = [
  ["GET student_group", "email"],
  ["GET groups", "email"],
  ["POST create_patient", "instructor_email"],
  ["PUT reorder_patient", "instructor_email"],
  ["PUT edit_patient", "instructor_email"],
  ["PUT prompt", "instructor_email"],
  ["PUT debrief_prompt", "instructor_email"],
  ["POST create_simulation_group", "instructor_email"],
].map(([key, param]) => {
  const denial = variant(key, "denial", `${param} query differs from authorizer email`, 401, {
    skipRoleCheck: true,
    origin: "https://disallowed.invalid",
  });
  denial.query = { ...denial.query, [param]: "other@example.test" };
  return denial;
});

const missingIdentity = [
  ["GET student_group", "no student group lookup email"],
  ["GET groups", "no instructor lookup email"],
].map(([key, name]) => variant(key, "missing-param", name, 400, {
  authorizer: { email: "" },
  query: null,
}));

const missingQuery = [
  ["GET analytics", "simulation_group_id"],
  ["PUT update_metadata", "filetype"],
  ["POST create_patient", "persona_age"],
  ["PUT reorder_patient", "persona_number"],
  ["PUT edit_patient", "persona_id"],
  ["PUT prompt", "simulation_group_id"],
  ["GET view_students", "simulation_group_id"],
  ["DELETE delete_student", "simulation_group_id"],
  ["GET view_patients", "simulation_group_id"],
  ["DELETE delete_patient", "persona_id"],
  ["GET get_prompt", "simulation_group_id", { rawBody: true }],
  ["GET get_debrief_prompt", "simulation_group_id"],
  ["PUT debrief_prompt", "simulation_group_id"],
  ["GET get_prompt_history", "type"],
  ["GET view_student_messages", "student_email"],
  ["PUT generate_access_code", "simulation_group_id"],
  ["GET get_access_code", "simulation_group_id"],
  ["GET previous_prompts", "simulation_group_id"],
  ["GET student_patients_messages", "student_email"],
  ["GET get_completion_status", "student_email"],
  ["PUT toggle_completion", "student_interaction_id"],
  ["PUT toggle_llm_completion", "persona_id"],
  ["GET ingestion_status", "persona_id"],
  ["POST update_voice_settings", "instructor_voice_enabled"],
  ["GET question_bank", "organization_id"],
  ["POST question_bank", "organization_id"],
  ["PUT question_bank", "question_id"],
  ["DELETE question_bank", "question_id"],
  ["GET simulation_group_questions", "simulation_group_id"],
  ["POST simulation_group_questions", "simulation_group_id"],
  ["DELETE simulation_group_questions", "question_id"],
  ["PUT simulation_group_questions", "group_question_id"],
  ["GET question_interactions", "simulation_group_id"],
  ["GET key_question_coverage", "simulation_group_id"],
  ["GET patient_key_question_analytics", "persona_id"],
  ["GET student_progress", "persona_id"],
  ["GET get_debrief", "session_id"],
  ["GET persona_media", "persona_id"],
  ["POST persona_media", "persona_id"],
  ["PUT persona_media", "media_id"],
  ["DELETE persona_media", "media_id"],
  ["GET completed_sessions", "simulation_group_id"],
  ["GET simulation_group_dtps", "simulation_group_id"],
  ["POST simulation_group_dtps", "simulation_group_id"],
  ["PUT simulation_group_dtps", "simulation_group_id"],
  ["DELETE simulation_group_dtps", "group_dtp_id"],
  ["GET simulation_group_recommendations", "simulation_group_id"],
  ["POST simulation_group_recommendations", "simulation_group_id"],
  ["PUT simulation_group_recommendations", "simulation_group_id"],
  ["DELETE simulation_group_recommendations", "group_recommendation_id"],
  ["GET dtp_bank", "organization_id"],
  ["POST dtp_bank", "organization_id"],
  ["PUT dtp_bank", "dtp_id"],
  ["DELETE dtp_bank", "dtp_id"],
  ["GET recommendations_bank", "organization_id"],
  ["POST recommendations_bank", "organization_id"],
  ["PUT recommendations_bank", "recommendation_id"],
  ["DELETE recommendations_bank", "recommendation_id"],
  ["GET dtp_coverage", "simulation_group_id"],
  ["GET recommendation_coverage", "simulation_group_id"],
  ["GET patient_dtp_analytics", "persona_id"],
  ["GET patient_recommendation_analytics", "persona_id"],
].map(([key, param, overrides]) => {
  const missing = variant(key, "missing-param", `missing ${param} query`, 400, overrides);
  if (!Object.hasOwn(missing.query, param)) throw new Error(`No ${param} query in ${key} happy path`);
  missing.query = { ...missing.query };
  delete missing.query[param];
  return missing;
});

const dateStart = { start_date: "2026-04-01" };
const secondaryPaths = [
  ["GET student_group", "user not found", 404, { sql: [[]] }],
  ["GET groups", "instructor not found", 404, { sql: [[]] }],
  ["GET analytics", "only start date supplied", 200, { query: { ...groupQuery, ...dateStart }, sql: [[], [], [], []] }],
  ["PUT update_metadata", "inserts metadata when no record exists", 200, { sql: [[], [], [file]] }],
  ["POST create_patient", "duplicate patient name", 400, {
    sql: [[patient]], intentionalChange: { sql: [authorized, [patient]], prependedQueries: [editGroupOwnershipQuery] },
  }],
  ["PUT reorder_patient", "empty persona name", 400, { body: { persona_name: "" } }],
  ["PUT edit_patient", "duplicate patient name", 400, {
    sql: [[patient]],
    intentionalChange: {
      sql: [authorized, [patient], [patient]],
      queries: [editGroupOwnershipQuery, editPersonaMembershipQuery,
        ['SELECT * FROM "personas" WHERE simulation_group_id = $1 AND persona_name = $2 AND persona_id != $3;',
          [groupId, patientBody.persona_name, personaId]]],
    },
  }],
  ["PUT prompt", "authorized group disappeared", 404, { sql: [authorized, []] }],
  ["GET view_students", "no students enrolled", 200, { sql: [[]] }],
  ["DELETE delete_student", "student not found in group", 404, { sql: [studentLookup, []] }],
  ["DELETE delete_student", "user_email query identifies the target student, not the caller", 200, {
    query: { ...groupQuery, user_email: student.user_email }, body: undefined,
    sql: [studentLookup, [{ enrollment_id: enrollmentId, user_id: studentId, ...groupQuery, enrollment_type: "student" }], []],
  }],
  ["GET view_patients", "no patients in group", 200, {
    sql: [[]], intentionalChange: { sql: [authorized, []], prependedQueries: [editGroupOwnershipQuery], rewriteSql: addViewColumns },
  }],
  ["DELETE delete_patient", "database admin deleting in their organization", 200, {
    roles: ["admin"], sql: [[]],
    intentionalChange: { sql: [[], authorized, []], prependedQueries: [
      ["SELECT 1 FROM users u WHERE u.user_email = $1 AND ( EXISTS ( SELECT 1 FROM personas p JOIN simulation_groups sg ON sg.simulation_group_id = p.simulation_group_id WHERE p.persona_id = $2 AND sg.created_by = u.user_id ) OR EXISTS ( SELECT 1 FROM personas p JOIN group_instructors gi ON gi.simulation_group_id = p.simulation_group_id WHERE p.persona_id = $3 AND gi.user_id = u.user_id ) OR EXISTS ( SELECT 1 FROM personas p JOIN enrollments e ON e.simulation_group_id = p.simulation_group_id WHERE p.persona_id = $4 AND e.user_id = u.user_id AND e.enrollment_type = 'instructor' ) );", [instructorEmail, personaId, personaId, personaId]],
      ["SELECT 1 FROM personas p JOIN simulation_groups sg ON sg.simulation_group_id = p.simulation_group_id JOIN users u ON u.organization_id = sg.organization_id WHERE p.persona_id = $1 AND u.user_email = $2;", [personaId, instructorEmail]],
    ] },
  }],
  ["GET get_prompt", "group not found", 404, { sql: [[]] }],
  ["GET get_debrief_prompt", "group not found", 404, { sql: [[]] }],
  ["PUT debrief_prompt", "group not found", 404, { sql: [[]] }],
  ["GET get_prompt_history", "system prompt history instead of debrief history", 200, {
    query: { ...groupQuery, type: "system" }, sql: [[]],
  }],
  ["GET view_student_messages", "student lookup returns no user", 404, { sql: [[]] }],
  ["PUT generate_access_code", "still succeeds when update returns no group", 200, {
    sql: [[]], intentionalChange: { sql: [authorized, []], queries: [editGroupOwnershipQuery, ACCESS_CODE_UPDATE] },
  }],
  ["GET get_access_code", "database admin reading in their organization", 200, {
    roles: ["admin"], sql: [[{ group_access_code: group.group_access_code }]],
    intentionalChange: { sql: [[], authorized, [{ group_access_code: group.group_access_code }]], prependedQueries: [
      editGroupOwnershipQuery,
      ["SELECT 1 FROM simulation_groups sg JOIN users u ON u.organization_id = sg.organization_id WHERE sg.simulation_group_id = $1 AND u.user_email = $2;", [groupId, instructorEmail]],
    ] },
  }],
  ["GET previous_prompts", "no previous prompts", 200, { sql: [[]] }],
  ["GET student_patients_messages", "student id avoids email lookup", 200, {
    query: { ...groupQuery, student_id: studentId }, sql: [[]],
  }],
  ["GET get_completion_status", "student id avoids email lookup", 200, {
    query: { ...groupQuery, student_id: studentId }, sql: [[]],
  }],
  ["PUT toggle_completion", "interaction not found", 404, { sql: [[]] }],
  ["PUT toggle_llm_completion", "patient not found", 404, { sql: [[]] }],
  ["GET ingestion_status", "ignores unknown document folder", 200, {
    sql: [[{ ...file, filepath: `${groupId}/${personaId}/other/medication-list.pdf` }]],
  }],
  ["POST update_voice_settings", "group not found", 404, { sql: [[]] }],
  ["POST create_simulation_group", "instructor not found", 404, {
    sql: [[]],
    intentionalChange: {
      sql: [[]],
      queries: [['SELECT user_id, organization_id FROM "users" WHERE user_email = $1 LIMIT 1;', ["learner@example.test"]]],
    },
  }],
  ["GET question_bank", "organization bank is empty", 200, { sql: [authorized, []] }],
  ["POST question_bank", "empty question title", 400, { body: { ...questionBody, title: "" }, sql: [instructorLookup] }],
  ["PUT question_bank", "question not found", 404, { sql: [[]] }],
  ["DELETE question_bank", "delete returns no question", 404, { sql: [[]] }],
  ["GET simulation_group_questions", "no persona filter", 200, { query: groupQuery, sql: [[]] }],
  ["POST simulation_group_questions", "empty question id array", 400, { body: { persona_id: personaId, question_id: [] } }],
  ["DELETE simulation_group_questions", "delete by assignment id", 200, {
    query: { group_question_id: groupQuestionId }, sql: [[{ group_question_id: groupQuestionId }]],
  }],
  ["PUT simulation_group_questions", "assignment not found", 404, { sql: [[]] }],
  ["GET question_interactions", "no persona or student filter", 200, { query: groupQuery, sql: [[]] }],
  ["GET key_question_coverage", "only start date supplied", 200, { query: { ...groupQuery, ...dateStart }, sql: [[]] }],
  ["GET patient_key_question_analytics", "only start date supplied", 200, {
    query: { ...groupPersonaQuery, ...dateStart }, sql: [[]],
  }],
  ["GET student_progress", "no chats for enrolled student", 200, {
    sql: [[{ user_id: studentId, student_name: "Sam Lee", is_completed: false, chat_count: "0" }]],
  }],
  ["GET get_debrief", "preserves non-JSON stored debrief", 200, {
    sql: [[{ chat_id: chatId }], [{ generated_text: "Plain text debrief" }]],
  }],
  ["GET persona_media", "no persona media", 200, { sql: [[]] }],
  ["POST persona_media", "invalid JSON body", 500, { requestBody: "{" }],
  ["PUT persona_media", "media not found", 404, { sql: [[]] }],
  ["DELETE persona_media", "media not found", 404, { sql: [[]] }],
  ["GET completed_sessions", "no completed sessions", 200, { sql: [[]] }],
  ["GET simulation_group_dtps", "no persona filter", 200, { query: groupQuery, sql: [[]] }],
  ["POST simulation_group_dtps", "empty DTP id array", 400, { body: { persona_id: personaId, dtp_id: [] } }],
  ["PUT simulation_group_dtps", "empty order array", 400, { body: { order: [] } }],
  ["DELETE simulation_group_dtps", "assignment not found", 404, { sql: [[]] }],
  ["GET simulation_group_recommendations", "no persona filter", 200, { query: groupQuery, sql: [[]] }],
  ["POST simulation_group_recommendations", "empty recommendation id array", 400, {
    body: { persona_id: personaId, recommendation_id: [] },
  }],
  ["PUT simulation_group_recommendations", "empty order array", 400, { body: { order: [] } }],
  ["DELETE simulation_group_recommendations", "assignment not found", 404, { sql: [[]] }],
  ["GET dtp_bank", "organization bank is empty", 200, { sql: [authorized, []] }],
  ["POST dtp_bank", "invalid tags", 400, { body: { ...dtpBody, tags: "adherence" }, sql: [instructorLookup] }],
  ["PUT dtp_bank", "DTP not found", 404, { sql: [[]] }],
  ["DELETE dtp_bank", "delete returns no DTP", 404, { sql: [[]] }],
  ["GET recommendations_bank", "organization bank is empty", 200, { sql: [authorized, []] }],
  ["POST recommendations_bank", "invalid tags", 400, {
    body: { ...recommendationBody, tags: "adherence" }, sql: [instructorLookup],
  }],
  ["PUT recommendations_bank", "recommendation not found", 404, { sql: [[]] }],
  ["DELETE recommendations_bank", "delete returns no recommendation", 404, { sql: [[]] }],
  ["GET dtp_coverage", "only start date supplied", 200, { query: { ...groupQuery, ...dateStart }, sql: [[]] }],
  ["GET recommendation_coverage", "only start date supplied", 200, { query: { ...groupQuery, ...dateStart }, sql: [[]] }],
  ["GET patient_dtp_analytics", "only start date supplied", 200, { query: { ...groupPersonaQuery, ...dateStart }, sql: [[]] }],
  ["GET patient_recommendation_analytics", "only start date supplied", 200, {
    query: { ...groupPersonaQuery, ...dateStart }, sql: [[]],
  }],
].map(([key, name, status, overrides]) => variant(key, "secondary", name, status, overrides));

const cases = [
  ...happyPaths,
  ...roleDenials,
  ...localDenials,
  ...queryDenials,
  ...missingIdentity,
  ...missingQuery,
  variant("GET analytics", "missing-param", "no query string", 400, { query: null }),
  variant("POST create_simulation_group", "missing-param", "missing group name in body", 400, { body: {} }),
  variant("PUT prompt", "missing-param", "missing prompt body", 400, { body: undefined }),
  ...secondaryPaths,
  {
    route: "GET /instructor/unknown",
    name: "unsupported route",
    kind: "secondary",
    status: 400,
    happy: false,
  },
];

const row = { groupId, organizationId: orgId };
const sqlTrace = (text, params, names = []) => ({
  text: text.trim().replace(/\s+/g, " ").replace(/ ;$/, ";"), params,
  helpers: names.map((name) => ({ __sqlIdentifier: name })),
});
const staffPredicate = (offset) => `($${offset} OR (
    (sg.organization_id IS NULL OR sg.organization_id = u.organization_id)
    AND (
      (sg.organization_id IS NOT NULL AND $${offset + 1})
      OR sg.created_by = u.user_id
      OR EXISTS ( SELECT 1 FROM group_instructors gi WHERE gi.simulation_group_id = sg.simulation_group_id AND gi.user_id = u.user_id )
      OR EXISTS ( SELECT 1 FROM enrollments e WHERE e.simulation_group_id = sg.simulation_group_id AND e.user_id = u.user_id AND e.enrollment_type = 'instructor' )
    )
  ))`;
function staffTrace(testCase, persona, group) {
  const isAdmin = testCase.roles?.includes("admin") ?? false;
  const columns = 'SELECT sg.simulation_group_id AS "groupId", sg.organization_id AS "organizationId"';
  return persona ? sqlTrace(`${columns}
    FROM personas p JOIN simulation_groups sg ON sg.simulation_group_id = p.simulation_group_id
    LEFT JOIN users u ON u.user_email = $1
    WHERE p.persona_id = $2 AND ($3::uuid IS NULL OR sg.simulation_group_id = $4) AND ${staffPredicate(5)}`,
  [instructorEmail, persona, group ?? null, group ?? null, false, isAdmin])
    : sqlTrace(`${columns} FROM simulation_groups sg LEFT JOIN users u ON u.user_email = $1
      WHERE sg.simulation_group_id = $2 AND ${staffPredicate(3)}`, [instructorEmail, group, false, isAdmin]);
}
const bankDescriptors = {
  simulation_group_questions: ["group_question_id", "question_bank", "question_id"],
  simulation_group_dtps: ["group_dtp_id", "dtp_bank", "dtp_id"],
  simulation_group_recommendations: ["group_recommendation_id", "recommendations_bank", "recommendation_id"],
};
const uuidArray = (ids) => ({ __sqlArray: ids, type: 2950 });
const chain = (query, replacement, params = query.params) => ({ ...query, text: replacement, params });
function replaceWithBindings(query, needle, replacement, bindings) {
  const at = query.text.indexOf(needle);
  if (at < 0) throw new Error(`Missing trace fragment: ${needle}`);
  const start = query.text.slice(0, at);
  const finish = query.text.slice(at + needle.length);
  const i = [...start.matchAll(/\$\d+/g)].length + [...needle.matchAll(/\$\d+/g)].length;
  return chain(query, start + replacement.replace(/\$(\d+)/g, (_, n) => `$${i + Number(n)}`) +
    finish.replace(/\$(\d+)/g, (_, n) => `$${bindings.length + Number(n)}`),
  [...query.params.slice(0, i), ...bindings, ...query.params.slice(i)]);
}

function refreshAuthorization(testCase) {
  const [method, path] = testCase.route.split(" ");
  const name = path.split("/").at(-1);
  const q = testCase.query ?? {};
  const body = testCase.body ?? {};
  if (testCase.skipRoleCheck || testCase.kind === "missing-param" ||
      testCase.name === "database role is not instructor or admin" || testCase.status === 401) return testCase;
  const prior = testCase.intentionalChange;
  let fixture = [...(prior?.sql ?? testCase.sql ?? [])];
  const prefix = [];
  let update = (queries) => queries;
  let statusCode = prior?.statusCode;
  let responseBody = prior?.body;
  const replaceRoute = (queries) => { update = () => queries; };
  const onFirst = (transform) => { update = ([first, ...rest]) => [transform(first), ...rest]; };
  const deny = (error = "Forbidden") => {
    statusCode = 403;
    responseBody = { error };
  };
  const addCheck = (persona, group, result = [row]) => {
    prefix.push(staffTrace(testCase, persona, group));
    fixture.unshift(result);
  };
  const bank = name.endsWith("_bank");
  if (bank) {
    if (method === "GET") {
      onFirst(() => sqlTrace(`SELECT 1 FROM users u WHERE u.user_email = $1 AND u.organization_id = $2
        AND ($3 OR EXISTS ( SELECT 1 FROM enrollments e JOIN simulation_groups sg ON sg.simulation_group_id = e.simulation_group_id
        WHERE e.user_id = u.user_id AND e.enrollment_type = 'instructor' AND sg.organization_id = u.organization_id ))`,
      [instructorEmail, q.organization_id, false]));
    } else if (method === "POST") {
      fixture[0] = [{ user_id: instructorId, organization_id: orgId }];
      onFirst((query) => chain(query, query.text.replace("SELECT user_id", "SELECT user_id, organization_id")));
    } else {
      if (testCase.status === 404) {
        deny(method === "DELETE" ? {
          question_bank: "Question not found or you do not have permission to delete it",
          dtp_bank: "DTP item not found or you do not have permission to delete it.",
          recommendations_bank: "Recommendation item not found or you do not have permission to delete it.",
        }[name] : undefined);
      }
      onFirst((query) => {
        const [before, after] = query.text.split(" RETURNING ");
        const base = before.replace(`"${name}"`, `"${name}" AS bank`).split(" AND created_by")[0];
        const params = method === "DELETE" ? query.params.slice(0, 1) : query.params;
        const k = params.length;
        return chain(query, `${base} AND ($${k + 1} OR EXISTS ( SELECT 1 FROM users u WHERE u.user_email = $${k + 2} AND u.organization_id = bank.organization_id AND ($${k + 3} OR u.user_id = bank.created_by) )) RETURNING ${after}`,
          [...params, false, instructorEmail, method !== "DELETE"]);
      });
    }
  } else if (name === "student_group") {
    update = (queries) => queries.map((query, i) => i === 0 ? query : replaceWithBindings(query, "ORDER BY sg.group_name",
      `AND sg.simulation_group_id IN ( SELECT sg.simulation_group_id FROM simulation_groups sg LEFT JOIN users u ON u.user_email = $1 WHERE ${staffPredicate(2).replace(/\s+/g, " ")} ) ORDER BY sg.group_name`,
      [instructorEmail, false, false]));
  } else if (name === "groups") {
    update = (queries) => queries.map((query, i) => i === 0 ? query : replaceWithBindings(query, "AND e.enrollment_type = 'instructor'",
      `AND e.enrollment_type = 'instructor' AND g.simulation_group_id IN ( SELECT sg.simulation_group_id FROM simulation_groups sg LEFT JOIN users u ON u.user_email = $1 WHERE ${staffPredicate(2).replace(/\s+/g, " ")} )`,
      [instructorEmail, false, false]));
  } else if (name in bankDescriptors) {
    if (testCase.status === 400) return testCase;
    const [assignmentKey, table, itemKey] = bankDescriptors[name];
    const lookupBank = (ids) => {
      prefix.push(sqlTrace(`SELECT count(DISTINCT bank."${itemKey}")::int AS found FROM "${table}" bank
        JOIN "simulation_groups" sg ON sg.organization_id = bank.organization_id WHERE sg.simulation_group_id = $1 AND bank."${itemKey}" = ANY($2::uuid[]);`,
      [groupId, uuidArray(ids)], [itemKey, table, itemKey]));
      fixture.splice(1, 0, [{ found: ids.length }]);
    };
    const lookupAssignment = (ids, expectedGroup, found) => {
      prefix.push(sqlTrace(`SELECT a."${assignmentKey}" AS assignment_id, a.simulation_group_id FROM "${name}" a
        JOIN "simulation_groups" sg ON sg.simulation_group_id = a.simulation_group_id
        JOIN "${table}" bank ON bank."${itemKey}" = a."${itemKey}" AND bank.organization_id = sg.organization_id
        LEFT JOIN "personas" p ON p.persona_id = a.persona_id AND p.simulation_group_id = a.simulation_group_id
        WHERE a."${assignmentKey}" = ANY($1::uuid[]) AND (a.persona_id IS NULL OR p.persona_id IS NOT NULL)
          AND ($2::uuid IS NULL OR a.simulation_group_id = $3) AND ($4::uuid IS NULL OR a.persona_id = $5)
          AND ($6::uuid IS NULL OR a."${itemKey}" = $7);`,
      [uuidArray(ids), expectedGroup, expectedGroup, null, null, null, null], [assignmentKey, name, table, itemKey, itemKey, assignmentKey, itemKey]));
      return found ? ids.map((id) => ({ assignment_id: id, simulation_group_id: groupId })) : [];
    };
    if (method === "GET" || method === "POST" || (method === "DELETE" && !q[assignmentKey])) {
      addCheck(q.persona_id ?? body.persona_id, groupId);
      if (method === "POST" || method === "DELETE") lookupBank(body[itemKey] ?? [q[itemKey]]);
      if (method === "DELETE") onFirst((query) => replaceWithBindings(query, `AND ${itemKey} = $3`,
        `AND ${itemKey} = $0 AND ($1::uuid IS NULL OR ${assignmentKey} = $2)`,
        [null, null]));
    } else if (method === "PUT" && body.order instanceof Array) {
      addCheck(null, groupId);
      fixture.splice(1, 0, lookupAssignment(body.order.map((item) => item[assignmentKey]), groupId, true));
    } else {
      const hadLookup = !(method === "DELETE" && name === "simulation_group_questions");
      if (hadLookup) fixture.shift();
      const result = lookupAssignment([q[assignmentKey]], null, testCase.status !== 404);
      if (!result.length) {
        fixture = [result];
        replaceRoute([]);
        deny();
      } else {
        addCheck(null, groupId);
        fixture.unshift(result);
        update = (queries) => {
          const [query] = hadLookup ? queries.slice(1) : queries;
          const k = query.params.length;
          return [chain(query, query.text.replace(/(WHERE [^;]+?)( RETURNING|;)/,
            (_, where, suffix) => `${where} AND simulation_group_id = $${k + 1}${suffix}`), [...query.params, groupId])];
        };
      }
    }
  } else {
    const hasExistingStaff = ["prompt", "get_access_code", "delete_patient", "create_patient", "edit_patient", "view_patients", "generate_access_code"].includes(name);
    const groupOnly = ["analytics", "view_students", "delete_student", "get_prompt", "get_debrief_prompt", "debrief_prompt",
      "get_prompt_history", "previous_prompts", "view_student_messages", "student_patients_messages",
      "get_completion_status", "update_voice_settings", "key_question_coverage", "get_debrief", "completed_sessions",
      "dtp_coverage", "recommendation_coverage"].includes(name);
    const studentScoped = ["delete_student", "view_student_messages", "student_patients_messages", "get_completion_status", "question_interactions"].includes(name);
    if (!hasExistingStaff && !groupOnly && !q.persona_id && !["toggle_completion", "persona_media", "question_interactions"].includes(name)) return testCase;
    if (testCase.status === 400 && !(prior?.prependedQueries?.length || name === "edit_patient")) return testCase;
    const missingAccess = testCase.status === 404 && ["toggle_llm_completion"].includes(name);
    if (hasExistingStaff) {
      fixture.splice(0, testCase.roles?.includes("admin") ? 2 : 1);
    }
    if (name === "persona_media" && testCase.requestBody === "{") return testCase;
    if (name !== "toggle_completion" && !(name === "persona_media" && q.media_id)) {
      addCheck(groupOnly ? null : q.persona_id, q.simulation_group_id,
        missingAccess || (testCase.kind === "denial" && hasExistingStaff) ? [] : [row]);
    }
    if (missingAccess) { deny(); replaceRoute([]); fixture = [[]]; }
    if (name === "toggle_completion" || (name === "persona_media" && q.media_id)) {
      const mediaLookup = name === "persona_media";
      prefix.push(mediaLookup
        ? sqlTrace('SELECT persona_id FROM "persona_media" WHERE media_id = $1', [mediaId])
        : sqlTrace(`SELECT e.simulation_group_id FROM "student_interactions" si
          JOIN "enrollments" e ON e.enrollment_id = si.enrollment_id
          JOIN "personas" p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
          WHERE si.student_interaction_id = $1;`, [interactionId]));
      if (testCase.status === 404) {
        deny();
        fixture = [[]];
        replaceRoute([]);
      } else {
        addCheck(mediaLookup ? personaId : null, mediaLookup ? null : groupId);
        fixture.unshift(mediaLookup ? [personaQuery] : [groupQuery]);
        if (mediaLookup) onFirst((query) => replaceWithBindings(query, `WHERE media_id = $${query.params.length}`,
          `WHERE media_id = $0 AND persona_id = $1`, [personaId]));
      }
    }
    if (name === "analytics") {
      update = (queries) => queries.map((query, i) => {
        const needle = i === 1 ? "WHERE uel.engagement_type = 'patient access'" : "WHERE 'student' = ANY(u.roles)";
        return replaceWithBindings(query, needle, `${needle} AND e.simulation_group_id = $1`, [groupId]);
      });
    }
    if (name === "patient_key_question_analytics") onFirst((query) => chain(query, query.text.replace(
      'JOIN "question_bank" qb ON sgq.question_id = qb.question_id',
      'JOIN "simulation_groups" sg ON sg.simulation_group_id = sgq.simulation_group_id JOIN "question_bank" qb ON sgq.question_id = qb.question_id AND qb.organization_id = sg.organization_id')));
    if (name === "patient_dtp_analytics") onFirst((query) => chain(query, query.text.replace("LEFT JOIN matched_dtps",
      'JOIN "simulation_groups" sg ON sg.simulation_group_id = sgd.simulation_group_id AND sg.organization_id = db.organization_id LEFT JOIN matched_dtps')));
    if (name === "patient_recommendation_analytics") onFirst((query) => chain(query, query.text.replace("LEFT JOIN matched_recommendations",
      'JOIN "simulation_groups" sg ON sg.simulation_group_id = sgr.simulation_group_id AND sg.organization_id = rb.organization_id LEFT JOIN matched_recommendations')));
    if (studentScoped) {
      const id = q.student_id ?? null;
      const email = body.user_email ?? q.user_email ?? q.student_email ?? null;
      const legacyLookup = !id && email && name !== "question_interactions";
      if (legacyLookup) fixture.splice(1, 1);
      const hasStudent = !(name === "view_student_messages" && testCase.status === 404);
      if (id || email) {
        prefix.push(sqlTrace(`SELECT e.user_id FROM "enrollments" e JOIN "users" u ON u.user_id = e.user_id
          WHERE e.simulation_group_id = $1 AND e.enrollment_type = 'student'
          AND ($2::uuid IS NULL OR e.user_id = $3) AND ($4::text IS NULL OR u.user_email = $5) LIMIT 1;`,
        [groupId, id, id, email, email]));
        fixture.splice(1, 0, hasStudent ? studentLookup : []);
      }
      update = (queries) => {
        const routeQueries = legacyLookup ? queries.slice(1) : queries;
        if (!hasStudent) return [];
        if (name === "question_interactions") return [sqlTrace(`SELECT qi.* FROM "question_interactions" qi
          WHERE qi.simulation_group_id = $1 AND ($2::uuid IS NULL OR qi.persona_id = $3)
          AND ($4::uuid IS NULL OR qi.student_id = $5) ORDER BY qi.created_at DESC;`,
        [groupId, q.persona_id ?? null, q.persona_id ?? null, email ? studentId : null, email ? studentId : null])];
        return routeQueries.map((query) => chain(query, query.text
          .replace(name === "view_student_messages" ? 'WHERE e.user_id' : /$^/, 'JOIN "personas" p ON p.persona_id = sp.persona_id AND p.simulation_group_id = e.simulation_group_id WHERE e.user_id')
          .replace(name === "view_student_messages" ? "ORDER BY m.sent_at" : /$^/, "AND e.enrollment_type = 'student' ORDER BY m.sent_at")
          .replace(["get_completion_status", "student_patients_messages"].includes(name) ? /AND e\.simulation_group_id = \$2 ORDER BY/ : /$^/,
            "AND e.simulation_group_id = $2 AND p.simulation_group_id = e.simulation_group_id AND e.enrollment_type = 'student' ORDER BY")
          .replace(name === "student_patients_messages" ? "AND simulation_group_id = $3 )" : /$^/,
            "AND simulation_group_id = $3 AND enrollment_type = 'student' )")));
      };
      if (!hasStudent) deny();
    }
    if (name === "get_debrief") {
      if (testCase.kind === "denial") deny();
      onFirst((query) => chain(query, query.text.replace("WHERE c.chat_id", 'JOIN "enrollments" e ON e.enrollment_id = si.enrollment_id WHERE c.chat_id')
        .replace("LIMIT 1", "AND e.simulation_group_id = p.simulation_group_id LIMIT 1")));
    }
    if (name === "completed_sessions") onFirst((query) => chain(query,
      query.text.replace("AND si.is_completed", "AND p.simulation_group_id = e.simulation_group_id AND si.is_completed")));
  }
  return { ...testCase, intentionalChange: {
    sql: fixture,
    ...(statusCode === undefined ? {} : { statusCode }),
    ...(responseBody === undefined ? {} : { body: responseBody }),
    rewriteSql(expected) {
      const fromLegacy = prior?.rewriteSql ? prior.rewriteSql(expected) : expected;
      let queries = prior?.queries ? prior.queries.map(([text, params]) => sqlTrace(text, params)) : fromLegacy.slice(1);
      if (prior?.queries && ["edit_patient", "generate_access_code"].includes(name)) queries = queries.slice(1);
      else if (["prompt", "delete_patient", "get_access_code"].includes(name)) {
        queries = queries.slice(prior?.prependedQueries?.length ? 0 : 1);
      }
      return [fromLegacy[0], ...prefix, ...update(queries)];
    },
  } };
}

const refreshedCases = cases.map(refreshAuthorization);
const foreignOrg = "20000000-0000-4000-8000-000000000001";
const scopedDenials = refreshedCases.flatMap((testCase, index) => {
  const legacyCase = cases[index];
  if (legacyCase.happy === false || !testCase.intentionalChange || !legacyCase.sql?.length) return [];
  const [method, path] = testCase.route.split(" ");
  const route = path.split("/").at(-1);
  if (route === "groups" || route === "student_group") return [];
  if (route === "create_simulation_group") {
    return [{
      ...testCase, body: { ...testCase.body, organization_id: foreignOrg },
      name: "foreign organization is denied", kind: "denial", happy: false,
      intentionalChange: {
        sql: [{ ...instructorLookup[0], organization_id: orgId }].map((caller) => [caller]),
        statusCode: 403, body: { error: "Forbidden" },
        rewriteSql: ([roleLookup, caller]) => [
          roleLookup, chain(caller, caller.text.replace("SELECT user_id", "SELECT user_id, organization_id")),
        ],
      },
    }];
  }
  const change = testCase.intentionalChange;
  const relationshipFirst = route === "toggle_completion" ||
    (route === "persona_media" && testCase.query.media_id) ||
    (route in bankDescriptors && (testCase.query[bankDescriptors[route][0]] || method === "PUT" && !Array.isArray(testCase.body?.order)));
  const cut = relationshipFirst ? 2 : 1;
  const sql = change.sql.slice(0, cut);
  sql[cut - 1] = route.endsWith("_bank") && method === "POST"
    ? [{ user_id: instructorId, organization_id: foreignOrg }]
    : [];
  const error = route.endsWith("_bank") && method === "GET" ? "Forbidden: organization access required"
    : route.endsWith("_bank") && method === "DELETE" ? {
      question_bank: "Question not found or you do not have permission to delete it",
      dtp_bank: "DTP item not found or you do not have permission to delete it.",
      recommendations_bank: "Recommendation item not found or you do not have permission to delete it.",
    }[route]
      : ["create_patient", "reorder_patient", "edit_patient", "view_patients", "delete_patient",
        "generate_access_code", "get_access_code", "prompt"].includes(route)
        ? "Forbidden: you do not own this resource" : "Forbidden";
  return [{
    ...testCase, name: "foreign organization is denied", kind: "denial", happy: false,
    intentionalChange: {
      sql, statusCode: 403, body: { error },
      rewriteSql: (expected) => change.rewriteSql(expected).slice(0, cut + 1),
    },
  }];
});

module.exports = [...refreshedCases, ...scopedDenials];
