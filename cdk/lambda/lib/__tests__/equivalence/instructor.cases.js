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

module.exports = [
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
