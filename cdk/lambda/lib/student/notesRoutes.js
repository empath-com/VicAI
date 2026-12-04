const { withoutModelFields } = require("../shared/modelFields");
const routes = {
  "GET /student/get_notes": async ({ event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifySessionOwnership }) => {
    if (
      event.queryStringParameters &&
      event.queryStringParameters.session_id
    ) {
      const sessionId = event.queryStringParameters.session_id;

      try {
        // Authorization: verify session ownership (admins bypass)
        const isAdminUser = await isAdmin(sqlConnection, userEmailAttribute);
        if (!isAdminUser) {
          const ownership = await verifySessionOwnership(sqlConnection, sessionId, userEmailAttribute);
          if (!ownership.authorized) {
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden" });
            return;
          }
        }

        // Query to get the notes for the session
        const notesData = await sqlConnection`
                SELECT notes 
                FROM "chats" 
                WHERE chat_id = ${sessionId};
            `;

        if (notesData.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify({ notes: notesData[0].notes });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Notes not found." });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "session_id is required." });
    }
  },

  "PUT /student/update_notes": async ({ event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifySessionOwnership }) => {
    if (
      event.queryStringParameters &&
      event.queryStringParameters.session_id &&
      event.body
    ) {
      const sessionId = event.queryStringParameters.session_id;
      const { notes } = JSON.parse(event.body);

      try {
        // Authorization: verify session ownership (admins bypass)
        const isAdminUser = await isAdmin(sqlConnection, userEmailAttribute);
        if (!isAdminUser) {
          const ownership = await verifySessionOwnership(sqlConnection, sessionId, userEmailAttribute);
          if (!ownership.authorized) {
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden" });
            return;
          }
        }

        // Update the notes for the session
        const updateResult = await sqlConnection`
                UPDATE "chats" 
                SET notes = ${notes}, last_accessed = CURRENT_TIMESTAMP 
                WHERE chat_id = ${sessionId}
                RETURNING *;
            `;

        if (updateResult.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify({
            message: "Notes updated successfully.",
            session: withoutModelFields(updateResult[0]),
          });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Session not found." });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Invalid input." });
    }
  },
};

module.exports = routes;
