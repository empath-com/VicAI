class OperationalError extends Error {
  constructor(message, statusCode, code) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
  }
}

class BadRequestError extends OperationalError {
  constructor(message = "Bad request") {
    super(message, 400, "BAD_REQUEST");
  }
}

class UnauthorizedError extends OperationalError {
  constructor(message = "Unauthorized") {
    super(message, 401, "UNAUTHORIZED");
  }
}

class NotFoundError extends OperationalError {
  constructor(message = "Not found") {
    super(message, 404, "NOT_FOUND");
  }
}

class InternalServerError extends OperationalError {
  constructor(message = "Internal server error") {
    super(message, 500, "INTERNAL_SERVER_ERROR");
  }
}

function toOperationalError(error) {
  if (error instanceof OperationalError) return error;
  // The monoliths serialize unhandled route errors as a JSON string with HTTP 400.
  return new OperationalError(error?.message ?? "Internal server error", 400, "UNHANDLED_ROUTE_ERROR");
}

function makeErrorBody(error) {
  return JSON.stringify(error.code === "UNHANDLED_ROUTE_ERROR" ? error.message : { error: error.message });
}

module.exports = {
  OperationalError, BadRequestError, UnauthorizedError, NotFoundError,
  InternalServerError, toOperationalError, makeErrorBody,
};
