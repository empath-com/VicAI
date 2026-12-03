const routes = {
  "POST /student/create_user": async ({ event, sqlConnection, response, logger }) => {
    if (event.queryStringParameters) {
      const {
        user_email,
        username,
        first_name,
        last_name,
      } = event.queryStringParameters;

      try {
        // Check if the user already exists
        const existingUser = await sqlConnection`
            SELECT * FROM "users"
            WHERE user_email = ${user_email};
        `;

        if (existingUser.length > 0) {
          // Update the existing user's information
          const updatedUser = await sqlConnection`
                UPDATE "users"
                SET
                    username = ${username},
                    first_name = ${first_name},
                    last_name = ${last_name},
                    last_sign_in = CURRENT_TIMESTAMP,
                    time_account_created = CURRENT_TIMESTAMP
                WHERE user_email = ${user_email}
                RETURNING *;
            `;
          response.body = JSON.stringify(updatedUser[0]);
        } else {
          // Insert a new user with 'student' role
          const newUser = await sqlConnection`
                INSERT INTO "users" (user_email, username, first_name, last_name, time_account_created, roles, last_sign_in)
                VALUES (${user_email}, ${username}, ${first_name}, ${last_name}, CURRENT_TIMESTAMP, ARRAY['student'], CURRENT_TIMESTAMP)
                RETURNING *;
            `;
          response.body = JSON.stringify(newUser[0]);
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "User data is required" });
    }
  },

  "GET /student/get_user_roles": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
    const user_email = userEmailAttribute || (event.queryStringParameters && event.queryStringParameters.user_email);
    if (user_email) {
      try {
        // Retrieve roles for the user with the provided email
        const userData = await sqlConnection`
            SELECT roles
            FROM "users"
            WHERE user_email = ${user_email};
          `;
        if (userData.length > 0) {
          response.body = JSON.stringify({ roles: userData[0].roles });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "User not found" });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "User email is required" });
    }
  },

  "GET /student/get_name": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
    const user_email = userEmailAttribute || (event.queryStringParameters && event.queryStringParameters.user_email);
    if (user_email) {
      try {
        // Retrieve first name for the user with the provided email
        const userData = await sqlConnection`
              SELECT first_name
              FROM "users"
              WHERE user_email = ${user_email};
            `;
        if (userData.length > 0) {
          response.body = JSON.stringify({ name: userData[0].first_name });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "User not found" });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "User email is required" });
    }
  },

  "GET /student/me": async ({ event, sqlConnection, response, logger }) => {
    try {
      const meEmail = event.requestContext.authorizer.email;
      if (!meEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "Email not available in authorizer context" });
        return;
      }

      let meUserData = await sqlConnection`
        SELECT user_id, user_email, first_name, last_name, roles, organization_id
        FROM "users"
        WHERE user_email = ${meEmail};
      `;

      if (meUserData.length > 0) {
        // Bootstrap admin: if the user belongs to the Cognito 'admin' group
        // but the DB roles array does not yet include 'admin', persist it so
        // the DB (the single source of truth for roles) reflects admin access.
        // This lets fresh deployers elevate to admin via the Cognito group
        // without direct DB access, and have it show up everywhere.
        const cognitoGroups = JSON.parse(
          event.requestContext.authorizer.cognitoGroups || "[]"
        );
        const currentRoles = meUserData[0].roles || [];
        if (cognitoGroups.includes("admin") && !currentRoles.includes("admin")) {
          const newRoles = [...currentRoles, "admin"];
          logger.info("Bootstrapping admin role from Cognito group", { meEmail, newRoles });
          meUserData = await sqlConnection`
            UPDATE "users"
            SET roles = ${newRoles}
            WHERE user_email = ${meEmail}
            RETURNING user_id, user_email, first_name, last_name, roles, organization_id;
          `;
        }

        response.statusCode = 200;
        response.body = JSON.stringify(meUserData[0]);
      } else {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "User not found" });
      }
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};

module.exports = routes;
