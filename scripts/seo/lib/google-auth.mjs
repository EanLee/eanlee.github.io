import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Load Google Service Account JSON from `GOOGLE_SERVICE_ACCOUNT_JSON` (raw or base64)
 * or from `GOOGLE_APPLICATION_CREDENTIALS` file path. Returns null if not configured.
 * @param {string} [rootDir]
 * @returns {{ client_email: string, private_key: string, token_uri?: string } | null}
 */
export function loadServiceAccount(rootDir = process.cwd()) {
  const inlineRaw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (inlineRaw) {
    let jsonText = inlineRaw;
    if (!inlineRaw.startsWith("{")) {
      jsonText = Buffer.from(inlineRaw, "base64").toString("utf8");
    }
    const parsed = JSON.parse(jsonText);
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON 缺少 client_email 或 private_key");
    }
    return parsed;
  }

  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (credPath) {
    const resolved = path.isAbsolute(credPath) ? credPath : path.resolve(rootDir, credPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`找不到憑證檔案：${resolved}`);
    }
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error(`憑證檔案缺少 client_email 或 private_key：${resolved}`);
    }
    return parsed;
  }

  return null;
}

/**
 * Mint an OAuth2 access token using a Service Account RS256 JWT assertion.
 * @param {string[]} scopes
 * @param {string} [rootDir]
 * @returns {Promise<string | null>}
 */
export async function getGoogleAccessToken(scopes, rootDir = process.cwd()) {
  const sa = loadServiceAccount(rootDir);
  if (!sa) return null;

  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";

  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: scopes.join(" "),
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  const assertion = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google OAuth2 token 交換失敗 (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return data.access_token;
}
