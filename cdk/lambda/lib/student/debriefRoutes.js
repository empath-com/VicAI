const routes = {
  "GET /student/get_debrief": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id
    ) {
      const sessionId = event.queryStringParameters.session_id;
      const studentEmail = userEmailAttribute || event.queryStringParameters.email;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "session_id and email are required",
        });
        return;
      }

      try {
        // 1) Validate student exists
        const userResult = await sqlConnection`
          SELECT user_id
          FROM "users"
          WHERE user_email = ${studentEmail}
          LIMIT 1;
        `;

        if (userResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Student not found." });
          return;
        }

        const userId = userResult[0].user_id;

        // 2) Validate the chat belongs to this student (ownership check)
        const ownerCheck = await sqlConnection`
          SELECT c.chat_id
          FROM "chats" c
          JOIN "student_interactions" si
            ON c.student_interaction_id = si.student_interaction_id
          JOIN "enrollments" e
            ON si.enrollment_id = e.enrollment_id
          WHERE c.chat_id = ${sessionId}
            AND e.user_id = ${userId}
          LIMIT 1;
        `;

        if (ownerCheck.length === 0) {
          response.statusCode = 403;
          response.body = JSON.stringify({
            error: "Forbidden: you do not have access to this chat.",
          });
          return;
        }

        // 3a) Fetch student's own submissions + status from chats table
        const chatRow = await sqlConnection`
          SELECT dtp_submission, recommendation_submission, status
          FROM "chats"
          WHERE chat_id = ${sessionId}
          LIMIT 1;
        `;
        const rawDtp = chatRow[0]?.dtp_submission ?? null;
        const rawRec = chatRow[0]?.recommendation_submission ?? null;
        const normalize = (v) => {
          if (!v) return null;
          if (Array.isArray(v)) return v;
          try { const p = JSON.parse(v); return Array.isArray(p) ? p : null; } catch { return null; }
        };
        const dtpSubmission = normalize(rawDtp);
        const recommendationSubmission = normalize(rawRec);

        // If the session hasn't been concluded, there is no debrief and none
        // is being generated. Return a terminal (non-"generating") status so
        // the client does NOT enter its retry/poll loop. Previously this path
        // fell through and returned status "generating", causing get_debrief
        // to be polled repeatedly for active, never-concluded sessions — and
        // the backend also wasted ~18s in the retry loop below on each call.
        const isConcluded = chatRow[0]?.status === 'concluded';
        if (!isConcluded) {
          response.statusCode = 200;
          response.body = JSON.stringify({
            status: "not_concluded",
            generated_text: null,
            dtp_submission: dtpSubmission,
            recommendation_submission: recommendationSubmission,
          });
          return;
        }

        // 3b) Retry for race condition (debrief inserted async after conclude)
        const maxRetries = 6;
        const baseDelayMs = 300; // 0.3s, 0.6s, 1.2s, 2.4s, 4.8s, 9.6s (approx)
        let debriefRow = null;

        for (let attempt = 0; attempt < maxRetries; attempt++) {
          const debriefData = await sqlConnection`
            SELECT generated_text
            FROM "debriefs"
            WHERE chat_id = ${sessionId}
            ORDER BY created_at DESC
            LIMIT 1;
          `;

          if (debriefData.length > 0) {
            debriefRow = debriefData[0];
            break;
          }

          // exponential-ish backoff
          const delay = baseDelayMs * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }

        if (debriefRow) {
          let parsedDebrief = debriefRow.generated_text;
          // If it's a string, parse it
          if (typeof parsedDebrief === 'string') {
            try {
              parsedDebrief = JSON.parse(parsedDebrief);
            } catch (parseErr) {
              logger.error("Failed to parse debrief JSON from DB", {
                error: parseErr.message,
                raw: parsedDebrief.substring(0, 200)
              });
              // Return unparsed if parse fails — let frontend handle it
            }
          }
          response.statusCode = 200;
          response.body = JSON.stringify({
            generated_text: parsedDebrief,
            dtp_submission: dtpSubmission,
            recommendation_submission: recommendationSubmission,
            status: "complete",
          });
        } else {
          // Not an error; it's still generating
          response.statusCode = 202;
          response.body = JSON.stringify({
            status: "generating",
            error:
              "Debrief is still being generated. Please try again shortly.",
          });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "session_id and email are required",
      });
    }
  },
};

module.exports = routes;
