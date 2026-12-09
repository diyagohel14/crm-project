import cors from "cors";

export function createCorsMiddleware(origins = process.env.CORS_ORIGINS) {
  const allowedOrigins = (origins || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  return cors({
    origin: allowedOrigins.length ? allowedOrigins : false,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
    exposedHeaders: ["Content-Disposition"], // lets the frontend read the file name of Excel downloads
    maxAge: 86400,
  });
}
