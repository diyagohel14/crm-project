import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createCorsMiddleware } from "../middleware/cors.js";

async function createTestServer(t, origins) {
  const app = express();
  app.use(createCorsMiddleware(origins));
  app.post("/api/admin/login", (req, res) => res.sendStatus(200));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}/api/admin/login`;
}

test("CORS allows the configured frontend origin and login preflight headers", async (t) => {
  const origin = "https://erp-dashboard-brown.vercel.app";
  const url = await createTestServer(t, `${origin}, https://another.example`);
  const response = await fetch(url, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.match(response.headers.get("access-control-allow-methods"), /POST/);
  assert.match(response.headers.get("access-control-allow-headers"), /Authorization/i);
  assert.match(response.headers.get("access-control-allow-headers"), /Content-Type/i);
});

test("CORS does not allow an unconfigured frontend origin", async (t) => {
  const url = await createTestServer(t, "https://erp-dashboard-brown.vercel.app");
  const response = await fetch(url, {
    method: "OPTIONS",
    headers: {
      Origin: "https://untrusted.example",
      "Access-Control-Request-Method": "POST",
    },
  });

  assert.equal(response.headers.get("access-control-allow-origin"), null);
});
