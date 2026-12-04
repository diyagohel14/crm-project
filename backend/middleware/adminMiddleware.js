import jwt from "jsonwebtoken";
import { getAppConfig } from "../utils/env.js";
import { isTokenRevoked } from "../utils/tokenRevocation.js";
import { touchAuthSession } from "../services/authSessionService.js";

const config = getAppConfig();

export async function requireAdmin(req, res, next) {
  const authorization = req.get("authorization");
  const [scheme, token] = authorization?.split(" ") ?? [];

  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({ error: "Bearer token required" });
  }

  let admin;
  try {
    admin = jwt.verify(token, config.jwtSecret);
  } catch (err) {
    return res.status(401).json({
      error: err.name === "TokenExpiredError" ? "Token expired" : "Invalid token",
    });
  }

  if (admin.tokenType !== "admin") {
    return res.status(401).json({ error: "Invalid admin token" });
  }

  if (isTokenRevoked(admin.jti)) {
    return res.status(401).json({ error: "Token has been logged out" });
  }

  try {
    if (!await touchAuthSession(admin.jti, "admin")) {
      return res.status(401).json({ error: "Session expired due to inactivity" });
    }
  } catch (err) {
    console.error("[requireAdmin] failed to verify active session", err);
    return res.status(503).json({ error: "Unable to verify login session" });
  }

  req.admin = admin;
  req.authToken = token;
  next();
}
