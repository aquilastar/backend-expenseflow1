// backend/src/middleware/validate.js
import AppError from "../utils/AppError.js";

/**
 * Validate a request at the API boundary with Zod schemas.
 *
 *   router.post("/", protect, validate({ body: createBudgetSchema }), createBudget);
 *
 * - Each of `body`, `query`, `params` is optional; only the given parts are checked.
 * - Unknown properties are stripped (z.object's default), so clients can't
 *   mass-assign fields the schema doesn't list.
 * - The parsed, stripped values land on `req.validated.{body,query,params}`;
 *   `req.body` etc. are left untouched.
 * - Failures go to the central error handler as a 400 with
 *   `errors: [{ field, message }]`.
 */
const validate = (schemas) => (req, res, next) => {
  const validated = {};
  const errors = [];

  for (const part of ["params", "query", "body"]) {
    const schema = schemas[part];
    if (!schema) continue;

    const result = schema.safeParse(req[part] ?? {});
    if (result.success) {
      validated[part] = result.data;
    } else {
      for (const issue of result.error.issues) {
        errors.push({
          field: issue.path.length > 0 ? issue.path.join(".") : part,
          message: issue.message,
        });
      }
    }
  }

  if (errors.length > 0) {
    return next(new AppError("Validation failed", 400, errors));
  }

  req.validated = validated;
  next();
};

export default validate;
