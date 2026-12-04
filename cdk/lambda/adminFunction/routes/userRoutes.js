const { CognitoIdentityProviderClient, AdminGetUserCommand } = require("@aws-sdk/client-cognito-identity-provider");
const { USER_POOL_ID } = process.env;
const cognitoClient = new CognitoIdentityProviderClient();
const { forbidden } = require("./organizationScope");

function visibleUsers(sql, scope) {
  return scope.superAdmin ? sql`` : sql`
    AND (
      (roles && ARRAY['instructor', 'admin']::varchar[] AND organization_id = ${scope.organizationId})
      OR EXISTS (
        SELECT 1 FROM enrollments e JOIN simulation_groups sg USING (simulation_group_id)
        WHERE e.user_id = "users".user_id AND e.enrollment_type = 'student'
          AND sg.organization_id = ${scope.organizationId}
      )
    )`;
}

function canManage(response, scope, user, elevation = false) {
  if (scope.superAdmin || !user) return true;
  const staff = user.roles?.some((role) => role === "instructor" || role === "admin");
  return ((elevation || staff) && (user.organization_id === scope.organizationId ||
    (elevation && user.organization_id == null))) ||
    forbidden(response);
}

function roleScope(sql, scope, elevation = false) {
  if (scope.superAdmin) return sql``;
  return elevation ? sql`AND (
    organization_id IS NULL OR organization_id = ${scope.organizationId}
  )` : sql`AND organization_id = ${scope.organizationId}`;
}

function assignOnElevation(sql, scope) {
  return scope.superAdmin ? sql`` : sql`, organization_id = ${scope.organizationId}`;
}

function clearIfNotStaff(sql, roles) {
  return roles.some(role => role === "admin" || role === "instructor") ? sql`` : sql`, organization_id = NULL`;
}

