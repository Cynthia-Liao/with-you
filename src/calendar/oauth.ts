import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { Auth, google } from "googleapis";
import type { CalendarConfig } from "./config";
import { CalendarError } from "./errors";

const eventScope = "https://www.googleapis.com/auth/calendar.events";
const busyScope = "https://www.googleapis.com/auth/calendar.events.freebusy";
const requestedScopes = [eventScope, busyScope];
const writeScopes = new Set([eventScope, "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/calendar.events.owned"]);

export function allowsEventWrites(scope: string | undefined): boolean {
  // Older credential files may omit scope. Google remains the authority in that case.
  return scope == null || scope.split(/\s+/).some((item) => writeScopes.has(item));
}
type OAuthClient = InstanceType<typeof google.auth.OAuth2>;
type Tokens = OAuthClient["credentials"];

async function createOAuthClient(credentialsPath: string): Promise<OAuthClient> {
  try {
    const { installed } = JSON.parse(await readFile(credentialsPath, "utf8"));
    if (typeof installed?.client_id !== "string" || !installed.client_id ||
        typeof installed.client_secret !== "string" || !installed.client_secret) {
      throw new Error();
    }
    return new google.auth.OAuth2(installed.client_id, installed.client_secret);
  } catch {
    throw new CalendarError("CONFIG", "Cannot read Desktop app OAuth credentials. Check GOOGLE_CALENDAR_CREDENTIALS_PATH.");
  }
}

function saveTokens(tokenPath: string, tokens: Tokens): void {
  const parent = dirname(tokenPath);
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const temporaryDirectory = mkdtempSync(join(parent, ".calendar-token-"));
    try {
      const temporaryPath = join(temporaryDirectory, "token.json");
      writeFileSync(temporaryPath, JSON.stringify(tokens), { mode: 0o600, flag: "wx" });
      renameSync(temporaryPath, tokenPath);
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  } catch {
    throw new CalendarError("CONFIG", "Cannot save Google OAuth tokens. Check GOOGLE_CALENDAR_TOKEN_PATH and file permissions.");
  }
}

export async function loadCalendarAuth(config: CalendarConfig): Promise<OAuthClient> {
  const auth = await createOAuthClient(config.credentialsPath);
  let tokens: Tokens;
  try {
    tokens = JSON.parse(await readFile(config.tokenPath, "utf8"));
    if (typeof tokens?.refresh_token !== "string" || !tokens.refresh_token) {
      throw new Error();
    }
  } catch {
    throw new CalendarError("AUTH", "Cannot read a Google refresh token. Run npm run calendar:authorize.");
  }

  auth.setCredentials(tokens);
  auth.on("tokens", (updated: Tokens) => {
    const nextTokens = { ...tokens, ...updated, refresh_token: updated.refresh_token ?? tokens.refresh_token };
    saveTokens(config.tokenPath, nextTokens);
    tokens = nextTokens;
    auth.credentials.refresh_token = nextTokens.refresh_token;
  });
  return auth;
}

export async function authorizeCalendar(config: CalendarConfig): Promise<void> {
  const auth = await createOAuthClient(config.credentialsPath);
  const { code, verifier, redirectUri } = await receiveAuthorizationCode(auth);

  let tokens: Tokens;
  try {
    ({ tokens } = await auth.getToken({ code, codeVerifier: verifier, redirect_uri: redirectUri }));
  } catch {
    throw new CalendarError("AUTH", "Google OAuth code exchange failed. Check the OAuth app settings and run calendar:authorize again.");
  }
  if (!tokens.refresh_token) {
    throw new CalendarError("AUTH", "Google did not issue a refresh token. Check consent settings and run calendar:authorize again.");
  }
  const granted = tokens.scope?.split(/\s+/);
  if (granted && !requestedScopes.every((scope) => granted.includes(scope))) {
    throw new CalendarError("AUTH", "Google did not grant both Calendar event and availability access. Run calendar:authorize again.");
  }
  saveTokens(config.tokenPath, tokens);
}

async function receiveAuthorizationCode(auth: OAuthClient) {
  const state = randomBytes(32).toString("hex");
  const challenge = await auth.generateCodeVerifierAsync();
  if (!challenge.codeChallenge) {
    throw new CalendarError("AUTH", "Cannot generate a Google OAuth PKCE challenge.");
  }
  const server = createServer();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<{ code: string; verifier: string; redirectUri: string }>((resolve, reject) => {
      const failure = () => new CalendarError("AUTH", "Google OAuth authorization did not complete. Run calendar:authorize again.");
      server.once("error", () => reject(failure()));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(failure());
          return;
        }
        const origin = `http://127.0.0.1:${address.port}`;
        const redirectUri = `${origin}/oauth2/callback`;
        const consentUrl = auth.generateAuthUrl({
          redirect_uri: redirectUri,
          scope: requestedScopes,
          access_type: "offline",
          prompt: "consent",
          state,
          code_challenge_method: Auth.CodeChallengeMethod.S256,
          code_challenge: challenge.codeChallenge,
        });
        server.on("request", (request, response) => {
          response.setHeader("Cache-Control", "no-store");
          response.setHeader("Referrer-Policy", "no-referrer");
          if (request.headers.host !== `127.0.0.1:${address.port}` ||
              request.method !== "GET" || !request.url?.startsWith("/")) {
            response.writeHead(400).end("Invalid authorization request.");
            return;
          }
          const url = new URL(origin + request.url);
          if (url.pathname === "/") {
            response.writeHead(302, { Location: consentUrl }).end();
            return;
          }
          if (url.pathname !== "/oauth2/callback" || url.searchParams.get("state") !== state) {
            response.writeHead(400).end("Invalid authorization request.");
            return;
          }
          const code = url.searchParams.get("code");
          if (url.searchParams.has("error") || !code) {
            response.writeHead(400).end("Authorization failed. Check the terminal.");
            reject(failure());
            return;
          }
          response.writeHead(200).end("Authorization response received. Check the terminal.");
          resolve({ code, verifier: challenge.codeVerifier, redirectUri });
        });
        console.log(`Open ${origin} in your browser to authorize Google Calendar event and availability access.`);
      });
      timeout = setTimeout(() => reject(failure()), 5 * 60_000);
    });
  } finally {
    clearTimeout(timeout);
    server.close();
  }
}
