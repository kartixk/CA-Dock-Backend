// Public interface of the auth module.
export { authRoutes, codeSchema, passwordSchema, profile } from "./routes.js";
export { consumeCode, issueCode, type OtpDeps } from "./otp.js";
export {
  csrfOf,
  endSessions,
  readCookie,
  requireSession,
  startSession,
  type SessionConfig,
} from "./sessions.js";