module.exports = {
  async "GET /admin/instructors"({ event, sqlConnection: sqlConnectionTableCreator, response, userEmailAttribute: adminEmail, logger, scope }) {
    // Authentication is handled by the authorizer + role check above.
    // Previously required instructor_email query param; now uses authorizer context.
    // Fall back to query param for backwards compatibility.
    const instructor_email = adminEmail || (event.queryStringParameters && event.queryStringParameters.instructor_email);

    if (!instructor_email) {
      response.statusCode = 400;
      response.body = "instructor_email is required";
      logger.warn("Missing instructor_email parameter");
      return;
    }

    // SQL query to fetch all users who are instructors
    const instructors = await sqlConnectionTableCreator`
                SELECT user_id, user_email, first_name, last_name
                FROM "users"
                WHERE roles @> ARRAY['instructor']::varchar[]
                ${visibleUsers(sqlConnectionTableCreator, scope)}
                ORDER BY last_name ASC;
              `;

    response.body = JSON.stringify(instructors);
  },

  async "GET /admin/users"({ sqlConnection: sqlConnectionTableCreator, response, scope }) {
    const users = await sqlConnectionTableCreator`
            SELECT user_id, user_email, first_name, last_name, roles
            FROM "users"
            ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`WHERE true ${visibleUsers(sqlConnectionTableCreator, scope)}`}
            ORDER BY last_name ASC, first_name ASC
          `;
    response.body = JSON.stringify(users);
  },

  async "POST /admin/elevate_instructor"({ event, sqlConnection: sqlConnectionTableCreator, response, logger, scope }) {
    const body = event.body ? JSON.parse(event.body) : {};
    const instructorEmail = body.email || (event.queryStringParameters && event.queryStringParameters.email);

    if (!instructorEmail) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Email is required" });
      return;
    }

    try {
      // Verify the user exists in Cognito (i.e., they signed up through the proper channel)
      try {
        await cognitoClient.send(new AdminGetUserCommand({
          UserPoolId: USER_POOL_ID,
          Username: instructorEmail,
        }));
      } catch (cognitoErr) {
        if (cognitoErr.name === "UserNotFoundException") {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "User has not registered an account. Only registered users can be elevated to instructor.",
          });
          return;
        }
        throw cognitoErr;
      }

      // Check if the user exists in the DB
      const existingUser = await sqlConnectionTableCreator`
                          SELECT * FROM "users"
                          WHERE user_email = ${instructorEmail};
                      `;

      if (existingUser.length > 0) {
        if (!canManage(response, scope, existingUser[0], true)) return;
        const userRoles = existingUser[0].roles;

        // Check if the role is already 'instructor' or 'admin'
        if (
          userRoles.includes("instructor") ||
          userRoles.includes("admin")
        ) {
          response.statusCode = 200;
          response.body = JSON.stringify({
            message:
              "No changes made. User is already an instructor or admin.",
          });
          return;
        }

        // If the role is 'student', elevate to 'instructor'
        if (userRoles.includes("student")) {
          const newRoles = userRoles.map((role) =>
            role === "student" ? "instructor" : role
          );

          const updated = await sqlConnectionTableCreator`
                                UPDATE "users"
                                SET roles = ${newRoles}${assignOnElevation(sqlConnectionTableCreator, scope)}
                                WHERE user_email = ${instructorEmail}
                                ${roleScope(sqlConnectionTableCreator, scope, true)}
                                ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`AND roles = ${userRoles} RETURNING user_id`};
                            `;
          if (!scope.superAdmin && !updated.length) return void forbidden(response);

          response.statusCode = 200;
          response.body = JSON.stringify({
            message: "User role updated to instructor.",
          });
          return;
        }
      } else {
        // User exists in Cognito but not in DB (edge case: post-confirmation trigger may not have fired yet)
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "User has registered but their account setup is not complete. Please ask them to sign in first.",
        });
      }
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "POST /admin/lower_instructor"({ event, sqlConnection: sqlConnectionTableCreator, response, logger, scope }) {
    const body = event.body ? JSON.parse(event.body) : {};
    const userEmail = body.email || (event.queryStringParameters && event.queryStringParameters.email);

    if (!userEmail) {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "email is required",
      });
      return;
    }

    try {
      // Fetch the roles for the user
      const userRoleData = await sqlConnectionTableCreator`
                    SELECT roles, user_id${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`, organization_id`}
                    FROM "users"
                    WHERE user_email = ${userEmail};
                  `;

      const userRoles = userRoleData[0]?.roles;
      const userId = userRoleData[0]?.user_id;
      if (!canManage(response, scope, userRoleData[0])) return;

      if (!userRoles || !userRoles.includes("instructor")) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "User is not an instructor or doesn't exist",
        });
        return;
      }

      // Replace 'instructor' with 'student'
      const updatedRoles = userRoles
        .filter((role) => role !== "instructor")
        .concat("student");

      // Update the roles in the database
      const updated = await sqlConnectionTableCreator`
                    UPDATE "users"
                    SET roles = ${updatedRoles}${clearIfNotStaff(sqlConnectionTableCreator, updatedRoles)}
                    WHERE user_email = ${userEmail}
                    ${roleScope(sqlConnectionTableCreator, scope)}
                    ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`AND roles = ${userRoles} RETURNING user_id`};
                  `;
      if (!scope.superAdmin && !updated.length) return void forbidden(response);

      // Delete all enrollments where the enrollment type is instructor
      await sqlConnectionTableCreator`
                    DELETE FROM "enrollments"
                    WHERE user_id = ${userId} AND enrollment_type = 'instructor'
                    ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`
                      AND simulation_group_id IN (
                        SELECT simulation_group_id FROM simulation_groups WHERE organization_id = ${scope.organizationId}
                      )`};
                  `;

      response.statusCode = 200;
      response.body = JSON.stringify({
        message: `User role updated to student for ${userEmail} and all instructor enrolments deleted.`,
      });
    } catch (err) {
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.statusCode = 500;
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "POST /admin/elevate_admin"({ event, sqlConnection: sqlConnectionTableCreator, response, logger, scope }) {
    const body = event.body ? JSON.parse(event.body) : {};
    const targetEmail = body.email || (event.queryStringParameters && event.queryStringParameters.email);

    if (!targetEmail) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Email is required" });
      return;
    }

    try {
      // Check if the user exists in the DB
      const existingUser = await sqlConnectionTableCreator`
              SELECT * FROM "users"
              WHERE user_email = ${targetEmail};
            `;

      if (existingUser.length === 0) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "User does not exist. Only registered users can be elevated to admin.",
        });
        return;
      }

      const userRoles = existingUser[0].roles;
      if (!canManage(response, scope, existingUser[0], true)) return;

      // Only promote instructors to admin (not students directly)
      if (userRoles.includes("admin")) {
        response.statusCode = 200;
        response.body = JSON.stringify({
          message: "No changes made. User is already an admin.",
        });
        return;
      }

      if (!userRoles.includes("instructor")) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "User must be an instructor before being elevated to admin.",
        });
        return;
      }

      // Replace 'instructor' with 'admin'
      const newRoles = userRoles.map((role) =>
        role === "instructor" ? "admin" : role
      );

      const updated = await sqlConnectionTableCreator`
              UPDATE "users"
              SET roles = ${newRoles}${assignOnElevation(sqlConnectionTableCreator, scope)}
              WHERE user_email = ${targetEmail}
              ${roleScope(sqlConnectionTableCreator, scope, true)}
              ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`AND roles = ${userRoles} RETURNING user_id`};
            `;
      if (!scope.superAdmin && !updated.length) return void forbidden(response);

      response.statusCode = 200;
      response.body = JSON.stringify({
        message: "User role updated to admin.",
      });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "POST /admin/lower_admin"({ event, sqlConnection: sqlConnectionTableCreator, response, userEmailAttribute: adminEmail, logger, scope }) {
    const body = event.body ? JSON.parse(event.body) : {};
    const targetEmail = body.email || (event.queryStringParameters && event.queryStringParameters.email);

    if (!targetEmail) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Email is required" });
      return;
    }

    // Prevent self-demotion
    if (targetEmail === adminEmail) {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "You cannot demote yourself from admin.",
      });
      return;
    }

    try {
      const userRoleData = await sqlConnectionTableCreator`
              SELECT roles${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`, organization_id`} FROM "users"
              WHERE user_email = ${targetEmail};
            `;

      const userRoles = userRoleData[0]?.roles;
      if (!canManage(response, scope, userRoleData[0])) return;

      if (!userRoles || !userRoles.includes("admin")) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "User is not an admin or doesn't exist.",
        });
        return;
      }

      // Replace 'admin' with 'instructor'
      const updatedRoles = userRoles.map((role) =>
        role === "admin" ? "instructor" : role
      );

      const updated = await sqlConnectionTableCreator`
              UPDATE "users"
              SET roles = ${updatedRoles}${clearIfNotStaff(sqlConnectionTableCreator, updatedRoles)}
              WHERE user_email = ${targetEmail}
              ${roleScope(sqlConnectionTableCreator, scope)}
              ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`AND roles = ${userRoles} RETURNING user_id`};
            `;
      if (!scope.superAdmin && !updated.length) return void forbidden(response);

      response.statusCode = 200;
      response.body = JSON.stringify({
        message: `User role updated to instructor for ${targetEmail}.`,
      });
    } catch (err) {
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.statusCode = 500;
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "POST /admin/update_user_token_limit"({ event, sqlConnection: sqlConnectionTableCreator, response, logger, scope }) {
    if (event.body) {
      try {
        const { user_email, token_limit } = JSON.parse(event.body);
        if (!user_email || !token_limit || token_limit < 1000) {
          response.statusCode = 400;
          response.body =
            "user_email and token_limit (min 1000) are required";
          return;
        }

        const updated = await sqlConnectionTableCreator`
              UPDATE "users"
              SET token_limit = ${token_limit}
              WHERE user_email = ${user_email}
              ${roleScope(sqlConnectionTableCreator, scope)}
              ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`
                AND roles && ARRAY['instructor', 'admin']::varchar[] RETURNING user_id`};
            `;
        if (!scope.superAdmin && !updated.length) return void forbidden(response);

        response.body = JSON.stringify({
          message: "User token limit updated successfully",
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "user_email and token_limit are required";
    }
  },

  async "POST /admin/update_all_token_limits"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (event.body) {
      try {
        const { token_limit } = JSON.parse(event.body);
        if (!token_limit || token_limit < 1000) {
          response.statusCode = 400;
          response.body = "token_limit (min 1000) is required";
          return;
        }

        await sqlConnectionTableCreator`
              UPDATE "users"
              SET token_limit = ${token_limit};
            `;

        response.body = JSON.stringify({
          message: "All user token limits updated successfully",
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "token_limit is required";
    }
  },

  async "PUT /admin/user_organization"({ event, sqlConnection: sql, response, logger }) {
    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      response.statusCode = 400;
      return { error: "Invalid JSON body" };
    }
    const { user_email, organization_id } = body ?? {};
    if (typeof user_email !== "string" || !user_email.trim() ||
        (organization_id !== null && (typeof organization_id !== "string" ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(organization_id)))) {
      response.statusCode = 400;
      return { error: "user_email and organization_id (UUID or null) are required" };
    }
    try {
      return await sql.begin(async tx => {
        const [target] = await tx`
          SELECT user_id, roles FROM users WHERE user_email = ${user_email} FOR UPDATE
        `;
        if (!target) {
          response.statusCode = 404;
          return { error: "User not found" };
        }
        if (!target.roles.some(role => role === "instructor" || role === "admin")) {
          response.statusCode = 400;
          return { error: "Only instructors and admins can be assigned to an organization" };
        }
        if (organization_id !== null) {
          const [org] = await tx`SELECT 1 FROM organizations WHERE organization_id = ${organization_id} FOR KEY SHARE`;
          if (!org) {
            response.statusCode = 404;
            return { error: "Organization not found" };
          }
        }
        const [assignment] = await tx`
          UPDATE users SET organization_id = ${organization_id} WHERE user_id = ${target.user_id}
          RETURNING user_email, organization_id
        `;
        // After acquiring the user lock, this statement also sees any concurrent
        // enrollment that committed while the move was waiting for that lock.
        const [counts] = await tx`
          WITH foreign_groups AS (
            SELECT simulation_group_id FROM simulation_groups
            WHERE organization_id IS NOT NULL AND organization_id IS DISTINCT FROM ${organization_id}::uuid
          ), removed AS (
            DELETE FROM enrollments USING foreign_groups g
            WHERE enrollments.simulation_group_id = g.simulation_group_id
              AND user_id = ${target.user_id} AND enrollment_type = 'instructor' RETURNING 1
          ), unassigned AS (
            DELETE FROM group_instructors USING foreign_groups g
            WHERE group_instructors.simulation_group_id = g.simulation_group_id AND user_id = ${target.user_id}
          )
          SELECT count(*)::int AS removed_instructor_enrollments FROM removed
        `;
        return { ...assignment, ...counts };
      });
    } catch (err) {
      logger.error("Staff organization reassignment failed", { error: err.message });
      response.statusCode = 500;
      return { error: "Internal server error" };
    }
  },
};
