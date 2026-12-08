import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { backfillConversationFiles } from "../server/src/db/schema.js";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const SERVER_ENTRY = path.join(ROOT_DIR, "server", "dist", "index.js");
const serverRequire = createRequire(path.join(ROOT_DIR, "server", "package.json"));
const Database = serverRequire("better-sqlite3") as new (
  filename: string,
  options?: { readonly?: boolean },
) => {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: number };
  };
  exec(sql: string): void;
  close(): void;
};

const { WebSocket } = serverRequire("ws") as {
  WebSocket: new (
    address: string,
    options?: { headers?: Record<string, string> },
  ) => {
    readyState: number;
    send(data: string): void;
    ping(data: string): void;
    once(event: "pong", cb: () => void): void;
    close(code?: number, reason?: string): void;
    on(event: "open", cb: () => void): void;
    on(event: "message", cb: (data: Buffer) => void): void;
    on(event: "close", cb: (code: number, reason: Buffer) => void): void;
    on(event: "error", cb: (err: Error) => void): void;
    on(event: "unexpected-response", cb: (req: unknown, res: { statusCode?: number }) => void): void;
  };
};

interface TestOutcome {
  name: string;
  passed: boolean;
  detail?: string;
}

const outcomes: TestOutcome[] = [];

function recordPass(name: string, detail?: string): void {
  outcomes.push({ name, passed: true, detail });
  console.log(`PASS: ${name}${detail ? ` (${detail})` : ""}`);
}

function recordFail(name: string, err: unknown): void {
  const msg = err instanceof Error ? err.stack || err.message : String(err);
  outcomes.push({ name, passed: false, detail: msg });
  console.error(`FAIL: ${name}\n  ${msg}`);
}

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    recordPass(name);
  } catch (err) {
    recordFail(name, err);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to acquire ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function generateEd25519Pair(): {
  privatePem: string;
  publicKeyBase64: string;
  publicKeyObj: crypto.KeyObject;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const rawPub = Buffer.from(spkiDer).subarray(-32);
  return {
    privatePem,
    publicKeyBase64: rawPub.toString("base64"),
    publicKeyObj: publicKey,
  };
}

interface SpawnedServer {
  baseUrl: string;
  port: number;
  dbPath: string;
  proc: ChildProcess;
  logs: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop(): Promise<void>;
}

async function startIsolatedServer(opts: {
  tmpDir: string;
  label: string;
  ownerEmail: string;
  ownerPassword: string;
  signingSecret: string;
  patchPrivatePem: string;
  patchPublicBase64: string;
  extraEnv?: Record<string, string>;
}): Promise<SpawnedServer> {
  const port = await getFreePort();
  const dbPath = path.join(opts.tmpDir, `${opts.label}.db`);
  const missingPemPath = path.join(opts.tmpDir, `${opts.label}-no-file.pem`);
  const logs: string[] = [];

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    RELAY_DB_PATH: dbPath,
    OWNER_EMAIL: opts.ownerEmail,
    OWNER_PASSWORD: opts.ownerPassword,
    OWNER_PASSWORD_HASH: "",
    OWNER_DISPLAY_NAME: "AcceptanceOwner",
    RELAY_OWNER_ID: "",
    PUBLIC_BASE_URL: "",
    FREEZE_SUBMIT: "false",
    RELAY_SIGNING_SECRET: opts.signingSecret,
    PATCH_PRIVATE_KEY: opts.patchPrivatePem,
    PATCH_PUBLIC_KEY: opts.patchPublicBase64,
    PATCH_PRIVATE_KEY_PATH: missingPemPath,
    ...(opts.extraEnv ?? {}),
  };

  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT_DIR,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  proc.on("error", () => {
    // Prevent unhandled child IPC/spawn errors during teardown.
  });
  proc.stdout?.on("data", (chunk: Buffer) => {
    logs.push(chunk.toString("utf8"));
  });
  proc.stderr?.on("data", (chunk: Buffer) => {
    logs.push(chunk.toString("utf8"));
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      proc.once("exit", (code, signal) => resolve({ code, signal }));
    },
  );

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Server ${opts.label} exited prematurely (${proc.exitCode}): ${logs.join("")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // still booting
    }
    await sleep(50);
  }
  if (!ready) {
    proc.kill("SIGKILL");
    throw new Error(`Server ${opts.label} did not become healthy in time:\n${logs.join("")}`);
  }

  return {
    baseUrl,
    port,
    dbPath,
    proc,
    logs,
    exited,
    async stop() {
      if (proc.exitCode !== null) return;
      if (process.platform === "win32") {
        if (proc.connected) {
          try {
            proc.send("SIGTERM", () => {
              // ignore IPC send errors if child is already exiting
            });
          } catch {
            proc.kill();
          }
        } else {
          proc.kill();
        }
      } else {
        proc.kill("SIGTERM");
      }
      const res = await Promise.race([
        exited,
        sleep(5000).then(() => null),
      ]);
      if (res === null && proc.exitCode === null) {
        proc.kill("SIGKILL");
        await exited;
      }
    },
  };
}

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

async function httpJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; headers: Headers; body: unknown; raw: string }> {
  const res = await fetch(url, init);
  const raw = await res.text();
  let body: unknown = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = raw;
  }
  return { status: res.status, headers: res.headers, body, raw };
}

function extractCookieValue(resHeaders: Headers, cookieName: string): string | null {
  const setCookie = resHeaders.get("set-cookie");
  if (!setCookie) return null;
  const m = new RegExp(`${cookieName}=([^;]+)`).exec(setCookie);
  return m ? decodeURIComponent(m[1]!) : null;
}

function sha256BufHex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function loginOwner(
  baseUrl: string,
  email: string,
  password: string,
): Promise<string> {
  const res = await httpJson(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200, `loginOwner failed: ${res.raw}`);
  return (res.body as { token: string }).token;
}

async function seedMuseOn(
  baseUrl: string,
  bearerToken: string,
  name: string,
): Promise<{ recipient: string; token: string; name: string }> {
  const recipient = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString("hex");
  const r = await httpJson(`${baseUrl}/api/muses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      recipient,
      name,
      token_hash: sha256Hex(token),
    }),
  });
  assert.equal(r.status, 201, `seedMuseOn(${name}) failed: ${r.raw}`);
  return { recipient, token, name };
}

interface WsTestClient {
  ws: InstanceType<typeof WebSocket>;
  frames: Array<Record<string, unknown>>;
  nextFrame(
    pred: (f: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  drainFrames(pred: (f: Record<string, unknown>) => boolean): Array<Record<string, unknown>>;
  sendJson(payload: Record<string, unknown>): void;
  closeAndWait(): Promise<void>;
}

function openWsClient(
  baseUrl: string,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<WsTestClient> {
  const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}/functions/v1/ws`;
  const frames: Array<Record<string, unknown>> = [];
  const waiters: Array<(f: Record<string, unknown>) => boolean> = [];

  return new Promise<WsTestClient>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, {
      headers: { "x-relay-token": token, ...extraHeaders },
    });
    let settled = false;
    let isClosed = false;
    let closeResolvers: Array<() => void> = [];

    ws.on("message", (buf: Buffer) => {
      const f = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i]!(f)) {
          waiters.splice(i, 1);
          return;
        }
      }
      frames.push(f);
    });

    ws.on("close", () => {
      isClosed = true;
      for (const res of closeResolvers) res();
      closeResolvers = [];
    });

    ws.on("unexpected-response", (_req, res) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Unexpected WS response: ${res.statusCode ?? 0}`));
      }
    });

    ws.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    ws.on("open", () => {
      if (settled) return;
      settled = true;
      resolve({
        ws,
        frames,
        nextFrame(pred, timeoutMs = 5000) {
          const idx = frames.findIndex(pred);
          if (idx >= 0) {
            return Promise.resolve(frames.splice(idx, 1)[0]!);
          }
          return new Promise((resFrame, rejFrame) => {
            const timer = setTimeout(() => {
              const wIdx = waiters.indexOf(handler);
              if (wIdx >= 0) waiters.splice(wIdx, 1);
              rejFrame(new Error("Timed out waiting for WS frame"));
            }, timeoutMs);
            const handler = (f: Record<string, unknown>) => {
              if (!pred(f)) return false;
              clearTimeout(timer);
              resFrame(f);
              return true;
            };
            waiters.push(handler);
          });
        },
        drainFrames(pred) {
          const matched: Array<Record<string, unknown>> = [];
          for (let i = frames.length - 1; i >= 0; i--) {
            if (pred(frames[i]!)) {
              matched.unshift(frames.splice(i, 1)[0]!);
            }
          }
          return matched;
        },
        sendJson(payload) {
          ws.send(JSON.stringify(payload));
        },
        closeAndWait() {
          if (isClosed) return Promise.resolve();
          return new Promise<void>((resClose) => {
            closeResolvers.push(resClose);
            ws.close();
          });
        },
      });
    });
  });
}

async function main(): Promise<void> {
  assert.ok(
    fs.existsSync(SERVER_ENTRY),
    `Built server entry not found at ${SERVER_ENTRY}. Run 'npm run build' first.`,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-acc-"));
  const servers: SpawnedServer[] = [];

  try {
    const ownerEmail = `owner-${crypto.randomBytes(4).toString("hex")}@local.test`;
    const initialPassword = `InitPass-${crypto.randomBytes(8).toString("hex")}`;
    const rotatedPassword = `RotPass-${crypto.randomBytes(8).toString("hex")}`;
    const signingSecret = crypto.randomBytes(32).toString("hex");
    const ed25519 = generateEd25519Pair();

    // =========================================================================
    // 1. Build & Zero-Legacy Static Check + Handbook Compliance
    // =========================================================================
    await test("1a. Zero supabase/dropbox references in dashboard/src/", () => {
      const files = walkFiles(path.join(ROOT_DIR, "dashboard", "src"), [".ts", ".tsx"]);
      assert.ok(files.length > 0, "Expected dashboard/src files");
      for (const f of files) {
        const content = fs.readFileSync(f, "utf8");
        assert.equal(
          /supabase|dropbox/i.test(content),
          false,
          `Found legacy supabase/dropbox reference in ${f}`,
        );
      }
    });

    await test("1b. Zero supabase/dropbox references in runtime server/src/ (except schema.ts migration)", () => {
      const files = walkFiles(path.join(ROOT_DIR, "server", "src"), [".ts"]);
      assert.ok(files.length > 0, "Expected server/src files");
      const schemaFile = path.resolve(ROOT_DIR, "server", "src", "db", "schema.ts");
      for (const f of files) {
        const content = fs.readFileSync(f, "utf8");
        if (path.resolve(f) === schemaFile) {
          const migMarker = "function migrateLegacyColumnsAndJson";
          const migIdx = content.indexOf(migMarker);
          assert.ok(migIdx > 0, "Expected migrateLegacyColumnsAndJson in schema.ts");
          const beforeMigration = content.slice(0, migIdx);
          assert.equal(
            /supabase|dropbox/i.test(beforeMigration),
            false,
            "Found legacy supabase/dropbox reference outside migrateLegacyColumnsAndJson in schema.ts",
          );
          assert.equal(
            /supabase/i.test(content),
            false,
            "Found supabase reference in schema.ts",
          );
        } else {
          assert.equal(
            /supabase|dropbox/i.test(content),
            false,
            `Found legacy supabase/dropbox reference in ${f}`,
          );
        }
      }
    });

    await test("1c. Muse Handbook compliance & zero legacy refs in instructions.ts, groups.ts & v2.0.0 patch", () => {
      const instrText = fs.readFileSync(
        path.join(ROOT_DIR, "dashboard", "src", "lib", "instructions.ts"),
        "utf8",
      );
      const groupsText = fs.readFileSync(
        path.join(ROOT_DIR, "server", "src", "relay", "groups.ts"),
        "utf8",
      );
      const v2PatchText = fs.readFileSync(
        path.join(ROOT_DIR, "docs", "patches", "v2.0.0", "muse.md"),
        "utf8",
      );

      assert.equal(
        /dropbox|supabase/i.test(instrText),
        false,
        "Found legacy dropbox/supabase reference in instructions.ts",
      );
      assert.equal(
        /dropbox|supabase/i.test(v2PatchText),
        false,
        "Found legacy dropbox/supabase reference in docs/patches/v2.0.0/muse.md",
      );
      assert.equal(
        /\bmuse\b|\bbot\b|handbook|chapter|old relay|clean up your old/i.test(v2PatchText),
        false,
        "Found forbidden handbook/muse/bot wording in docs/patches/v2.0.0/muse.md",
      );

      // Extract the template literal in buildInstructions
      const templateMatch = instrText.match(/return `([\s\S]*)`;\s*\}\s*$/);
      assert.ok(templateMatch, "Expected template literal in instructions.ts");
      const prose = templateMatch[1]!;
      const agentProse = prose
        .replace(/"owner"\|"muse"/g, "")
        .replaceAll("https://github.com/phuongdev89/muse-relay-helper", "")
        .replaceAll("https://github.com/phuongdev89/muse-webapp-relay-watcher", "");
      assert.equal(/\bmuse\b/i.test(agentProse), false, "Found 'muse' in instructions prose");
      assert.ok(
        prose.includes("https://github.com/phuongdev89/muse-webapp-relay-watcher"),
        "Expected muse-webapp-relay-watcher repo URL in instructions.ts",
      );
      assert.equal(/\bbot\b/i.test(prose), false, "Found 'bot' in instructions prose");
      assert.equal(/handbook|chapter|old relay|clean up your old/i.test(prose), false, "Found forbidden handbook/old-relay wording");
      // Ensure groups.ts buildGroupRules uses 'agent', not 'Muse' or 'bot' or legacy storage wording
      const rulesStart = groupsText.indexOf("export function buildGroupRules");
      const rulesEnd = groupsText.indexOf("function parseTimeMs", rulesStart);
      assert.ok(rulesStart >= 0 && rulesEnd > rulesStart, "Expected buildGroupRules range");
      const rulesBlock = groupsText.slice(rulesStart, rulesEnd);
      assert.equal(/\bmuse\b|\bbot\b/i.test(rulesBlock), false, "Found 'Muse' or 'bot' in buildGroupRules");
      assert.equal(/dropbox|supabase/i.test(rulesBlock), false, "Found legacy dropbox/supabase in buildGroupRules");
      assert.ok(rulesBlock.includes("agent"), "buildGroupRules must address participants as 'agent'");
    });

    // Boot primary isolated server
    const srv1 = await startIsolatedServer({
      tmpDir,
      label: "primary",
      ownerEmail,
      ownerPassword: initialPassword,
      signingSecret,
      patchPrivatePem: ed25519.privatePem,
      patchPublicBase64: ed25519.publicKeyBase64,
    });
    servers.push(srv1);

    // =========================================================================
    // 2. Auth, CSRF & Rate-Limit
    // =========================================================================
    let ownerToken = "";
    let ownerCookie = "";

    await test("2a. GET /api/config returns clean local gateway config without legacy keys", async () => {
      const r = await httpJson(`${srv1.baseUrl}/api/config`);
      assert.equal(r.status, 200);
      const b = r.body as Record<string, unknown>;
      assert.equal(typeof b.publicBaseUrl, "string");
      assert.equal(b.ownerDisplayName, "AcceptanceOwner");
      assert.equal(b.fileStorage, "gateway");
      assert.equal(b.authConfigured, true);
      assert.equal(b.patchPublicKey, ed25519.publicKeyBase64);
      assert.deepEqual(Object.keys(b).sort(), [
        "authConfigured",
        "fileStorage",
        "ownerDisplayName",
        "patchPublicKey",
        "publicBaseUrl",
      ]);
      assert.equal(Object.keys(b).some((k) => /supabase|dropbox/i.test(k)), false);
    });

    await test("2b. Unauthenticated GET /api/muses -> 401", async () => {
      const r = await httpJson(`${srv1.baseUrl}/api/muses`);
      assert.equal(r.status, 401);
    });

    await test("2c. Valid login sets mr_session cookie + token; /api/auth/me -> 200; Bearer works", async () => {
      const r = await httpJson(`${srv1.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: initialPassword }),
      });
      assert.equal(r.status, 200, r.raw);
      const b = r.body as { token?: string; user?: { email?: string } };
      assert.ok(typeof b.token === "string" && b.token.length >= 20);
      assert.equal(b.user?.email, ownerEmail);
      const cookie = extractCookieValue(r.headers, "mr_session");
      assert.ok(cookie && cookie === b.token, "Expected mr_session HttpOnly cookie");
      ownerToken = b.token;
      ownerCookie = cookie;

      const me = await httpJson(`${srv1.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(me.status, 200);

      const proj = await httpJson(`${srv1.baseUrl}/api/projects`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Bearer Auth Check" }),
      });
      assert.equal(proj.status, 201);
    });

    await test("2d. Cookie-only CSRF protections (foreign Origin / missing X-Requested-With -> 403; same-origin -> 201)", async () => {
      const spoofed = await httpJson(`${srv1.baseUrl}/api/projects`, {
        method: "POST",
        headers: {
          Cookie: `mr_session=${ownerCookie}`,
          Origin: "https://evil.example",
          "X-Requested-With": "fetch",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "CSRF Spoof" }),
      });
      assert.equal(spoofed.status, 403);
      assert.equal((spoofed.body as { error?: string }).error, "csrf_rejected");

      const bareCookie = await httpJson(`${srv1.baseUrl}/api/projects`, {
        method: "POST",
        headers: {
          Cookie: `mr_session=${ownerCookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "CSRF Bare" }),
      });
      assert.equal(bareCookie.status, 403);
      assert.equal((bareCookie.body as { error?: string }).error, "csrf_rejected");

      const sameOrigin = await httpJson(`${srv1.baseUrl}/api/projects`, {
        method: "POST",
        headers: {
          Cookie: `mr_session=${ownerCookie}`,
          Origin: srv1.baseUrl,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Same Origin Project" }),
      });
      assert.equal(sameOrigin.status, 201);
    });

    await test("2e. Password rotation invalidates old password and succeeds with new password", async () => {
      const rot = await httpJson(`${srv1.baseUrl}/api/auth/password`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          currentPassword: initialPassword,
          newPassword: rotatedPassword,
        }),
      });
      assert.equal(rot.status, 200);

      const oldLogin = await httpJson(`${srv1.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: initialPassword }),
      });
      assert.equal(oldLogin.status, 401);

      const newLogin = await httpJson(`${srv1.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: rotatedPassword }),
      });
      assert.equal(newLogin.status, 200);
      ownerToken = (newLogin.body as { token: string }).token;
      ownerCookie = ownerToken;
    });

    await test("2f. Logout revokes session immediately (/api/auth/me -> 401)", async () => {
      const tempLogin = await httpJson(`${srv1.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: rotatedPassword }),
      });
      assert.equal(tempLogin.status, 200);
      const tempToken = (tempLogin.body as { token: string }).token;

      const logoutRes = await httpJson(`${srv1.baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tempToken}` },
      });
      assert.equal(logoutRes.status, 200);

      const meAfter = await httpJson(`${srv1.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${tempToken}` },
      });
      assert.equal(meAfter.status, 401);
    });

    // Helper for owner-authed JSON calls
    const ownerHeaders = () => ({
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
    });

    await test("2g. POST /api/muses creates an agent without dropbox_root and GET /api/muses omits it", async () => {
      const rec = crypto.randomUUID().toLowerCase();
      const tok = crypto.randomBytes(32).toString("hex");
      const rCreate = await httpJson(`${srv1.baseUrl}/api/muses`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: rec,
          name: "CleanV2Agent",
          token_hash: sha256Hex(tok),
        }),
      });
      assert.equal(rCreate.status, 201, rCreate.raw);
      const created = (rCreate.body as { data: Record<string, unknown> }).data;
      assert.equal(created.recipient, rec);
      assert.equal(created.name, "CleanV2Agent");
      assert.equal("dropbox_root" in created, false, "POST /api/muses must not return dropbox_root");

      const rList = await httpJson(`${srv1.baseUrl}/api/muses`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(rList.status, 200, rList.raw);
      const rows = (rList.body as { data: Array<Record<string, unknown>> }).data;
      const found = rows.find((m) => m.recipient === rec);
      assert.ok(found, "Created agent must appear in GET /api/muses");
      for (const row of rows) {
        assert.equal("dropbox_root" in row, false, "GET /api/muses must not expose dropbox_root");
      }

      const del = await httpJson(`${srv1.baseUrl}/api/agents/muses/${rec}`, {
        method: "DELETE",
        headers: ownerHeaders(),
      });
      assert.equal(del.status, 200);
    });

    await test("2h. SQLite legacy migration migrates pre-rename DB cleanly without data loss", async () => {
      const legacyDbPath = path.join(tmpDir, "legacy-migration.db");
      const legacyDb = new Database(legacyDbPath);
      const schemaMod = (await import(
        pathToFileURL(path.join(ROOT_DIR, "server", "dist", "db", "schema.js")).href
      )) as { initSchema(db: unknown): void };

      const ownerId = crypto.randomUUID();
      const muse1Id = crypto.randomUUID();
      const muse1Rec = crypto.randomUUID();
      const muse1TokenHash = sha256Hex("legacy-muse-1");
      const muse2Id = crypto.randomUUID();
      const muse2Rec = crypto.randomUUID();
      const muse2TokenHash = sha256Hex("legacy-muse-2");
      const projId = crypto.randomUUID();
      const convId = crypto.randomUUID();
      const oaMsgId = crypto.randomUUID();
      const msgId = crypto.randomUUID();
      const resId = crypto.randomUUID();
      const grpId = crypto.randomUUID();
      const toolProjId = crypto.randomUUID();
      const genJobId = crypto.randomUUID();

      try {
        legacyDb.exec(`
          PRAGMA foreign_keys = ON;
          CREATE TABLE relay_muses (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            recipient TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            token_hash TEXT,
            dropbox_root TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            last_claim_at TEXT,
            setup_done INTEGER NOT NULL DEFAULT 0,
            first_connected_at TEXT,
            last_result_at TEXT,
            token_rotated_at TEXT,
            email_owner TEXT,
            cap_chat INTEGER NOT NULL DEFAULT 1,
            cap_image INTEGER NOT NULL DEFAULT 1,
            cap_video INTEGER NOT NULL DEFAULT 1,
            relay_version TEXT,
            patch_seq INTEGER,
            relay_features TEXT,
            relay_code_sha256 TEXT,
            version_checked_at TEXT,
            patch_token_hash TEXT
          );
          CREATE TABLE relay_projects (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE relay_groups (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            name TEXT NOT NULL,
            rules TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE relay_conversations (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES relay_projects(id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            title TEXT NOT NULL,
            mode TEXT NOT NULL,
            group_id TEXT REFERENCES relay_groups(id) ON DELETE SET NULL,
            participants TEXT NOT NULL DEFAULT '[]',
            system_prompt TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE relay_openai_messages (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL REFERENCES relay_conversations(id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            role TEXT NOT NULL,
            agent_ref TEXT,
            agent_name TEXT NOT NULL,
            content TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'done',
            error TEXT,
            dropbox_paths TEXT NOT NULL DEFAULT '[]',
            reply_to TEXT,
            turn INTEGER,
            claimed_at TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE relay_messages (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            recipient TEXT NOT NULL,
            action TEXT NOT NULL,
            params TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            nonce TEXT NOT NULL UNIQUE,
            expires_at TEXT NOT NULL,
            expires_at_unix INTEGER NOT NULL,
            signature TEXT NOT NULL,
            claim_id TEXT,
            claim_expires_at TEXT,
            claimed_at TEXT,
            completed_at TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE relay_results (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL UNIQUE REFERENCES relay_messages(id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            status TEXT NOT NULL,
            output TEXT NOT NULL DEFAULT '{"dropbox_paths":[],"notes":null}',
            error TEXT,
            claim_id TEXT,
            payload_sha256 TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE relay_tool_projects (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            tool_id TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            openai_agent_id TEXT NOT NULL,
            muse_recipients_json TEXT NOT NULL,
            state_json TEXT NOT NULL DEFAULT '{}',
            state_revision INTEGER NOT NULL DEFAULT 0,
            rr_cursors_json TEXT NOT NULL DEFAULT '{"image":0,"video":0,"chat":0}',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE relay_tool_generation_jobs (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            scene_index INTEGER NOT NULL,
            node_type TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            expected_count INTEGER NOT NULL DEFAULT 1,
            results_json TEXT NOT NULL DEFAULT '[]',
            jobs_meta_json TEXT NOT NULL DEFAULT '[]',
            last_state_revision INTEGER NOT NULL DEFAULT 0,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);

        legacyDb
          .prepare(
            `INSERT INTO relay_muses
               (id, owner_id, recipient, name, token_hash, dropbox_root, last_claim_at, setup_done, first_connected_at, email_owner, relay_version, patch_seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            muse1Id,
            ownerId,
            muse1Rec,
            "LegacyMuseOne",
            muse1TokenHash,
            "/legacy-one/",
            "2026-11-29T00:00:00.000Z",
            1,
            "2026-11-29T00:00:00.000Z",
            "legacy1@local.test",
            "1.1.2",
            3,
          );
        legacyDb
          .prepare(
            `INSERT INTO relay_muses
               (id, owner_id, recipient, name, token_hash, dropbox_root)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(muse2Id, ownerId, muse2Rec, "LegacyMuseTwo", muse2TokenHash, "/legacy-two/");

        legacyDb
          .prepare("INSERT INTO relay_projects (id, owner_id, name) VALUES (?, ?, ?)")
          .run(projId, ownerId, "LegacyProject");
        legacyDb
          .prepare("INSERT INTO relay_groups (id, owner_id, name, rules) VALUES (?, ?, ?, ?)")
          .run(
            grpId,
            ownerId,
            "LegacyGroup",
            "gửi Dropbox path.\n- reference_dropbox_paths trong claim nhóm là tài nguyên agent khác chuyển cho bạn qua cầu relay, file nằm trong Dropbox của bạn, tải trực tiếp.",
          );
        legacyDb
          .prepare(
            "INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, group_id) VALUES (?, ?, ?, ?, 'mixed', ?)",
          )
          .run(convId, projId, ownerId, "LegacyConv", grpId);

        legacyDb
          .prepare(
            `INSERT INTO relay_openai_messages
               (id, conversation_id, owner_id, role, agent_name, content, dropbox_paths)
             VALUES (?, ?, ?, 'agent', 'LegacyGPT', 'Legacy OA content', ?)`,
          )
          .run(oaMsgId, convId, ownerId, JSON.stringify(["gw://oa-file/img.png"]));

        legacyDb
          .prepare(
            `INSERT INTO relay_messages
               (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature)
             VALUES (?, ?, ?, 'image', ?, 'done', ?, ?, ?, 'sig')`,
          )
          .run(
            msgId,
            ownerId,
            muse1Rec,
            JSON.stringify({
              prompt: "Legacy prompt preserved",
              aspect_ratio: "1:1",
              reference_dropbox_paths: ["gw://ref-1/a.png"],
              reference_storage_paths: ["legacy-bucket/b.png"],
            }),
            crypto.randomUUID(),
            "2026-12-31T00:00:00.000Z",
            1798675200,
          );

        legacyDb
          .prepare(
            `INSERT INTO relay_results (id, message_id, owner_id, status, output)
             VALUES (?, ?, ?, 'done', ?)`,
          )
          .run(
            resId,
            msgId,
            ownerId,
            JSON.stringify({
              dropbox_paths: ["gw://res-1/out.png"],
              notes: "legacy note",
              text: "legacy result text",
            }),
          );

        const nowIso = new Date().toISOString();
        legacyDb
          .prepare(
            `INSERT INTO relay_tool_projects
               (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
             VALUES (?, ?, 'tool-1', 'LegacyToolProj', 'oa-1', '[]', ?, ?, ?)`,
          )
          .run(
            toolProjId,
            ownerId,
            JSON.stringify({
              characters: [{ dropbox_path: "gw://char-1/hero.png", dropbox_paths: ["gw://char-1/hero.png"] }],
            }),
            nowIso,
            nowIso,
          );
        legacyDb
          .prepare(
            `INSERT INTO relay_tool_generation_jobs
               (id, project_id, owner_id, scene_index, node_type, kind, status, results_json, created_at, updated_at)
             VALUES (?, ?, ?, 0, 'scene', 'image', 'done', ?, ?, ?)`,
          )
          .run(
            genJobId,
            toolProjId,
            ownerId,
            JSON.stringify([{ dropbox_path: "gw://job-1/frame.png" }]),
            nowIso,
            nowIso,
          );

        // Run initSchema twice to prove migration + idempotency
        schemaMod.initSchema(legacyDb);
        schemaMod.initSchema(legacyDb);

        // 1. relay_muses rebuilt without dropbox_root, rows & triggers intact
        const museCols = (legacyDb.prepare("PRAGMA table_info(relay_muses)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        );
        assert.equal(museCols.includes("dropbox_root"), false, "dropbox_root column must be dropped");
        const museRows = legacyDb
          .prepare("SELECT id, recipient, name, token_hash, email_owner, setup_done, relay_version, patch_seq FROM relay_muses ORDER BY name ASC")
          .all() as Array<Record<string, unknown>>;
        assert.equal(museRows.length, 2);
        assert.deepEqual(museRows[0], {
          id: muse1Id,
          recipient: muse1Rec,
          name: "LegacyMuseOne",
          token_hash: muse1TokenHash,
          email_owner: "legacy1@local.test",
          setup_done: 1,
          relay_version: "1.1.2",
          patch_seq: 3,
        });
        assert.equal(museRows[1]?.id, muse2Id);
        assert.equal(museRows[1]?.setup_done, 0);

        // Verify connection-state trigger survived table rebuild
        legacyDb
          .prepare("UPDATE relay_muses SET last_claim_at = ? WHERE id = ?")
          .run("2026-12-01T00:00:00.000Z", muse2Id);
        const muse2After = legacyDb
          .prepare("SELECT setup_done, first_connected_at FROM relay_muses WHERE id = ?")
          .get(muse2Id) as { setup_done: number; first_connected_at: string | null };
        assert.equal(muse2After.setup_done, 1);
        assert.equal(muse2After.first_connected_at, "2026-12-01T00:00:00.000Z");

        // 2. relay_openai_messages renamed dropbox_paths -> file_paths
        const oaCols = (legacyDb.prepare("PRAGMA table_info(relay_openai_messages)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        );
        assert.equal(oaCols.includes("dropbox_paths"), false);
        assert.equal(oaCols.includes("file_paths"), true);
        const oaRow = legacyDb
          .prepare("SELECT content, file_paths FROM relay_openai_messages WHERE id = ?")
          .get(oaMsgId) as { content: string; file_paths: string };
        assert.equal(oaRow.content, "Legacy OA content");
        assert.deepEqual(JSON.parse(oaRow.file_paths), ["gw://oa-file/img.png"]);

        // 3. relay_results.output dropbox_paths -> file_paths
        const resRow = legacyDb
          .prepare("SELECT output FROM relay_results WHERE id = ?")
          .get(resId) as { output: string };
        const migratedOut = JSON.parse(resRow.output) as Record<string, unknown>;
        assert.deepEqual(migratedOut, {
          file_paths: ["gw://res-1/out.png"],
          notes: "legacy note",
          text: "legacy result text",
        });
        assert.equal("dropbox_paths" in migratedOut, false);

        // 4. relay_messages.params reference_dropbox_paths -> reference_file_paths & drops reference_storage_paths
        const msgRow = legacyDb
          .prepare("SELECT params FROM relay_messages WHERE id = ?")
          .get(msgId) as { params: string };
        const migratedParams = JSON.parse(msgRow.params) as Record<string, unknown>;
        assert.deepEqual(migratedParams, {
          prompt: "Legacy prompt preserved",
          aspect_ratio: "1:1",
          reference_file_paths: ["gw://ref-1/a.png"],
        });
        assert.equal("reference_dropbox_paths" in migratedParams, false);
        assert.equal("reference_storage_paths" in migratedParams, false);

        // 5. tool JSON & group rules migrated
        const tpRow = legacyDb
          .prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?")
          .get(toolProjId) as { state_json: string };
        assert.deepEqual(JSON.parse(tpRow.state_json), {
          characters: [{ file_path: "gw://char-1/hero.png", file_paths: ["gw://char-1/hero.png"] }],
        });
        const gjRow = legacyDb
          .prepare("SELECT results_json FROM relay_tool_generation_jobs WHERE id = ?")
          .get(genJobId) as { results_json: string };
        assert.deepEqual(JSON.parse(gjRow.results_json), [{ file_path: "gw://job-1/frame.png" }]);
        const grpRow = legacyDb
          .prepare("SELECT rules FROM relay_groups WHERE id = ?")
          .get(grpId) as { rules: string };
        assert.equal(/dropbox/i.test(grpRow.rules), false);
        assert.ok(grpRow.rules.includes("reference_file_paths"));
        assert.ok(grpRow.rules.includes("Gateway"));
      } finally {
        legacyDb.close();
      }
    });

    async function seedMuse(name: string): Promise<{
      recipient: string;
      token: string;
      name: string;
    }> {
      const recipient = crypto.randomUUID();
      const token = crypto.randomBytes(32).toString("hex");
      const r = await httpJson(`${srv1.baseUrl}/api/muses`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient,
          name,
          token_hash: sha256Hex(token),
        }),
      });
      assert.equal(r.status, 201, `seedMuse(${name}) failed: ${r.raw}`);
      return { recipient, token, name };
    }

    // =========================================================================
    // 3. Muse 401 Flood Limiter (on srv2 later OR wait — flood limiter is per IP
    //    with 60s window! Let's run flood limiter on srv2 OR after Muse tests so
    //    127.0.0.1 doesn't affect anything? Actually flood limiter ONLY triggers on
    //    BAD tokens via sendUnauthorized()! Good tokens never hit sendUnauthorized!)
    // =========================================================================
    await test("3. Muse 401 flood limiter returns 401 then 429 with 0 DB writes", async () => {
      const hbMuse = await seedMuse("FloodCheckMuse");
      // First establish a baseline last_claim_at
      const initClaim = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": hbMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(initClaim.status, 200);

      const dbBefore = new Database(srv1.dbPath, { readonly: true });
      const rowBefore = dbBefore
        .prepare("SELECT last_claim_at FROM relay_muses WHERE LOWER(recipient) = ?")
        .get(hbMuse.recipient) as { last_claim_at: string };
      dbBefore.close();

      let saw429 = false;
      for (let i = 1; i <= 32; i++) {
        const bad = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: {
            "x-relay-token": "f".repeat(64),
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        if (i <= 30) {
          assert.equal(bad.status, 401, `Expected 401 on attempt ${i}, got ${bad.status}`);
        } else {
          assert.equal(bad.status, 429, `Expected 429 on attempt ${i}, got ${bad.status}`);
          saw429 = true;
        }
      }
      assert.ok(saw429, "Expected 429 after >30 bad-token attempts");

      const dbAfter = new Database(srv1.dbPath, { readonly: true });
      const rowAfter = dbAfter
        .prepare("SELECT last_claim_at FROM relay_muses WHERE LOWER(recipient) = ?")
        .get(hbMuse.recipient) as { last_claim_at: string };
      dbAfter.close();
      assert.equal(rowAfter.last_claim_at, rowBefore.last_claim_at);
    });

    // =========================================================================
    // 4. Muse Black-Box Contract (claim_message & submit_result)
    // =========================================================================
    const mainMuse = await seedMuse("AcceptanceMain");

    await test("4a. OPTIONS CORS and non-POST -> 405", async () => {
      const opt = await fetch(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "OPTIONS",
      });
      assert.equal(opt.status, 204);
      assert.equal(opt.headers.get("access-control-allow-origin"), "*");

      const getRes = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "GET",
      });
      assert.equal(getRes.status, 405);
    });

    await test("4b. Empty queue + 60s heartbeat throttle + immediate header-change flush", async () => {
      const c1 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": mainMuse.token,
          "x-relay-version": "1.0.0",
          "x-patch-seq": "0",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(c1.status, 200);
      assert.deepEqual(c1.body, { message: null });

      const readMuse = () => {
        const d = new Database(srv1.dbPath, { readonly: true });
        try {
          return d
            .prepare(
              "SELECT last_claim_at, setup_done, relay_version, patch_seq FROM relay_muses WHERE LOWER(recipient) = ?",
            )
            .get(mainMuse.recipient) as {
            last_claim_at: string;
            setup_done: number;
            relay_version: string | null;
            patch_seq: number | null;
          };
        } finally {
          d.close();
        }
      };

      const s1 = readMuse();
      assert.equal(s1.setup_done, 1);
      assert.equal(s1.relay_version, "1.0.0");
      assert.equal(s1.patch_seq, 0);

      await sleep(15);
      // Same headers within 60s -> last_claim_at must NOT be rewritten
      const c2 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": mainMuse.token,
          "x-relay-version": "1.0.0",
          "x-patch-seq": "0",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(c2.status, 200);
      const s2 = readMuse();
      assert.equal(s2.last_claim_at, s1.last_claim_at, "Heartbeat must be throttled within 60s");

      await sleep(15);
      // Changed X-Relay-Version / X-Patch-Seq -> rewritten immediately
      const c3 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": mainMuse.token,
          "x-relay-version": "1.0.1",
          "x-patch-seq": "1",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(c3.status, 200);
      const s3 = readMuse();
      assert.notEqual(s3.last_claim_at, s1.last_claim_at, "Version/seq change must flush heartbeat immediately");
      assert.equal(s3.relay_version, "1.0.1");
      assert.equal(s3.patch_seq, 1);
    });

    await test("4c. Signed submit -> claim shape + DB tamper fails closed with invalid_signature", async () => {
      const sub1 = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "image",
          params: { prompt: "Test signed image", aspect_ratio: "1:1", count: 1 },
        }),
      });
      assert.equal(sub1.status, 201);
      const msg1Id = (sub1.body as { message_id: string }).message_id;

      const subTamper = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "chat",
          params: { prompt: "Original untampered prompt" },
        }),
      });
      assert.equal(subTamper.status, 201);
      const tamperedId = (subTamper.body as { message_id: string }).message_id;

      // Tamper msg2 params directly in SQLite without re-signing
      const rwDb = new Database(srv1.dbPath);
      rwDb
        .prepare("UPDATE relay_messages SET params = ? WHERE id = ?")
        .run(JSON.stringify({ prompt: "EVIL TAMPERED PROMPT" }), tamperedId);
      rwDb.close();

      const cl1 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cl1.status, 200);
      const m1 = (cl1.body as { message: Record<string, unknown> }).message;
      assert.equal(m1.id, msg1Id);
      assert.ok(typeof m1.claim_id === "string" && m1.claim_id.length > 0);
      assert.ok(typeof m1.claim_expires_at === "string");
      assert.deepEqual(m1.reference_signed_urls, []);

      // Next claim hits tampered message -> marks failed:invalid_signature and returns {message: null}
      const cl2 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cl2.status, 200);
      assert.deepEqual(cl2.body, { message: null });

      const roDb = new Database(srv1.dbPath, { readonly: true });
      const msgRow = roDb
        .prepare("SELECT status FROM relay_messages WHERE id = ?")
        .get(tamperedId) as { status: string };
      const resRow = roDb
        .prepare("SELECT status, error FROM relay_results WHERE message_id = ?")
        .get(tamperedId) as { status: string; error: string };
      roDb.close();
      assert.equal(msgRow.status, "failed");
      assert.equal(resRow.status, "failed");
      assert.equal(resRow.error, "invalid_signature");

      // Reject legacy /... paths in reference_file_paths and output.file_paths;
      // complete msg1 cleanly with a valid bound gw:// upload.
      const badLegacyRef = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "image",
          params: {
            prompt: "Legacy reference path must fail",
            reference_file_paths: ["/muse/legacy-ref.png"],
          },
        }),
      });
      assert.equal(badLegacyRef.status, 400);

      for (const legacyPath of [
        "/muse/../secret.png",
        "/muse/",
        "/other/a.png",
        "/muse/thread/out.png",
      ]) {
        const badOut = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
          method: "POST",
          headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
          body: JSON.stringify({
            message_id: msg1Id,
            claim_id: m1.claim_id,
            status: "done",
            output: { file_paths: [legacyPath], notes: null },
          }),
        });
        assert.equal(
          badOut.status,
          400,
          `Expected 400 for legacy output path ${legacyPath}, got ${badOut.status}: ${badOut.raw}`,
        );
      }

      const sampleImg = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      );
      const upMsg1Res = await fetch(`${srv1.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": mainMuse.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "msg1-out.png",
          "x-message-id": msg1Id,
          "x-claim-id": m1.claim_id,
          "x-content-sha256": sha256BufHex(sampleImg),
        },
        body: sampleImg,
      });
      assert.equal(upMsg1Res.status, 201);
      const upMsg1Json = (await upMsg1Res.json()) as { gw_path: string };
      assert.ok(upMsg1Json.gw_path.startsWith("gw://"), upMsg1Json.gw_path);

      const okRes = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msg1Id,
          claim_id: m1.claim_id,
          status: "done",
          output: { file_paths: [upMsg1Json.gw_path], notes: "ok" },
          error: null,
        }),
      });
      assert.equal(okRes.status, 200);
      assert.deepEqual(okRes.body, { ok: true, message_id: msg1Id, status: "done" });
    });

    await test("4d. 20-way concurrent claim race -> strictly 1 wins, 19 get null", async () => {
      const sub = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "chat",
          params: { prompt: "Race test message" },
        }),
      });
      assert.equal(sub.status, 201);
      const raceId = (sub.body as { message_id: string }).message_id;

      const claims = await Promise.all(
        Array.from({ length: 20 }, () =>
          httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
            method: "POST",
            headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
            body: "{}",
          }),
        ),
      );
      const winners = claims.filter(
        (c) => c.status === 200 && (c.body as { message: unknown }).message !== null,
      );
      const nulls = claims.filter(
        (c) => c.status === 200 && (c.body as { message: unknown }).message === null,
      );
      assert.equal(winners.length, 1, `Expected 1 winner, got ${winners.length}`);
      assert.equal(nulls.length, 19);

      const winnerMsg = (winners[0]!.body as { message: { id: string; claim_id: string } }).message;
      assert.equal(winnerMsg.id, raceId);

      // Replay idempotency
      const donePayload = {
        message_id: raceId,
        claim_id: winnerMsg.claim_id,
        status: "done",
        output: { file_paths: [], notes: null, text: "Race winner reply" },
        error: null,
      };
      const r1 = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify(donePayload),
      });
      assert.equal(r1.status, 200);

      const rReplay = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify(donePayload),
      });
      assert.equal(rReplay.status, 200);
      assert.deepEqual(rReplay.body, r1.body);

      const rMismatch = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...donePayload,
          output: { file_paths: [], notes: null, text: "DIFFERENT PAYLOAD" },
        }),
      });
      assert.equal(rMismatch.status, 409);
      assert.equal((rMismatch.body as { error?: string }).error, "result_already_exists");
    });

    await test("4e. safety_check_failed + /usage + /version (relay_code_sha256 updated)", async () => {
      // safety_check_failed
      const subSafety = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "chat",
          params: { prompt: "Flagged check" },
        }),
      });
      const safetyId = (subSafety.body as { message_id: string }).message_id;
      const clSafety = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const safetyClaimId = (clSafety.body as { message: { claim_id: string } }).message.claim_id;
      const resSafety = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: safetyId,
          claim_id: safetyClaimId,
          status: "failed",
          output: { file_paths: [], notes: null, text: null },
          error_code: "safety_check_failed",
        }),
      });
      assert.equal(resSafety.status, 200);

      // /usage
      const subUsage = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "command",
          params: { command: "usage", prompt: "/usage" },
        }),
      });
      assert.equal(subUsage.status, 201);
      const usageId = (subUsage.body as { message_id: string }).message_id;
      const clUsage = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const usageClaimId = (clUsage.body as { message: { claim_id: string } }).message.claim_id;
      const resUsage = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: usageId,
          claim_id: usageClaimId,
          status: "done",
          output: {
            file_paths: [],
            notes: null,
            text: JSON.stringify({ command: "usage", weekly_used_percent: 25 }),
          },
        }),
      });
      assert.equal(resUsage.status, 200);

      // /version
      const codeSha = "a".repeat(64);
      const subVer = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "command",
          params: { command: "version", prompt: "/version" },
        }),
      });
      assert.equal(subVer.status, 201);
      const verId = (subVer.body as { message_id: string }).message_id;
      const clVer = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const verClaimId = (clVer.body as { message: { claim_id: string } }).message.claim_id;
      const resVer = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: verId,
          claim_id: verClaimId,
          status: "done",
          output: {
            file_paths: [],
            notes: null,
            text: JSON.stringify({
              command: "version",
              semver: "1.2.3",
              patch_seq: 4,
              features: { usage: true, version: true },
              code_sha256: codeSha,
            }),
          },
        }),
      });
      assert.equal(resVer.status, 200);

      const musesList = await httpJson(`${srv1.baseUrl}/api/muses`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const updatedMuse = (musesList.body as { data: Array<Record<string, unknown>> }).data.find(
        (m) => m.recipient === mainMuse.recipient,
      );
      assert.ok(updatedMuse);
      assert.equal(updatedMuse.relay_version, "1.2.3");
      assert.equal(updatedMuse.patch_seq, 4);
      assert.equal(updatedMuse.relay_code_sha256, codeSha);
    });

    await test("4f. Expired lease returns 409 claim_expired and sweepExpiredLeases marks lease_expired without retry", async () => {
      // Backdate claim_expires_at in live temp DB and verify 409 claim_expired via HTTP
      const sub = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: mainMuse.recipient,
          action: "chat",
          params: { prompt: "Lease expiry HTTP check" },
        }),
      });
      const expId = (sub.body as { message_id: string }).message_id;
      const cl = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const expClaimId = (cl.body as { message: { claim_id: string } }).message.claim_id;

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const rwDb = new Database(srv1.dbPath);
      rwDb
        .prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?")
        .run(pastIso, expId);
      rwDb.close();

      const lateSubmit = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": mainMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: expId,
          claim_id: expClaimId,
          status: "done",
          output: { file_paths: [], notes: null, text: "too late" },
        }),
      });
      assert.equal(lateSubmit.status, 409);
      assert.equal((lateSubmit.body as { error?: string }).error, "claim_expired");

      // Also test sweepExpiredLeases() directly against a dedicated isolated temp DB in tmpDir
      const sweepDbPath = path.join(tmpDir, "sweep-isolated.db");
      process.env.RELAY_DB_PATH = sweepDbPath;
      const dbMod = (await import(
        pathToFileURL(path.join(ROOT_DIR, "server", "dist", "db.js")).href
      )) as { db: InstanceType<typeof Database>; closeDb(): void };
      const queueMod = (await import(
        pathToFileURL(path.join(ROOT_DIR, "server", "dist", "relay", "queue.js")).href
      )) as { sweepExpiredLeases(): { expiredMessages: number; expiredPatches: number } };

      try {
        const msgId = crypto.randomUUID();
        const patchProcId = crypto.randomUUID();
        const patchPendId = crypto.randomUUID();
        const recId = crypto.randomUUID();
        const ownerId = crypto.randomUUID();
        const futureIso = new Date(Date.now() + 3_600_000).toISOString();

        dbMod.db
          .prepare(
            `INSERT INTO relay_messages
               (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, claim_id, claim_expires_at)
             VALUES (?, ?, ?, 'chat', '{"prompt":"x"}', 'processing', ?, ?, ?, 'sig', ?, ?)`,
          )
          .run(msgId, ownerId, recId, crypto.randomUUID(), futureIso, Math.floor(Date.now() / 1000) + 3600, crypto.randomUUID(), pastIso);

        dbMod.db
          .prepare(
            `INSERT INTO relay_patches
               (id, owner_id, recipient, version_seq, semver, direction, manifest, signature, status, nonce, expires_at, claim_id, claim_expires_at)
             VALUES (?, ?, ?, 1, '1.1.0', 'upgrade', '{}', 'sig', 'processing', ?, ?, ?, ?)`,
          )
          .run(patchProcId, ownerId, recId, crypto.randomUUID(), futureIso, crypto.randomUUID(), pastIso);

        dbMod.db
          .prepare(
            `INSERT INTO relay_patches
               (id, owner_id, recipient, version_seq, semver, direction, manifest, signature, status, nonce, expires_at)
             VALUES (?, ?, ?, 2, '1.2.0', 'upgrade', '{}', 'sig', 'pending', ?, ?)`,
          )
          .run(patchPendId, ownerId, recId, crypto.randomUUID(), pastIso);

        const swept = queueMod.sweepExpiredLeases();
        assert.equal(swept.expiredMessages, 1);
        assert.equal(swept.expiredPatches, 2);

        const mRow = dbMod.db
          .prepare("SELECT status FROM relay_messages WHERE id = ?")
          .get(msgId) as { status: string };
        const mrRow = dbMod.db
          .prepare("SELECT error FROM relay_results WHERE message_id = ?")
          .get(msgId) as { error: string };
        assert.equal(mRow.status, "failed");
        assert.equal(mrRow.error, "lease_expired");

        const ppRow = dbMod.db
          .prepare("SELECT status FROM relay_patches WHERE id = ?")
          .get(patchProcId) as { status: string };
        const pprRow = dbMod.db
          .prepare("SELECT error FROM relay_patch_results WHERE patch_id = ?")
          .get(patchProcId) as { error: string };
        assert.equal(ppRow.status, "failed");
        assert.equal(pprRow.error, "lease_expired");

        const pndRow = dbMod.db
          .prepare("SELECT status FROM relay_patches WHERE id = ?")
          .get(patchPendId) as { status: string };
        const pndrRow = dbMod.db
          .prepare("SELECT error FROM relay_patch_results WHERE patch_id = ?")
          .get(patchPendId) as { error: string };
        assert.equal(pndRow.status, "failed");
        assert.equal(pndrRow.error, "patch_expired");
      } finally {
        dbMod.closeDb();
      }
    });

    // =========================================================================
    // 5. Group Chat Contract
    // =========================================================================
    await test("5. Group chat contract (system_prompt once, unread history, @all ban, multi-@ ban, 12-turn cap, OpenAI cross-tag)", async () => {
      const projRes = await httpJson(`${srv1.baseUrl}/api/projects`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({ name: "Group Acceptance Project" }),
      });
      assert.equal(projRes.status, 201);
      const projectId = (projRes.body as { data: { id: string } }).data.id;

      const museA = await seedMuse("MuseA");
      const museB = await seedMuse("MuseB");
      const museC = await seedMuse("MuseC");

      const oaRes = await httpJson(`${srv1.baseUrl}/api/openai-agents`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          name: "HelperGPT",
          base_url: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          api_key: "sk-test-dummy-key",
          system_prompt: "Helper",
        }),
      });
      assert.equal(oaRes.status, 201);
      const openaiAgentId = (oaRes.body as { data: { id: string } }).data.id;

      // Verify dashboard's { desired } payload shape for PUT /api/projects/:id/agents
      const syncAgentsRes = await httpJson(`${srv1.baseUrl}/api/projects/${projectId}/agents`, {
        method: "PUT",
        headers: ownerHeaders(),
        body: JSON.stringify({
          desired: [
            { agent_kind: "muse", agent_ref: museA.recipient, agent_name: museA.name },
            { agent_kind: "muse", agent_ref: museB.recipient, agent_name: museB.name },
            { agent_kind: "openai", agent_ref: openaiAgentId, agent_name: "HelperGPT" },
          ],
        }),
      });
      assert.equal(syncAgentsRes.status, 200, `PUT /api/projects/:id/agents failed: ${syncAgentsRes.raw}`);

      const grpRes = await httpJson(`${srv1.baseUrl}/api/groups`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          name: "Acceptance Group",
          members: [
            { muse_recipient: museA.recipient, name: museA.name },
            { muse_recipient: museB.recipient, name: museB.name },
            { muse_recipient: museC.recipient, name: museC.name },
          ],
        }),
      });
      assert.equal(grpRes.status, 201);
      const groupId = (grpRes.body as { id: string }).id;

      const convRes = await httpJson(`${srv1.baseUrl}/api/conversations`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          project_id: projectId,
          title: "Mixed Group Conv",
          mode: "mixed",
          group_id: groupId,
          participants: [
            { kind: "muse", ref: museA.recipient, name: museA.name },
            { kind: "muse", ref: museB.recipient, name: museB.name },
            { kind: "muse", ref: museC.recipient, name: museC.name },
            { kind: "openai", ref: openaiAgentId, name: "HelperGPT" },
          ],
        }),
      });
      assert.equal(convRes.status, 201);
      const convId = (convRes.body as { data: { id: string } }).data.id;

      // Owner sends @MuseA -> first claim gets system_prompt, empty history
      const s1 = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          group_id: groupId,
          action: "chat",
          params: { prompt: "Hello @MuseA please start" },
        }),
      });
      assert.equal(s1.status, 201);
      await sleep(5);

      const clA1 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const clA1Body = clA1.body as {
        message: { id: string; claim_id: string; params: { prompt: string } };
        group: { system_prompt: string | null; history: Array<{ kind: string; text: string }> };
      };
      assert.ok(clA1Body.group.system_prompt && clA1Body.group.system_prompt.includes("Acceptance Group"));
      assert.equal(/\bmuse\b|\bbot\b/i.test(clA1Body.group.system_prompt!), false);
      assert.deepEqual(clA1Body.group.history, []);

      // MuseA replies tagging @MuseB -> MuseB gets [MuseA]: ... and system_prompt on MuseB's first claim
      await sleep(5);
      const repA1 = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: clA1Body.message.id,
          claim_id: clA1Body.message.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Step 1 done @MuseB" },
        }),
      });
      assert.equal(repA1.status, 200);
      await sleep(5);

      const clB1 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museB.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const clB1Body = clB1.body as {
        message: { id: string; claim_id: string; params: { prompt: string } };
        group: { system_prompt: string | null; history: Array<{ kind: string; text: string }> };
      };
      assert.equal(clB1Body.message.params.prompt, "[MuseA]: Step 1 done @MuseB");
      assert.ok(clB1Body.group.system_prompt, "MuseB's first claim must carry system_prompt");
      // MuseB's unread history must include the prior owner message
      assert.ok(
        clB1Body.group.history.some((h) => h.kind === "owner" && h.text.includes("Hello @MuseA")),
        `Expected prior owner utterance in MuseB history: ${JSON.stringify(clB1Body.group.history)}`,
      );

      // MuseB replies with @all -> blocked/ignored, chain stops
      await sleep(5);
      const repBAll = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museB.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: clB1Body.message.id,
          claim_id: clB1Body.message.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Ping @all agents!" },
        }),
      });
      assert.equal(repBAll.status, 200);
      assert.equal(
        ((await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
          body: "{}",
        })).body as { message: unknown }).message,
        null,
      );
      assert.equal(
        ((await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: { "x-relay-token": museC.token, "Content-Type": "application/json" },
          body: "{}",
        })).body as { message: unknown }).message,
        null,
      );

      // Owner sends @MuseA -> MuseA's second claim MUST omit system_prompt and carry unread history
      await sleep(5);
      const s2 = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          group_id: groupId,
          action: "chat",
          params: { prompt: "Round 2 @MuseA" },
        }),
      });
      assert.equal(s2.status, 201);
      await sleep(5);

      const clA2 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const clA2Body = clA2.body as {
        message: { id: string; claim_id: string };
        group: { system_prompt: string | null; history: Array<{ kind: string; from: string; text: string }> };
      };
      assert.equal(clA2Body.group.system_prompt, null, "Second claim must omit system_prompt");
      assert.ok(
        clA2Body.group.history.some((h) => h.text.includes("Ping @all agents!")),
        `Expected unread MuseB utterance in MuseA history: ${JSON.stringify(clA2Body.group.history)}`,
      );
      assert.equal(
        clA2Body.group.history.some((h) => h.text.includes("Hello @MuseA")),
        false,
        "Already-seen utterance must not repeat after last_seen_at",
      );

      // MuseA replies tagging >1 mention (@MuseB @MuseC) -> fans out to nobody
      await sleep(5);
      const repAMulti = await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: clA2Body.message.id,
          claim_id: clA2Body.message.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Tagging @MuseB and @MuseC" },
        }),
      });
      assert.equal(repAMulti.status, 200);
      for (const m of [museB, museC]) {
        const chk = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: { "x-relay-token": m.token, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal((chk.body as { message: unknown }).message, null);
      }

      // 12-turn safety valve: set turn=12 on a claimed message -> reply @MuseB does NOT fan out
      await sleep(5);
      await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          group_id: groupId,
          action: "chat",
          params: { prompt: "Cap check @MuseA" },
        }),
      });
      const clA3 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msgA3 = (clA3.body as { message: { id: string; claim_id: string } }).message;
      const rwDb = new Database(srv1.dbPath);
      rwDb.prepare("UPDATE relay_group_posts SET turn = 12 WHERE message_id = ?").run(msgA3.id);
      rwDb.close();

      await sleep(5);
      await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgA3.id,
          claim_id: msgA3.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "At turn 12 calling @MuseB" },
        }),
      });
      const clBAfterCap = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museB.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal((clBAfterCap.body as { message: unknown }).message, null, "Turn 12 must stop fan-out");

      // Owner's next message resets turn to 1 -> MuseA -> @HelperGPT (OpenAI collaborator)
      await sleep(5);
      await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          group_id: groupId,
          action: "chat",
          params: { prompt: "Reset turn @MuseA ask helper" },
        }),
      });
      const clA4 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msgA4 = (clA4.body as { message: { id: string; claim_id: string } }).message;
      await sleep(5);
      await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgA4.id,
          claim_id: msgA4.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Need @HelperGPT input" },
        }),
      });

      const roDb = new Database(srv1.dbPath, { readonly: true });
      const oaPending = roDb
        .prepare(
          `SELECT id, status, turn, agent_ref
           FROM relay_openai_messages
           WHERE conversation_id = ? AND status = 'pending'`,
        )
        .get(convId) as { id: string; status: string; turn: number; agent_ref: string } | undefined;
      roDb.close();
      assert.ok(oaPending, "Expected pending relay_openai_messages row from Muse -> OpenAI cross-tag");
      assert.equal(oaPending.turn, 2);
      assert.equal(oaPending.agent_ref, openaiAgentId);

      // OpenAI speaker -> Muse
      const claimOa = await httpJson(
        `${srv1.baseUrl}/api/openai-messages/${oaPending.id}/claim`,
        { method: "POST", headers: ownerHeaders() },
      );
      assert.equal(claimOa.status, 200);
      assert.equal((claimOa.body as { claimed: boolean }).claimed, true);

      const oaSpeak = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          group_id: groupId,
          action: "chat",
          speaker: {
            kind: "openai",
            ref: openaiAgentId,
            pending_message_id: oaPending.id,
            turn: oaPending.turn,
          },
          params: { prompt: "GPT reviewed, handing to @MuseC" },
        }),
      });
      assert.equal(oaSpeak.status, 201);

      const clC = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museC.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const clCBody = clC.body as { message: { params: { prompt: string } } };
      assert.equal(clCBody.message.params.prompt, "[HelperGPT]: GPT reviewed, handing to @MuseC");
    });

    // =========================================================================
    // 6. Ed25519 Patch Channel
    // =========================================================================
    await test("6. Ed25519 patch channel (dispatch, signature verify, replay idempotency, blocked seq, version auto-skip)", async () => {
      const patchMuse = await seedMuse("PatchMuse");
      // Mark PatchMuse as setup_done via initial claim_message
      const initClaim = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": patchMuse.token,
          "x-relay-version": "1.0.0",
          "x-patch-seq": "0",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(initClaim.status, 200);

      // Migration 1 (upgrade 1.1.0)
      const mig1 = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          direction: "upgrade",
          semver: "1.1.0",
          prompt: "Apply migration 1.1.0",
        }),
      });
      assert.equal(mig1.status, 201);

      const cp1 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": patchMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cp1.status, 200);
      const p1 = (cp1.body as {
        patch: {
          id: string;
          claim_id: string;
          version_seq: number;
          semver: string;
          manifest: Record<string, unknown>;
          signature: string;
        } | null;
      }).patch;
      assert.ok(p1, "Expected claimed patch 1");
      assert.equal(p1.semver, "1.1.0");

      // Verify Ed25519 signature over canonical JSON
      const sigValid = crypto.verify(
        null,
        Buffer.from(stableStringify(p1.manifest), "utf8"),
        ed25519.publicKeyObj,
        Buffer.from(p1.signature, "base64"),
      );
      assert.equal(sigValid, true, "Ed25519 signature over canonical manifest must verify");

      const patchResultPayload = {
        patch_id: p1.id,
        claim_id: p1.claim_id,
        status: "applied",
        result: { semver: "1.1.0", patch_seq: 1 },
      };
      const pr1 = await httpJson(`${srv1.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": patchMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify(patchResultPayload),
      });
      assert.equal(pr1.status, 201);

      // Replay idempotency: identical -> 201, mismatch -> 409
      const prReplay = await httpJson(`${srv1.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": patchMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify(patchResultPayload),
      });
      assert.equal(prReplay.status, 201);
      assert.deepEqual(prReplay.body, pr1.body);

      const prConflict = await httpJson(`${srv1.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": patchMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...patchResultPayload,
          status: "failed",
          error: "changed",
        }),
      });
      assert.equal(prConflict.status, 409);

      // Verify relay_muses synced
      const musesAfter1 = await httpJson(`${srv1.baseUrl}/api/muses`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const pmRow = (musesAfter1.body as { data: Array<Record<string, unknown>> }).data.find(
        (m) => m.recipient === patchMuse.recipient,
      );
      assert.equal(pmRow?.relay_version, "1.1.0");
      assert.equal(pmRow?.patch_seq, 1);

      // Blocked migration sequence: dispatch #2 and #3 while pending, fail #2 -> claim_patch returns blocked_by_migration_seq: 2
      const mig2 = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          direction: "upgrade",
          semver: "1.2.0",
          prompt: "Apply migration 1.2.0",
        }),
      });
      assert.equal(mig2.status, 201);
      const mig3 = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          direction: "upgrade",
          semver: "1.3.0",
          prompt: "Apply migration 1.3.0",
        }),
      });
      assert.equal(mig3.status, 201);

      const cp2 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": patchMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const p2 = (cp2.body as { patch: { id: string; claim_id: string; semver: string } | null }).patch;
      assert.ok(p2 && p2.semver === "1.2.0");

      const pr2Fail = await httpJson(`${srv1.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": patchMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          patch_id: p2.id,
          claim_id: p2.claim_id,
          status: "failed",
          error: "simulated_apply_error",
        }),
      });
      assert.equal(pr2Fail.status, 201);

      const cpBlocked = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": patchMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpBlocked.status, 200);
      assert.deepEqual(cpBlocked.body, {
        patch: null,
        blocked_by_migration_seq: 2,
      });

      // isVersionAlreadySatisfied auto-skip on claim_patch:
      // Seed SkipMuse at 1.0.0 so migrations 1..3 queue as pending, then update SkipMuse to 2.0.0 via heartbeat before claim_patch.
      const skipMuse = await seedMuse("SkipMuse");
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": skipMuse.token,
          "x-relay-version": "1.0.0",
          "x-patch-seq": "0",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      await httpJson(`${srv1.baseUrl}/api/patches/sync`, {
        method: "POST",
        headers: ownerHeaders(),
      });
      // Now SkipMuse reports 2.0.0 -> exceeds all 1.1.0, 1.2.0, 1.3.0
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": skipMuse.token,
          "x-relay-version": "2.0.0",
          "x-patch-seq": "10",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const cpSkip = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": skipMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpSkip.status, 200);
      assert.deepEqual(cpSkip.body, { patch: null });

      const roDb = new Database(srv1.dbPath, { readonly: true });
      const skipStatuses = roDb
        .prepare("SELECT status FROM relay_patches WHERE LOWER(recipient) = ?")
        .all(skipMuse.recipient) as Array<{ status: string }>;
      roDb.close();
      assert.equal(skipStatuses.length, 3);
      assert.ok(skipStatuses.every((s) => s.status === "applied"));
    });

    await test("6b. Patch overview & claim_patch reconcile pending/failed rows once Muse relay_version satisfies target", async () => {
      // Muse A: queued at 1.0.0 for existing 1.1.0..1.3.0, upgrades out-of-band via claim_message -> overview marks skipped without claim_patch
      const oobMuse = await seedMuse("OobVersionMuse");
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": oobMuse.token,
          "x-relay-version": "1.0.0",
          "x-patch-seq": "0",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      await httpJson(`${srv1.baseUrl}/api/patches/sync`, {
        method: "POST",
        headers: ownerHeaders(),
      });

      // Verify pending before version bump
      const ovBefore = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(ovBefore.status, 200);
      const runsBefore = (ovBefore.body as { runs: Array<{ recipient: string; status: string }> }).runs
        .filter((r) => r.recipient === oobMuse.recipient);
      assert.equal(runsBefore.length, 3);
      assert.ok(runsBefore.every((r) => r.status === "pending"));

      // OOB upgrade reported via claim_message X-Relay-Version: 1.3.0 (never calls claim_patch)
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": oobMuse.token,
          "x-relay-version": "1.3.0",
          "x-patch-seq": "3",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const ovAfter = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(ovAfter.status, 200);
      const runsAfter = (ovAfter.body as { runs: Array<{ recipient: string; status: string }> }).runs
        .filter((r) => r.recipient === oobMuse.recipient);
      assert.equal(runsAfter.length, 3);
      assert.ok(runsAfter.every((r) => r.status === "skipped"), `Expected skipped runs, got ${JSON.stringify(runsAfter)}`);

      // Muse B: failed #1 (1.1.0), manually upgraded to 1.1.0 -> #1 must not block #2 (1.2.0),
      // and /version report of 1.3.0 reconciles #3 (1.3.0) without claim_patch; X-Relay-Version on claim_patch also auto-skips.
      const unblockedMuse = await seedMuse("FailedThenUpgradedMuse");
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": unblockedMuse.token,
          "x-relay-version": "1.0.0",
          "x-patch-seq": "0",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      await httpJson(`${srv1.baseUrl}/api/patches/sync`, {
        method: "POST",
        headers: ownerHeaders(),
      });
      const cpFail1 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": unblockedMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const pFail1 = (cpFail1.body as { patch: { id: string; claim_id: string; semver: string } | null }).patch;
      assert.ok(pFail1 && pFail1.semver === "1.1.0");
      await httpJson(`${srv1.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": unblockedMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          patch_id: pFail1.id,
          claim_id: pFail1.claim_id,
          status: "failed",
          error: "simulated_fail_before_oob",
        }),
      });
      // Report 1.1.0 via /version command -> satisfies #1 (1.1.0) so #2 (1.2.0) is unblocked
      const verCmd = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: unblockedMuse.recipient,
          action: "command",
          params: { command: "version" },
        }),
      });
      assert.equal(verCmd.status, 201);
      const clVer = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": unblockedMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const verMsg = (clVer.body as { message: { id: string; claim_id: string } }).message;
      await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": unblockedMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: verMsg.id,
          claim_id: verMsg.claim_id,
          status: "done",
          output: {
            file_paths: [],
            notes: null,
            text: JSON.stringify({ command: "version", semver: "1.2.0", patch_seq: 2 }),
          },
        }),
      });
      // Without calling claim_patch, #1 (failed->skipped) and #2 (pending->skipped) are now skipped, while #3 (1.3.0) remains pending
      const ovMid = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const runsMid = (ovMid.body as { runs: Array<{ recipient: string; migration_seq: number; status: string }> }).runs
        .filter((r) => r.recipient === unblockedMuse.recipient)
        .sort((a, b) => a.migration_seq - b.migration_seq);
      assert.deepEqual(
        runsMid.map((r) => [r.migration_seq, r.status]),
        [[1, "skipped"], [2, "skipped"], [3, "pending"]],
      );

      // Now claim_patch with X-Relay-Version: 1.3.0 is NOT blocked by #1 and auto-skips #3!
      const cpAfterUnblock = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: {
          "x-relay-token": unblockedMuse.token,
          "x-relay-version": "1.3.0",
          "x-patch-seq": "3",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(cpAfterUnblock.status, 200);
      assert.deepEqual(cpAfterUnblock.body, { patch: null });

      const ovUnblocked = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const runsUnblocked = (ovUnblocked.body as { runs: Array<{ recipient: string; status: string }> }).runs
        .filter((r) => r.recipient === unblockedMuse.recipient);
      assert.equal(runsUnblocked.length, 3);
      assert.ok(
        runsUnblocked.every((r) => r.status === "skipped"),
        `Expected all skipped for unblockedMuse, got ${JSON.stringify(runsUnblocked)}`,
      );
    });

    await test("6c. Processing patch reconciles to applied when Muse reports target version (and late submit_patch_result succeeds)", async () => {
      const procMuse = await seedMuse("ProcessingVersionMuse");
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": procMuse.token,
          "x-relay-version": "1.0.0",
          "x-patch-seq": "0",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      await httpJson(`${srv1.baseUrl}/api/patches/sync`, {
        method: "POST",
        headers: ownerHeaders(),
      });

      const cp1 = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": procMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const p1 = (cp1.body as { patch: { id: string; claim_id: string; semver: string } | null }).patch;
      assert.ok(p1 && p1.semver === "1.1.0");

      // Muse upgrades locally and reports 1.3.0 / seq 3 via claim_message before submit_patch_result arrives
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": procMuse.token,
          "x-relay-version": "1.3.0",
          "x-patch-seq": "3",
          "Content-Type": "application/json",
        },
        body: "{}",
      });

      const ovAfterBump = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(ovAfterBump.status, 200);
      const runsAfterBump = (ovAfterBump.body as { runs: Array<{ recipient: string; migration_seq: number; status: string }> }).runs
        .filter((r) => r.recipient === procMuse.recipient)
        .sort((a, b) => a.migration_seq - b.migration_seq);
      assert.deepEqual(
        runsAfterBump.map((r) => [r.migration_seq, r.status]),
        [[1, "applied"], [2, "skipped"], [3, "skipped"]],
      );

      // Late submit_patch_result for the matching claim_id still succeeds (201) rather than 409
      const lateSubmit = await httpJson(`${srv1.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": procMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          patch_id: p1.id,
          claim_id: p1.claim_id,
          status: "applied",
          result: { semver: "1.1.0", patch_seq: 1 },
        }),
      });
      assert.equal(lateSubmit.status, 201);
      assert.equal((lateSubmit.body as { status?: string }).status, "recorded");

      const ovAfterLate = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const procMuseAfter = (ovAfterLate.body as { muses: Array<{ recipient: string; relay_version: string | null }> }).muses
        .find((m) => m.recipient === procMuse.recipient);
      assert.equal(procMuseAfter?.relay_version, "1.3.0");
    });

    // =========================================================================
    // 7. /v1 OpenAI Gateway & Instant Event Bus Wake
    // =========================================================================
    await test("7. /v1 OpenAI gateway & instant Event Bus wake (<1000ms)", async () => {
      const gwMuse = await seedMuse("GatewayFast");
      const keyRes = await httpJson(`${srv1.baseUrl}/api/keys`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({ name: "AcceptanceKey" }),
      });
      assert.equal(keyRes.status, 201);
      const apiKey = (keyRes.body as { key: string }).key;

      const modelsRes = await httpJson(`${srv1.baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      assert.equal(modelsRes.status, 200);
      const models = (modelsRes.body as { data: Array<{ id: string }> }).data;
      assert.ok(models.some((m) => m.id === "gatewayfast"), `Expected gatewayfast in ${JSON.stringify(models)}`);

      // Simulated Muse claims ~100ms later and submits result
      const worker = (async () => {
        await sleep(100);
        const cl = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: { "x-relay-token": gwMuse.token, "Content-Type": "application/json" },
          body: "{}",
        });
        const msg = (cl.body as { message: { id: string; claim_id: string } | null }).message;
        assert.ok(msg, "Expected GatewayFast pending message");
        await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
          method: "POST",
          headers: { "x-relay-token": gwMuse.token, "Content-Type": "application/json" },
          body: JSON.stringify({
            message_id: msg.id,
            claim_id: msg.claim_id,
            status: "done",
            output: { file_paths: [], notes: null, text: "Event bus woke immediately" },
          }),
        });
      })();

      const startedAt = performance.now();
      const chatRes = await httpJson(`${srv1.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gatewayfast",
          messages: [{ role: "user", content: "Ping via gateway" }],
        }),
      });
      const elapsedMs = performance.now() - startedAt;
      await worker;

      assert.equal(chatRes.status, 200, chatRes.raw);
      const choices = (chatRes.body as { choices: Array<{ message: { content: string } }> }).choices;
      assert.equal(choices[0]?.message?.content, "Event bus woke immediately");
      assert.ok(elapsedMs < 1000, `Expected <1000ms Event Bus wake, took ${elapsedMs.toFixed(1)}ms`);
    });

    // =========================================================================
    // 8a. Cascading Delete
    // =========================================================================
    await test("8a. DELETE /api/agents/muses/:recipient cascades cleanly across tables", async () => {
      const delMuse = await seedMuse("DeleteTarget");
      const proj = await httpJson(`${srv1.baseUrl}/api/projects`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({ name: "DelProj" }),
      });
      const projId = (proj.body as { data: { id: string } }).data.id;
      await httpJson(`${srv1.baseUrl}/api/projects/${projId}/agents`, {
        method: "PUT",
        headers: ownerHeaders(),
        body: JSON.stringify({
          agents: [{ agent_kind: "muse", agent_ref: delMuse.recipient, agent_name: delMuse.name }],
        }),
      });
      await httpJson(`${srv1.baseUrl}/api/groups`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          name: "DelGroup",
          members: [{ muse_recipient: delMuse.recipient, name: delMuse.name }],
        }),
      });
      await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: delMuse.recipient,
          action: "chat",
          params: { prompt: "Will be deleted" },
        }),
      });
      // Also make setup_done=1 and sync so a patch exists for delMuse
      await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": delMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      await httpJson(`${srv1.baseUrl}/api/patches/sync`, {
        method: "POST",
        headers: ownerHeaders(),
      });

      const delRes = await httpJson(
        `${srv1.baseUrl}/api/agents/muses/${delMuse.recipient}`,
        { method: "DELETE", headers: ownerHeaders() },
      );
      assert.equal(delRes.status, 200);
      assert.deepEqual(delRes.body, { deleted: delMuse.recipient });

      const roDb = new Database(srv1.dbPath, { readonly: true });
      const count = (sql: string) =>
        (roDb.prepare(sql).get(delMuse.recipient) as { c: number }).c;
      assert.equal(count("SELECT COUNT(*) AS c FROM relay_muses WHERE LOWER(recipient) = ?"), 0);
      assert.equal(count("SELECT COUNT(*) AS c FROM relay_group_members WHERE LOWER(muse_recipient) = ?"), 0);
      assert.equal(count("SELECT COUNT(*) AS c FROM relay_project_agents WHERE agent_kind = 'muse' AND LOWER(agent_ref) = ?"), 0);
      assert.equal(count("SELECT COUNT(*) AS c FROM relay_messages WHERE LOWER(recipient) = ?"), 0);
      assert.equal(count("SELECT COUNT(*) AS c FROM relay_patches WHERE LOWER(recipient) = ?"), 0);
      roDb.close();
    });

    // =========================================================================
    // 10. HTTP Long-Polling (wait_seconds) & 11. WebSocket (/functions/v1/ws)
    // =========================================================================
    await test("10. HTTP Long-Polling (wait_seconds) wakes immediately on new message/patch and times out cleanly", async () => {
      const lpMuse = await seedMuse("LongPollMuse");

      // 10a. Timeout on empty queue with wait_seconds=1 returns { message: null }
      const emptyStart = performance.now();
      const emptyRes = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": lpMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({ wait_seconds: 1 }),
      });
      const emptyElapsed = performance.now() - emptyStart;
      assert.equal(emptyRes.status, 200);
      assert.deepEqual(emptyRes.body, { message: null });
      assert.ok(emptyElapsed >= 850, `Expected ~1000ms long-poll timeout, got ${emptyElapsed.toFixed(0)}ms`);

      // 10b. Long-poll wakes in <500ms when message is submitted 120ms later
      const lpPromise = httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": lpMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({ wait_seconds: 10 }),
      });
      await sleep(120);
      const wakeStart = performance.now();
      const submitLp = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: lpMuse.recipient,
          action: "chat",
          params: { prompt: "Long-poll wakeup test" },
        }),
      });
      assert.equal(submitLp.status, 201);
      const lpRes = await lpPromise;
      const wakeElapsed = performance.now() - wakeStart;
      assert.equal(lpRes.status, 200);
      const msg = (lpRes.body as { message: { id: string; claim_id: string; params: { prompt: string } } | null }).message;
      assert.ok(msg, "Expected long-poll to receive newly submitted message");
      assert.equal(msg.params.prompt, "Long-poll wakeup test");
      assert.ok(wakeElapsed < 1000, `Expected <1000ms long-poll wakeup, got ${wakeElapsed.toFixed(1)}ms`);

      // Finish the claimed message so queue is clean
      await httpJson(`${srv1.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": lpMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msg.id,
          claim_id: msg.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "LP done" },
        }),
      });

      // 10c. Long-poll on claim_patch wakes immediately when migration is dispatched
      const lpPatchPromise = httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": lpMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({ wait_seconds: 10 }),
      });
      await sleep(120);
      const patchWakeStart = performance.now();
      const migLp = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          semver: "2.0.0-lp",
          direction: "upgrade",
          prompt: "Long-poll patch test",
        }),
      });
      assert.equal(migLp.status, 201);
      const lpPatchRes = await lpPatchPromise;
      const patchWakeElapsed = performance.now() - patchWakeStart;
      assert.equal(lpPatchRes.status, 200);
      assert.ok((lpPatchRes.body as { patch: unknown }).patch, "Expected long-poll claim_patch wakeup");
      assert.ok(patchWakeElapsed < 1000, `Expected <1000ms patch long-poll wakeup, got ${patchWakeElapsed.toFixed(1)}ms`);
    });

    await test("11. WebSocket /functions/v1/ws auth, pure message/patch bells, HTTP-only claim, submit_result_ack", async () => {
      const wsMuse = await seedMuse("WebSocketMuse");
      const wsBase = srv1.baseUrl.replace(/^http:/, "ws:");

      // 11a. Unauthorized upgrade -> rejected (401 fresh, or 429 if Test 3 flood window is still active)
      const rejectedStatus = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(`${wsBase}/functions/v1/ws`, {
          headers: { "x-relay-token": "wrong-token" },
        });
        badWs.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        badWs.on("open", () => {
          badWs.close();
          reject(new Error("Unauthorized WS should not open"));
        });
        badWs.on("error", () => {
          // ignore after unexpected-response
        });
      });
      assert.ok(
        rejectedStatus === 401 || rejectedStatus === 429,
        `Expected 401 or 429 on unauthorized WS upgrade, got ${rejectedStatus}`,
      );

      // 11b. Connect with valid token + version headers
      const frames: Array<Record<string, unknown>> = [];
      const waiters: Array<(f: Record<string, unknown>) => boolean> = [];
      const nextFrame = (
        pred: (f: Record<string, unknown>) => boolean,
        timeoutMs = 5000,
      ): Promise<Record<string, unknown>> => {
        const idx = frames.findIndex(pred);
        if (idx >= 0) {
          return Promise.resolve(frames.splice(idx, 1)[0]!);
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("Timed out waiting for WS frame"));
          }, timeoutMs);
          waiters.push((f) => {
            if (!pred(f)) return false;
            clearTimeout(timer);
            resolve(f);
            return true;
          });
        });
      };

      const ws = new WebSocket(`${wsBase}/functions/v1/ws`, {
        headers: {
          "x-relay-token": wsMuse.token,
          "X-Relay-Version": "2.0.0",
          "X-Patch-Seq": "5",
        },
      });
      ws.on("message", (buf) => {
        const f = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
        for (let i = 0; i < waiters.length; i++) {
          if (waiters[i]!(f)) {
            waiters.splice(i, 1);
            return;
          }
        }
        frames.push(f);
      });

      const welcome = await nextFrame((f) => f.type === "welcome");
      assert.equal(welcome.recipient, wsMuse.recipient);

      // Drain any initial pending patch_available bells on connect (and clear via HTTP claim_patch + WS submit)
      await sleep(100);
      while (true) {
        const idx = frames.findIndex((f) => f.type === "patch_available");
        if (idx < 0) break;
        frames.splice(idx, 1);
        const cpInit = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
          method: "POST",
          headers: { "x-relay-token": wsMuse.token, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(cpInit.status, 200);
        const initPatch = (cpInit.body as { patch: { id: string; claim_id: string } | null }).patch;
        if (!initPatch) continue;
        ws.send(
          JSON.stringify({
            type: "submit_patch_result",
            id: `init-p-${initPatch.id}`,
            patch_id: initPatch.id,
            claim_id: initPatch.claim_id,
            status: "applied",
            result: { semver: "2.0.0", patch_seq: 5 },
          }),
        );
        const ack = await nextFrame((f) => f.type === "submit_patch_result_ack" && f.id === `init-p-${initPatch.id}`);
        assert.equal(ack.status, 201);
      }

      // 11c. Ping -> Pong + verify version and reported status persisted
      ws.send(JSON.stringify({ type: "ping", id: "p-1", status: "idle" }));
      const pong = await nextFrame((f) => f.type === "pong" && f.id === "p-1");
      assert.ok(typeof pong.server_time === "string");

      const museDb = new Database(srv1.dbPath, { readonly: true });
      const wsMuseRow = museDb
        .prepare("SELECT setup_done, relay_version, patch_seq FROM relay_muses WHERE LOWER(recipient) = ?")
        .get(wsMuse.recipient) as { setup_done: number; relay_version: string; patch_seq: number };
      const reportedStatus = museDb.prepare(`
        SELECT s.status, s.at FROM relay_reported_status s
        JOIN relay_muses m ON m.id = s.muse_id WHERE LOWER(m.recipient) = ?
      `).get(wsMuse.recipient) as { status: string; at: string };
      museDb.close();
      assert.equal(wsMuseRow.setup_done, 1);
      assert.equal(wsMuseRow.relay_version, "2.0.0");
      assert.equal(wsMuseRow.patch_seq, 5);
      assert.equal(reportedStatus.status, "idle");
      assert.ok(Number.isFinite(Date.parse(reportedStatus.at)));

      for (const [id, extra] of [
        ["p-no-status", {}],
        ["p-invalid-status", { status: { stage: "processing" } }],
      ] as const) {
        ws.send(JSON.stringify({ type: "ping", id, ...extra }));
        await nextFrame((f) => f.type === "pong" && f.id === id);
      }
      const statusDb = new Database(srv1.dbPath, { readonly: true });
      const unchangedStatus = statusDb.prepare(`
        SELECT s.status, s.at FROM relay_reported_status s
        JOIN relay_muses m ON m.id = s.muse_id WHERE LOWER(m.recipient) = ?
      `).get(wsMuse.recipient);
      statusDb.close();
      assert.deepEqual(unchangedStatus, reportedStatus);

      const nativePing = (payload: string) => new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Native pong timed out")), 3000);
        ws.once("pong", () => {
          clearTimeout(timeout);
          resolve();
        });
        ws.ping(payload);
      });
      await nativePing(JSON.stringify({
        relay_version: "2.0.0",
        patch_seq: 5,
        status: "Sleep",
      }));
      const nativeStatusDb = new Database(srv1.dbPath, { readonly: true });
      const readNativeStatus = () => nativeStatusDb.prepare(`
        SELECT s.status, s.at FROM relay_reported_status s
        JOIN relay_muses m ON m.id = s.muse_id WHERE LOWER(m.recipient) = ?
      `).get(wsMuse.recipient) as { status: string; at: string };
      const nativeStatus = readNativeStatus();
      assert.equal(nativeStatus.status, "Sleep");
      assert.ok(Number.isFinite(Date.parse(nativeStatus.at)));
      for (const payload of ["", "not-json", "null", "[]", '{"status":42}']) {
        await nativePing(payload);
        assert.deepEqual(readNativeStatus(), nativeStatus);
      }
      nativeStatusDb.close();

      // 11d. Pure message_available bell (DB stays pending until HTTP claim_message) + submit_result over WS
      const pushStart = performance.now();
      const subWs = await httpJson(`${srv1.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          recipient: wsMuse.recipient,
          action: "chat",
          params: { prompt: "WS pure bell hello" },
        }),
      });
      assert.equal(subWs.status, 201);
      const submittedMsgId = (subWs.body as { message_id: string }).message_id;

      const bellFrame = await nextFrame((f) => f.type === "message_available");
      const pushElapsed = performance.now() - pushStart;
      assert.ok(pushElapsed < 500, `Expected <500ms WS bell, got ${pushElapsed.toFixed(1)}ms`);
      assert.deepEqual(bellFrame, {
        type: "message_available",
        recipient: wsMuse.recipient,
        message_id: submittedMsgId,
      });

      // DB must remain pending with no claim_id/lease after WS bell
      const roAfterMsgBell = new Database(srv1.dbPath, { readonly: true });
      const msgRowAfterBell = roAfterMsgBell
        .prepare("SELECT status, claim_id, claim_expires_at, claimed_at FROM relay_messages WHERE id = ?")
        .get(submittedMsgId) as {
        status: string;
        claim_id: string | null;
        claim_expires_at: string | null;
        claimed_at: string | null;
      };
      roAfterMsgBell.close();
      assert.equal(msgRowAfterBell.status, "pending");
      assert.equal(msgRowAfterBell.claim_id, null);
      assert.equal(msgRowAfterBell.claim_expires_at, null);
      assert.equal(msgRowAfterBell.claimed_at, null);

      // Attempting claim_message over WS must be rejected and leave row pending
      ws.send(JSON.stringify({ type: "claim_message", id: "ws-claim-denied" }));
      const wsClaimErr = await nextFrame((f) => f.type === "error" && f.id === "ws-claim-denied");
      assert.equal(wsClaimErr.error, "unknown_message_type");

      // Only HTTP claim_message transitions status -> processing and grants 30-min lease
      const claimHttp = await httpJson(`${srv1.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": wsMuse.token,
          "X-Relay-Version": "2.0.0",
          "X-Patch-Seq": "5",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(claimHttp.status, 200);
      const claimedMsg = (claimHttp.body as {
        message: { id: string; claim_id: string; claim_expires_at: string; params: { prompt: string } } | null;
      }).message;
      assert.ok(claimedMsg, "Expected HTTP claim_message to claim the pending message");
      assert.equal(claimedMsg.id, submittedMsgId);
      assert.equal(claimedMsg.params.prompt, "WS pure bell hello");
      assert.ok(typeof claimedMsg.claim_id === "string" && claimedMsg.claim_id.length > 0);
      assert.ok(typeof claimedMsg.claim_expires_at === "string");

      const roAfterHttpClaim = new Database(srv1.dbPath, { readonly: true });
      const msgRowAfterClaim = roAfterHttpClaim
        .prepare("SELECT status, claim_id FROM relay_messages WHERE id = ?")
        .get(submittedMsgId) as { status: string; claim_id: string | null };
      roAfterHttpClaim.close();
      assert.equal(msgRowAfterClaim.status, "processing");
      assert.equal(msgRowAfterClaim.claim_id, claimedMsg.claim_id);

      ws.send(
        JSON.stringify({
          type: "submit_result",
          id: "sr-1",
          message_id: claimedMsg.id,
          claim_id: claimedMsg.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "WS reply OK" },
        }),
      );
      const srAck = await nextFrame((f) => f.type === "submit_result_ack" && f.id === "sr-1");
      assert.equal(srAck.status, 200);
      assert.deepEqual(srAck.body, {
        ok: true,
        message_id: claimedMsg.id,
        status: "done",
      });

      // 11e. Pure patch_available bell (DB stays pending until HTTP claim_patch) + submit_patch_result over WS
      const migWs = await httpJson(`${srv1.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          semver: "2.1.0",
          direction: "upgrade",
          prompt: "WS patch bell test",
        }),
      });
      assert.equal(migWs.status, 201);

      const patchBellFrame = await nextFrame((f) => f.type === "patch_available");
      assert.deepEqual(Object.keys(patchBellFrame).sort(), ["patch_id", "recipient", "type"]);
      assert.equal(patchBellFrame.recipient, wsMuse.recipient);
      const bellPatchId = String(patchBellFrame.patch_id);

      const roAfterPatchBell = new Database(srv1.dbPath, { readonly: true });
      const patchRowAfterBell = roAfterPatchBell
        .prepare("SELECT status, claim_id, claim_expires_at FROM relay_patches WHERE id = ?")
        .get(bellPatchId) as {
        status: string;
        claim_id: string | null;
        claim_expires_at: string | null;
      };
      roAfterPatchBell.close();
      assert.equal(patchRowAfterBell.status, "pending");
      assert.equal(patchRowAfterBell.claim_id, null);
      assert.equal(patchRowAfterBell.claim_expires_at, null);

      ws.send(JSON.stringify({ type: "claim_patch", id: "ws-patch-claim-denied" }));
      const wsPatchErr = await nextFrame((f) => f.type === "error" && f.id === "ws-patch-claim-denied");
      assert.equal(wsPatchErr.error, "unknown_message_type");

      const claimPatchHttp = await httpJson(`${srv1.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": wsMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(claimPatchHttp.status, 200);
      const claimedPatch = (claimPatchHttp.body as {
        patch: { id: string; claim_id: string; semver: string; claim_expires_at: string } | null;
      }).patch;
      assert.ok(claimedPatch, "Expected HTTP claim_patch to claim pending patch");
      assert.equal(claimedPatch.id, bellPatchId);
      assert.equal(claimedPatch.semver, "2.1.0");
      assert.ok(typeof claimedPatch.claim_expires_at === "string");

      ws.send(
        JSON.stringify({
          type: "submit_patch_result",
          id: "spr-1",
          patch_id: claimedPatch.id,
          claim_id: claimedPatch.claim_id,
          status: "applied",
          result: { semver: "2.1.0", patch_seq: 6 },
        }),
      );
      const sprAck = await nextFrame((f) => f.type === "submit_patch_result_ack" && f.id === "spr-1");
      assert.equal(sprAck.status, 201);

      ws.close();
    });

    await srv1.stop();

    // =========================================================================
    // 8b. FREEZE_SUBMIT=true + Login Brute-Force Rate Limit (isolated srv2)
    // =========================================================================
    const srv2 = await startIsolatedServer({
      tmpDir,
      label: "frozen",
      ownerEmail,
      ownerPassword: initialPassword,
      signingSecret,
      patchPrivatePem: ed25519.privatePem,
      patchPublicBase64: ed25519.publicKeyBase64,
      extraEnv: { FREEZE_SUBMIT: "true" },
    });
    servers.push(srv2);

    await test("8b. Login 5+ failures -> 429 too_many_login_attempts & FREEZE_SUBMIT=true -> 503 submit_frozen", async () => {
      // Login first with valid credentials so we have a session before triggering lockout
      const loginOk = await httpJson(`${srv2.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: initialPassword }),
      });
      assert.equal(loginOk.status, 200);
      const srv2Token = (loginOk.body as { token: string }).token;

      const frozenSub = await httpJson(`${srv2.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv2Token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          recipient: crypto.randomUUID(),
          action: "chat",
          params: { prompt: "Should freeze" },
        }),
      });
      assert.equal(frozenSub.status, 503);
      assert.equal((frozenSub.body as { error?: string }).error, "submit_frozen");

      const keyRes = await httpJson(`${srv2.baseUrl}/api/keys`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv2Token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "FreezeKey" }),
      });
      const apiKey2 = (keyRes.body as { key: string }).key;
      const gwFrozen = await httpJson(`${srv2.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey2}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "anything",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(gwFrozen.status, 503);
      assert.equal((gwFrozen.body as { error?: { code?: string } }).error?.code, "submit_frozen");

      // Trigger 5 login failures -> 6th returns 429 too_many_login_attempts
      for (let i = 1; i <= 5; i++) {
        const fail = await httpJson(`${srv2.baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: ownerEmail, password: "wrong-password" }),
        });
        assert.equal(fail.status, 401, `Expected 401 on failure #${i}`);
      }
      const locked = await httpJson(`${srv2.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: "wrong-password" }),
      });
      assert.equal(locked.status, 429);
      assert.equal((locked.body as { error?: string }).error, "too_many_login_attempts");

      // Fresh server (no prior /functions/v1 401 flood) rejects bad-token WS upgrade with exact 401
      const wsStatusSrv2 = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(`${srv2.baseUrl.replace(/^http:/, "ws:")}/functions/v1/ws`, {
          headers: { "x-relay-token": "wrong-token" },
        });
        badWs.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        badWs.on("open", () => {
          badWs.close();
          reject(new Error("Unauthorized WS should not open on srv2"));
        });
        badWs.on("error", () => {
          // ignore
        });
      });
      assert.equal(wsStatusSrv2, 401);
    });

    await srv2.stop();

    // =========================================================================
    // 9. 2-Phase Graceful Shutdown (SHUTDOWN_GRACE_MS=3000)
    // =========================================================================
    const srv3 = await startIsolatedServer({
      tmpDir,
      label: "shutdown",
      ownerEmail,
      ownerPassword: initialPassword,
      signingSecret,
      patchPrivatePem: ed25519.privatePem,
      patchPublicBase64: ed25519.publicKeyBase64,
      extraEnv: { SHUTDOWN_GRACE_MS: "3000" },
    });
    servers.push(srv3);

    await test("9. 2-phase graceful shutdown: claim -> 503 server_shutting_down, in-flight submit_result -> 200, clean exit 0", async () => {
      const loginRes = await httpJson(`${srv3.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: initialPassword }),
      });
      assert.equal(loginRes.status, 200);
      const tok3 = (loginRes.body as { token: string }).token;

      const sdRec = crypto.randomUUID();
      const sdToken = crypto.randomBytes(32).toString("hex");
      await httpJson(`${srv3.baseUrl}/api/muses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok3}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: sdRec,
          name: "ShutdownMuse",
          token_hash: sha256Hex(sdToken),
        }),
      });

      const subRes = await httpJson(`${srv3.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok3}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: sdRec,
          action: "chat",
          params: { prompt: "In-flight shutdown test" },
        }),
      });
      assert.equal(subRes.status, 201);

      const claimRes = await httpJson(`${srv3.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": sdToken, "Content-Type": "application/json" },
        body: "{}",
      });
      const claimed = (claimRes.body as { message: { id: string; claim_id: string } }).message;
      assert.ok(claimed, "Expected claimed message before shutdown");

      const shutdownStart = performance.now();
      if (process.platform === "win32") {
        srv3.proc.send("SIGTERM");
      } else {
        srv3.proc.kill("SIGTERM");
      }
      await sleep(80);

      // Phase 1: new claim_message / claim_patch immediately return 503 server_shutting_down
      const claimDuringShutdown = await httpJson(
        `${srv3.baseUrl}/functions/v1/claim_message`,
        {
          method: "POST",
          headers: { "x-relay-token": sdToken, "Content-Type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(claimDuringShutdown.status, 503);
      assert.equal(
        (claimDuringShutdown.body as { error?: string }).error,
        "server_shutting_down",
      );

      const patchDuringShutdown = await httpJson(
        `${srv3.baseUrl}/functions/v1/claim_patch`,
        {
          method: "POST",
          headers: { "x-relay-token": sdToken, "Content-Type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(patchDuringShutdown.status, 503);
      assert.equal(
        (patchDuringShutdown.body as { error?: string }).error,
        "server_shutting_down",
      );

      // Phase 2: in-flight submit_result still succeeds 200 during grace window
      const submitDuringShutdown = await httpJson(
        `${srv3.baseUrl}/functions/v1/submit_result`,
        {
          method: "POST",
          headers: { "x-relay-token": sdToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            message_id: claimed.id,
            claim_id: claimed.claim_id,
            status: "done",
            output: { file_paths: [], notes: null, text: "Completed during grace window" },
          }),
        },
      );
      assert.equal(submitDuringShutdown.status, 200);
      assert.deepEqual(submitDuringShutdown.body, {
        ok: true,
        message_id: claimed.id,
        status: "done",
      });

      const exitRes = await Promise.race([
        srv3.exited,
        sleep(10_000).then(() => {
          throw new Error("Server did not exit after SHUTDOWN_GRACE_MS=3000");
        }),
      ]);
      const elapsed = performance.now() - shutdownStart;
      assert.equal(exitRes.code, 0, `Expected exit code 0, got ${exitRes.code}`);
      assert.ok(elapsed >= 2500, `Expected grace window ~3000ms, exited in ${elapsed.toFixed(0)}ms`);
    });

    await srv3.stop();

    // =========================================================================
    // 10. Gateway-Native File Transport (gw://)
    // =========================================================================
    const srv4 = await startIsolatedServer({
      tmpDir,
      label: "gw-files",
      ownerEmail,
      ownerPassword: initialPassword,
      signingSecret,
      patchPrivatePem: ed25519.privatePem,
      patchPublicBase64: ed25519.publicKeyBase64,
    });
    servers.push(srv4);

    await test("12. Gateway-native gw:// upload/download, signed URLs, /api/resources/*, group bridge & /v1/images/edits", async () => {
      // Tiny valid 1x1 transparent PNG bytes + distinct byte variants for distinct-file checks
      const samplePng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      );
      const resourcePng = Buffer.concat([samplePng, Buffer.from("resource-variant")]);
      const rawPng = Buffer.concat([samplePng, Buffer.from("raw-variant")]);
      const grpPng = Buffer.concat([samplePng, Buffer.from("grp-variant")]);
      const editInPng = Buffer.concat([samplePng, Buffer.from("edit-in-variant")]);
      const editOutPng = Buffer.concat([samplePng, Buffer.from("edit-out-variant")]);
      const sampleText = Buffer.from("gateway-native-text-payload-0123456789", "utf8");

      const cfgRes = await httpJson(`${srv4.baseUrl}/api/config`);
      assert.equal(cfgRes.status, 200);
      assert.equal((cfgRes.body as { fileStorage?: string }).fileStorage, "gateway");
      assert.equal(
        Object.keys(cfgRes.body as Record<string, unknown>).some((k) => /dropbox|supabase/i.test(k)),
        false,
      );

      const login4 = await httpJson(`${srv4.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password: initialPassword }),
      });
      assert.equal(login4.status, 200);
      const ownerTok4 = (login4.body as { token: string }).token;

      // Create two agents without dropbox_root
      const museGwA = { recipient: crypto.randomUUID(), token: crypto.randomBytes(32).toString("hex") };
      const museGwB = { recipient: crypto.randomUUID(), token: crypto.randomBytes(32).toString("hex") };
      for (const [idx, m] of [museGwA, museGwB].entries()) {
        const reg = await httpJson(`${srv4.baseUrl}/api/muses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            recipient: m.recipient,
            name: idx === 0 ? "MuseGwA" : "MuseGwB",
            token_hash: sha256Hex(m.token),
          }),
        });
        assert.equal(reg.status, 201);
        const regData = (reg.body as { data: Record<string, unknown> }).data;
        assert.equal(
          Object.keys(regData).some((k) => /dropbox/i.test(k)),
          false,
        );
      }

      // 1) Owner uploads via POST /api/files/upload and POST /api/resources/upload
      const up1Res = await fetch(`${srv4.baseUrl}/api/files/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerTok4}`,
          "Content-Type": "application/octet-stream",
          "x-file-name": encodeURIComponent("ref hero.png"),
        },
        body: samplePng,
      });
      assert.equal(up1Res.status, 201);
      const up1Json = (await up1Res.json()) as {
        file_id: string;
        path: string;
        size: number;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(up1Json.path, `gw://${up1Json.file_id}/ref_hero.png`);
      assert.equal(up1Json.size, samplePng.length);
      assert.equal(up1Json.sha256, sha256BufHex(samplePng));
      assert.equal(up1Json.deduplicated, false);

      const up2Res = await fetch(`${srv4.baseUrl}/api/resources/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerTok4}`,
          "Content-Type": "application/octet-stream",
          "x-file-name": "resource-upload.png",
          "x-recipient": museGwA.recipient,
        },
        body: resourcePng,
      });
      assert.equal(up2Res.status, 200);
      const up2Json = (await up2Res.json()) as {
        file_path: string;
        path: string;
        name: string;
        size: number;
        mime_type: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.ok(up2Json.file_path.startsWith("gw://"), up2Json.file_path);
      assert.equal(up2Json.path, up2Json.file_path);
      assert.equal(up2Json.name, "resource-upload.png");
      assert.equal(up2Json.size, resourcePng.length);
      assert.equal(up2Json.mime_type, "image/png");
      assert.equal(up2Json.sha256, sha256BufHex(resourcePng));
      assert.equal(up2Json.deduplicated, false);

      // Owner GET /api/files/:id with Range support
      const rangeOwner = await fetch(`${srv4.baseUrl}/api/files/${up1Json.file_id}`, {
        headers: { Authorization: `Bearer ${ownerTok4}`, Range: "bytes=0-7" },
      });
      assert.equal(rangeOwner.status, 206);
      const rangeBuf = Buffer.from(await rangeOwner.arrayBuffer());
      assert.deepEqual(rangeBuf, samplePng.subarray(0, 8));

      // Legacy /... paths rejected 400 on distribute
      const badDistRes = await httpJson(`${srv4.baseUrl}/api/resources/distribute`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          source_paths: ["/legacy/ref.png"],
          target_recipients: [museGwA.recipient],
        }),
      });
      assert.equal(badDistRes.status, 400);

      // Distribute passes gw:// straight through per recipient
      const distRes = await httpJson(`${srv4.baseUrl}/api/resources/distribute`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          source_paths: [up1Json.path],
          target_recipients: [museGwA.recipient, museGwB.recipient],
        }),
      });
      assert.equal(distRes.status, 200);
      const distByRec = (distRes.body as { paths_by_recipient: Record<string, string[]> }).paths_by_recipient;
      assert.deepEqual(distByRec[museGwA.recipient], [up1Json.path]);
      assert.deepEqual(distByRec[museGwB.recipient], [up1Json.path]);

      // 2) Submit message with gw:// reference -> claim via HTTP & verify reference_signed_urls
      const subMsg1 = await httpJson(`${srv4.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: museGwA.recipient,
          action: "chat",
          params: {
            prompt: "Process reference gw:// file",
            reference_file_paths: [up1Json.path],
          },
        }),
      });
      assert.equal(subMsg1.status, 201);

      const claim1 = await httpJson(`${srv4.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(claim1.status, 200);
      const msg1 = (claim1.body as {
        message: {
          id: string;
          claim_id: string;
          reference_signed_urls?: Array<{ path: string; signed_url: string }>;
        };
      }).message;
      assert.ok(msg1?.reference_signed_urls?.length === 1, "Expected 1 signed URL in claim_message");
      assert.equal(msg1.reference_signed_urls![0]!.path, up1Json.path);
      const museSignedUrl = msg1.reference_signed_urls![0]!.signed_url;
      assert.ok(museSignedUrl.startsWith(`${srv4.baseUrl}/functions/v1/files/`), museSignedUrl);

      // Muse fetches signed URL WITHOUT x-relay-token -> 200 + Range 206; tampered sig -> 403
      const fetchedSigned = await fetch(museSignedUrl);
      assert.equal(fetchedSigned.status, 200);
      assert.deepEqual(Buffer.from(await fetchedSigned.arrayBuffer()), samplePng);

      const fetchedRange = await fetch(museSignedUrl, { headers: { Range: "bytes=0-15" } });
      assert.equal(fetchedRange.status, 206);
      assert.deepEqual(Buffer.from(await fetchedRange.arrayBuffer()), samplePng.subarray(0, 16));

      const tamperedUrl = museSignedUrl.replace(/sig=[^&]+/, "sig=" + "0".repeat(64));
      const tamperedRes = await fetch(tamperedUrl);
      assert.equal(tamperedRes.status, 403);

      // Muse fetches /functions/v1/files/:id WITH x-relay-token -> 200; wrong token -> 401
      const fetchedToken = await fetch(`${srv4.baseUrl}/functions/v1/files/${up1Json.file_id}`, {
        headers: { "x-relay-token": museGwA.token },
      });
      assert.equal(fetchedToken.status, 200);
      assert.deepEqual(Buffer.from(await fetchedToken.arrayBuffer()), samplePng);

      const badTokenFetch = await fetch(`${srv4.baseUrl}/functions/v1/files/${up1Json.file_id}`, {
        headers: { "x-relay-token": "wrong-token" },
      });
      assert.equal(badTokenFetch.status, 401);

      // 3) Muse uploads outputs via ALL 3 POST /functions/v1/upload encodings + strict claim binding & dedup
      const rawPngSha = sha256BufHex(rawPng);
      const sampleMpBytes = Buffer.concat([samplePng, Buffer.from("mp-variant")]);
      const sampleMpSha = sha256BufHex(sampleMpBytes);
      const sampleTextSha = sha256BufHex(sampleText);

      // Edge case: upload without message_id/claim_id -> 400 missing_claim_binding
      const missingBindingRes = await httpJson(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "unbound.png",
        },
        body: samplePng,
      });
      assert.equal(missingBindingRes.status, 400);
      assert.equal((missingBindingRes.body as { error?: string }).error, "missing_claim_binding");

      // Edge case: upload with wrong X-Content-Sha256 -> 400 sha256_mismatch
      const badShaRes = await httpJson(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "bad-sha.png",
          "x-message-id": msg1.id,
          "x-claim-id": msg1.claim_id,
          "x-content-sha256": "0".repeat(64),
        },
        body: samplePng,
      });
      assert.equal(badShaRes.status, 400);
      assert.equal((badShaRes.body as { error?: string }).error, "sha256_mismatch");

      // Edge case: upload with wrong/foreign claim_id -> 409 claim_mismatch
      const wrongClaimRes = await httpJson(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "wrong-claim.png",
          "x-message-id": msg1.id,
          "x-claim-id": crypto.randomUUID(),
          "x-content-sha256": rawPngSha,
        },
        body: rawPng,
      });
      assert.equal(wrongClaimRes.status, 409);
      assert.equal((wrongClaimRes.body as { error?: string }).error, "claim_mismatch");

      // Edge case: another Muse's token claiming msg1 -> 403 recipient_mismatch
      const foreignMuseUploadRes = await httpJson(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwB.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "foreign-muse.png",
          "x-message-id": msg1.id,
          "x-claim-id": msg1.claim_id,
          "x-content-sha256": rawPngSha,
        },
        body: rawPng,
      });
      assert.equal(foreignMuseUploadRes.status, 403);
      assert.equal((foreignMuseUploadRes.body as { error?: string }).error, "recipient_mismatch");

      // (a) application/octet-stream with X-Message-Id + X-Claim-Id + X-Content-Sha256
      const museUpRaw = await fetch(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "raw-out.png",
          "x-message-id": msg1.id,
          "x-claim-id": msg1.claim_id,
          "x-content-sha256": rawPngSha,
        },
        body: rawPng,
      });
      assert.equal(museUpRaw.status, 201);
      const rawOut = (await museUpRaw.json()) as {
        ok: boolean;
        gw_path: string;
        id: string;
        sha256: string;
        message_id: string;
        claim_id: string;
        deduplicated: boolean;
      };
      assert.equal(rawOut.ok, true);
      assert.equal(rawOut.deduplicated, false);
      assert.equal(rawOut.sha256, rawPngSha);
      assert.equal(rawOut.message_id, msg1.id);
      assert.equal(rawOut.claim_id, msg1.claim_id);
      assert.ok(rawOut.gw_path.startsWith("gw://"));

      // Upload retry with exact same (message_id, claim_id, sha256) -> 200, deduplicated: true, 1 DB row
      const museUpRawRetry = await fetch(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "raw-out.png",
          "x-message-id": msg1.id,
          "x-claim-id": msg1.claim_id,
          "x-content-sha256": rawPngSha,
        },
        body: rawPng,
      });
      assert.equal(museUpRawRetry.status, 200);
      const rawOutRetry = (await museUpRawRetry.json()) as {
        ok: boolean;
        id: string;
        gw_path: string;
        deduplicated: boolean;
      };
      assert.equal(rawOutRetry.ok, true);
      assert.equal(rawOutRetry.deduplicated, true);
      assert.equal(rawOutRetry.id, rawOut.id);
      assert.equal(rawOutRetry.gw_path, rawOut.gw_path);

      const roFilesDb = new Database(srv4.dbPath, { readonly: true });
      const dedupCount = (
        roFilesDb
          .prepare(
            `SELECT COUNT(*) AS c
             FROM relay_files
             WHERE recipient = ? AND message_id = ? AND claim_id = ? AND sha256 = ?`,
          )
          .get(museGwA.recipient, msg1.id, msg1.claim_id, rawPngSha) as { c: number }
      ).c;
      roFilesDb.close();
      assert.equal(dedupCount, 1, "Expected strictly 1 relay_files row for deduplicated upload");

      // Upload retry with same (message_id, claim_id, filename) WITHOUT X-Content-Sha256 -> server computes sha256 and deduplicates (200)
      const museUpNoShaRetry = await fetch(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "raw-out.png",
          "x-message-id": msg1.id,
          "x-claim-id": msg1.claim_id,
        },
        body: rawPng,
      });
      assert.equal(museUpNoShaRetry.status, 200);
      const noShaRetryJson = (await museUpNoShaRetry.json()) as {
        id: string;
        gw_path: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(noShaRetryJson.deduplicated, true);
      assert.equal(noShaRetryJson.id, rawOut.id);
      assert.equal(noShaRetryJson.gw_path, rawOut.gw_path);
      assert.equal(noShaRetryJson.sha256, rawPngSha);

      // Same bytes (same sha256) with DIFFERENT filename -> 200 deduplicated (reuses existing gw:// file)
      const museUpDiffName = await fetch(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "raw-out-copy.png",
          "x-message-id": msg1.id,
          "x-claim-id": msg1.claim_id,
        },
        body: rawPng,
      });
      assert.equal(museUpDiffName.status, 200);
      const diffNameOut = (await museUpDiffName.json()) as {
        ok: boolean;
        id: string;
        gw_path: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(diffNameOut.ok, true);
      assert.equal(diffNameOut.deduplicated, true);
      assert.equal(diffNameOut.id, rawOut.id);
      assert.equal(diffNameOut.gw_path, rawOut.gw_path);
      assert.equal(diffNameOut.sha256, rawPngSha);

      // (b) multipart/form-data with form fields message_id + claim_id + sha256
      const mpForm = new FormData();
      mpForm.append("message_id", msg1.id);
      mpForm.append("claim_id", msg1.claim_id);
      mpForm.append("sha256", sampleMpSha);
      mpForm.append("file", new Blob([sampleMpBytes], { type: "image/png" }), "multipart-out.png");
      const museUpMp = await fetch(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token },
        body: mpForm,
      });
      assert.equal(museUpMp.status, 201);
      const mpOut = (await museUpMp.json()) as {
        ok: boolean;
        gw_path: string;
        deduplicated: boolean;
      };
      assert.equal(mpOut.deduplicated, false);
      assert.ok(mpOut.gw_path.startsWith("gw://"));

      // (c) JSON base64 with body message_id + claim_id + sha256
      const museUpJson = await httpJson(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msg1.id,
          claim_id: msg1.claim_id,
          sha256: sampleTextSha,
          filename: "note.txt",
          mime_type: "text/plain; charset=utf-8",
          content_base64: sampleText.toString("base64"),
        }),
      });
      assert.equal(museUpJson.status, 201);
      const jsonOut = museUpJson.body as {
        ok: boolean;
        gw_path: string;
        id: string;
        deduplicated: boolean;
      };
      assert.equal(jsonOut.deduplicated, false);
      assert.ok(jsonOut.gw_path.startsWith("gw://"));

      // Fake gw:// owned by nobody fails submit_result validation cleanly
      const badSubmit = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msg1.id,
          claim_id: msg1.claim_id,
          status: "done",
          output: {
            file_paths: ["gw://00000000-0000-0000-0000-000000000000/nope.png"],
            notes: null,
            text: "Should reject",
          },
        }),
      });
      assert.equal(badSubmit.status, 400);

      // Attaching owner-uploaded file (up1Json.path) to submit_result -> 403 file_binding_mismatch
      const ownerFileSubmit = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msg1.id,
          claim_id: msg1.claim_id,
          status: "done",
          output: {
            file_paths: [up1Json.path],
            notes: null,
            text: "Should reject owner file",
          },
        }),
      });
      assert.equal(ownerFileSubmit.status, 403);
      assert.equal(
        (ownerFileSubmit.body as { error?: string }).error,
        "file_binding_mismatch",
      );

      // Valid submit_result with all 3 gw:// files succeeds
      const okSubmit = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msg1.id,
          claim_id: msg1.claim_id,
          status: "done",
          output: {
            file_paths: [rawOut.gw_path, mpOut.gw_path, jsonOut.gw_path],
            notes: null,
            text: "Uploaded 3 gateway outputs",
          },
        }),
      });
      assert.equal(okSubmit.status, 200);

      // Upload against an already-completed message (msg1) -> 409 claim_mismatch
      const uploadAfterDone = await httpJson(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "after-done.png",
          "x-message-id": msg1.id,
          "x-claim-id": msg1.claim_id,
        },
        body: samplePng,
      });
      assert.equal(uploadAfterDone.status, 409);
      assert.equal((uploadAfterDone.body as { error?: string }).error, "claim_mismatch");

      // Direct 1-on-1 cross-job gw_path rejection (done & failed) + expired-claim upload (409 claim_expired)
      const subExpMsg = await httpJson(`${srv4.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: museGwA.recipient,
          action: "chat",
          params: { prompt: "Expired claim upload check" },
        }),
      });
      assert.equal(subExpMsg.status, 201);
      const expClaimRes = await httpJson(`${srv4.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const expMsg = (expClaimRes.body as { message: { id: string; claim_id: string } }).message;
      assert.ok(expMsg);
      const rwDb4 = new Database(srv4.dbPath);
      rwDb4
        .prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 60_000).toISOString(), expMsg.id);
      rwDb4.close();

      const uploadExpiredClaim = await httpJson(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "expired-claim.png",
          "x-message-id": expMsg.id,
          "x-claim-id": expMsg.claim_id,
        },
        body: samplePng,
      });
      assert.equal(uploadExpiredClaim.status, 409);
      assert.equal((uploadExpiredClaim.body as { error?: string }).error, "claim_expired");

      // Clean up expired lease so queue stays tidy, then submit direct job msg2
      const subMsg2 = await httpJson(`${srv4.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: museGwA.recipient,
          action: "chat",
          params: { prompt: "Direct job #2 isolation check" },
        }),
      });
      assert.equal(subMsg2.status, 201);
      const claim2Res = await httpJson(`${srv4.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msg2Direct = (claim2Res.body as { message: { id: string; claim_id: string } }).message;
      assert.ok(msg2Direct);
      assert.notEqual(msg2Direct.id, msg1.id);

      for (const st of ["done", "failed"] as const) {
        const crossJobDirect = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
          method: "POST",
          headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
          body: JSON.stringify({
            message_id: msg2Direct.id,
            claim_id: msg2Direct.claim_id,
            status: st,
            output: {
              file_paths: [rawOut.gw_path],
              notes: null,
              text: st === "done" ? "Cross-job file should fail" : null,
            },
            ...(st === "failed" ? { error: "failed_with_foreign_file" } : {}),
          }),
        });
        assert.equal(crossJobDirect.status, 403);
        assert.equal(
          (crossJobDirect.body as { error?: string }).error,
          "file_binding_mismatch",
        );
      }

      const okSubmit2 = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msg2Direct.id,
          claim_id: msg2Direct.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Direct job #2 isolated OK" },
        }),
      });
      assert.equal(okSubmit2.status, 200);

      // 4) Dashboard temp-link, raw & thumb (legacy /... rejected 400)
      const badTlRes = await httpJson(`${srv4.baseUrl}/api/resources/temp-link`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/legacy/out.png" }),
      });
      assert.equal(badTlRes.status, 400);

      const tlRes = await httpJson(`${srv4.baseUrl}/api/resources/temp-link`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: jsonOut.gw_path }),
      });
      assert.equal(tlRes.status, 200);
      const proxyLink = (tlRes.body as { link: string }).link;
      assert.ok(proxyLink.startsWith("/api/files/"), proxyLink);
      const dlProxy = await fetch(`${srv4.baseUrl}${proxyLink}`);
      assert.equal(dlProxy.status, 200);
      assert.deepEqual(Buffer.from(await dlProxy.arrayBuffer()), sampleText);

      // GET /api/resources/raw with HMAC signature (valid -> 200, bad_signature -> 403, expired -> 403)
      const rawExp = Math.floor(Date.now() / 1000) + 120;
      const rawSig = crypto
        .createHmac("sha256", signingSecret)
        .update(`resource-raw-v1|${jsonOut.gw_path}|${rawExp}`)
        .digest("hex");
      const rawRes = await fetch(
        `${srv4.baseUrl}/api/resources/raw?path=${encodeURIComponent(jsonOut.gw_path)}&exp=${rawExp}&sig=${rawSig}`,
      );
      assert.equal(rawRes.status, 200);
      assert.deepEqual(Buffer.from(await rawRes.arrayBuffer()), sampleText);

      const badSigRaw = await fetch(
        `${srv4.baseUrl}/api/resources/raw?path=${encodeURIComponent(jsonOut.gw_path)}&exp=${rawExp}&sig=${"0".repeat(64)}`,
      );
      assert.equal(badSigRaw.status, 403);

      const thumbPng = await fetch(`${srv4.baseUrl}/api/resources/thumb`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: rawOut.gw_path }),
      });
      assert.equal(thumbPng.status, 200);
      assert.equal(thumbPng.headers.get("content-type"), "image/webp");
      const thumbBuf = Buffer.from(await thumbPng.arrayBuffer());
      assert.ok(thumbBuf.length > 12, "WebP thumbnail should be non-empty");
      assert.equal(thumbBuf.subarray(0, 4).toString("ascii"), "RIFF");
      assert.equal(thumbBuf.subarray(8, 12).toString("ascii"), "WEBP");

      const rawPngTl = await httpJson(`${srv4.baseUrl}/api/resources/temp-link`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: rawOut.gw_path }),
      });
      assert.equal(rawPngTl.status, 200);
      const rawPngProxy = await fetch(`${srv4.baseUrl}${(rawPngTl.body as { link: string }).link}`);
      assert.equal(rawPngProxy.status, 200);
      assert.deepEqual(Buffer.from(await rawPngProxy.arrayBuffer()), rawPng);

      const rawPngSig = crypto
        .createHmac("sha256", signingSecret)
        .update(`resource-raw-v1|${rawOut.gw_path}|${rawExp}`)
        .digest("hex");
      const rawPngRes = await fetch(
        `${srv4.baseUrl}/api/resources/raw?path=${encodeURIComponent(rawOut.gw_path)}&exp=${rawExp}&sig=${rawPngSig}`,
      );
      assert.equal(rawPngRes.status, 200);
      assert.deepEqual(Buffer.from(await rawPngRes.arrayBuffer()), rawPng);

      const thumbTxt = await fetch(`${srv4.baseUrl}/api/resources/thumb`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: jsonOut.gw_path }),
      });
      assert.equal(thumbTxt.status, 404);

      // 5) Group Muse A -> Muse B gw:// bridge + reference_file_paths_by_recipient + WebSocket reference_signed_urls
      const grp = await httpJson(`${srv4.baseUrl}/api/groups`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "GW Group",
          members: [
            { muse_recipient: museGwA.recipient, name: "MuseGwA" },
            { muse_recipient: museGwB.recipient, name: "MuseGwB" },
          ],
        }),
      });
      assert.equal(grp.status, 201);
      const grpId = (grp.body as { id: string }).id;

      const grpMsg = await httpJson(`${srv4.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          group_id: grpId,
          action: "chat",
          params: { prompt: "@MuseGwA make asset for stage 2" },
          reference_file_paths_by_recipient: {
            [museGwA.recipient]: [up1Json.path],
          },
        }),
      });
      assert.equal(grpMsg.status, 201);

      const claimGrpA = await httpJson(`${srv4.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msgGrpA = (claimGrpA.body as {
        message: {
          id: string;
          claim_id: string;
          params?: { reference_file_paths?: string[] };
          reference_signed_urls?: Array<{ path: string; signed_url: string }>;
        };
      }).message;
      assert.ok(msgGrpA);
      assert.deepEqual(msgGrpA.params?.reference_file_paths, [up1Json.path]);
      assert.ok(
        (msgGrpA.reference_signed_urls ?? []).some((s) => s.path === up1Json.path),
        "Expected signed URL for reference_file_paths_by_recipient",
      );

      // Attaching msg1's rawOut.gw_path to msgGrpA must fail -> 403 file_binding_mismatch
      const crossMsgSubmit = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgGrpA.id,
          claim_id: msgGrpA.claim_id,
          status: "done",
          output: {
            file_paths: [rawOut.gw_path],
            notes: null,
            text: "@MuseGwB should reject stale claim file",
          },
        }),
      });
      assert.equal(crossMsgSubmit.status, 403);
      assert.equal(
        (crossMsgSubmit.body as { error?: string }).error,
        "file_binding_mismatch",
      );

      // Upload a file properly bound to (msgGrpA.id, msgGrpA.claim_id)
      const grpUploadRes = await fetch(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "grp-stage1.png",
          "x-message-id": msgGrpA.id,
          "x-claim-id": msgGrpA.claim_id,
          "x-content-sha256": sha256BufHex(grpPng),
        },
        body: grpPng,
      });
      assert.equal(grpUploadRes.status, 201);
      const grpOut = (await grpUploadRes.json()) as { gw_path: string };

      // MuseGwB connects via WebSocket BEFORE MuseGwA submits -> receives turn-2 message_available bell, then claims via HTTP with reference_signed_urls
      const wsB = await openWsClient(srv4.baseUrl, museGwB.token);
      await wsB.nextFrame((f) => f.type === "welcome");

      const subGrpA = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgGrpA.id,
          claim_id: msgGrpA.claim_id,
          status: "done",
          output: {
            file_paths: [grpOut.gw_path],
            notes: null,
            text: "@MuseGwB please review this gw:// file",
          },
        }),
      });
      assert.equal(subGrpA.status, 200);

      const wsTurn2Bell = await wsB.nextFrame((f) => f.type === "message_available");
      assert.equal(wsTurn2Bell.recipient, museGwB.recipient);
      await wsB.closeAndWait();

      const claimGrpBRes = await httpJson(`${srv4.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museGwB.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(claimGrpBRes.status, 200);
      const msgGrpB = (claimGrpBRes.body as {
        message: {
          id: string;
          claim_id: string;
          params?: { reference_file_paths?: string[] };
          reference_signed_urls?: Array<{ path: string; signed_url: string }>;
        } | null;
      }).message!;
      assert.ok(msgGrpB, "Expected HTTP claim_message for MuseGwB turn-2");
      assert.equal(msgGrpB.id, wsTurn2Bell.message_id);
      const refsB = msgGrpB.params?.reference_file_paths ?? [];
      assert.ok(refsB.includes(grpOut.gw_path), "Group bridge did not forward gw:// path");
      const signedB = msgGrpB.reference_signed_urls ?? [];
      assert.ok(signedB.some((s) => s.path === grpOut.gw_path && s.signed_url.includes("/functions/v1/files/")));

      // MuseGwB trying to attach MuseGwA's grpOut.gw_path -> 403 file_binding_mismatch
      const crossMuseSubmit = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwB.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgGrpB.id,
          claim_id: msgGrpB.claim_id,
          status: "done",
          output: { file_paths: [grpOut.gw_path], notes: null, text: "Foreign file" },
        }),
      });
      assert.equal(crossMuseSubmit.status, 403);
      assert.equal(
        (crossMuseSubmit.body as { error?: string }).error,
        "file_binding_mismatch",
      );

      const okGrpB = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwB.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgGrpB.id,
          claim_id: msgGrpB.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Received gw:// over WS" },
        }),
      });
      assert.equal(okGrpB.status, 200);

      // 6) /v1/images/edits (saves input as gw:// and resolves gw:// output)
      const gwKeyRes = await httpJson(`${srv4.baseUrl}/api/keys`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok4}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "GwFilesKey" }),
      });
      const gwApiKey = (gwKeyRes.body as { key: string }).key;

      const editForm = new FormData();
      editForm.append("model", "musegwa");
      editForm.append("prompt", "Add dramatic lighting");
      editForm.append("response_format", "b64_json");
      editForm.append("image", new Blob([editInPng], { type: "image/png" }), "input.png");

      let earlyEditError: string | null = null;
      const editPromise = fetch(`${srv4.baseUrl}/v1/images/edits`, {
        method: "POST",
        headers: { Authorization: `Bearer ${gwApiKey}` },
        body: editForm,
      }).then(async (r) => {
        if (!r.ok && !editClaimed) {
          earlyEditError = `${r.status}: ${await r.text()}`;
        }
        return r;
      });

      // Poll claim_message from MuseGwA until it gets the /v1/images/edits job
      let editClaimed: {
        id: string;
        claim_id: string;
        params?: { reference_file_paths?: string[] };
        reference_signed_urls?: Array<{ path: string; signed_url: string }>;
      } | null = null;
      for (let i = 0; i < 40; i++) {
        if (earlyEditError) break;
        const c = await httpJson(`${srv4.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
          body: JSON.stringify({ wait_seconds: 1 }),
        });
        const m = (c.body as { message?: typeof editClaimed }).message ?? null;
        if (m) {
          editClaimed = m;
          break;
        }
      }
      assert.ok(editClaimed, `Expected MuseGwA to claim /v1/images/edits job (${earlyEditError ?? "timeout"})`);
      const inRefs = editClaimed.params?.reference_file_paths ?? [];
      assert.ok(inRefs.some((p) => p.startsWith("gw://")), `Expected gw:// ref from /v1/images/edits, got ${JSON.stringify(inRefs)}`);
      assert.ok(
        (editClaimed.reference_signed_urls ?? []).some((s) => s.path === inRefs[0]),
        "Expected signed URL for /v1/images/edits input",
      );

      // Upload output bound to (editClaimed.id, editClaimed.claim_id)
      const editUpRes = await fetch(`${srv4.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGwA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "edited-out.png",
          "x-message-id": editClaimed.id,
          "x-claim-id": editClaimed.claim_id,
          "x-content-sha256": sha256BufHex(editOutPng),
        },
        body: editOutPng,
      });
      assert.equal(editUpRes.status, 201);
      const editOut = (await editUpRes.json()) as { gw_path: string };

      const editSubmitRes = await httpJson(`${srv4.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": museGwA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: editClaimed.id,
          claim_id: editClaimed.claim_id,
          status: "done",
          output: { file_paths: [editOut.gw_path], notes: null, text: "Edited via gw://" },
        }),
      });
      assert.equal(editSubmitRes.status, 200);

      const editResp = await editPromise;
      assert.equal(editResp.status, 200);
      const editJson = (await editResp.json()) as { data?: Array<{ b64_json?: string }> };
      assert.equal(editJson.data?.[0]?.b64_json, editOutPng.toString("base64"));
    });

    await srv4.stop();

    // =========================================================================
    // 13a-13d. WS Resilience, HTTP Fallback, Reconnect Sync, Races & Replays
    // =========================================================================
    const srv5 = await startIsolatedServer({
      tmpDir,
      label: "ws-resilience",
      ownerEmail,
      ownerPassword: initialPassword,
      signingSecret,
      patchPrivatePem: ed25519.privatePem,
      patchPublicBase64: ed25519.publicKeyBase64,
    });
    servers.push(srv5);
    const ownerTok5 = await loginOwner(srv5.baseUrl, ownerEmail, initialPassword);
    const ownerHeaders5 = {
      Authorization: `Bearer ${ownerTok5}`,
      "Content-Type": "application/json",
    };

    await test("13a. No-WS / WS-off HTTP polling (claim_message, claim_patch, bound upload, submit_result)", async () => {
      const fbMuse = await seedMuseOn(srv5.baseUrl, ownerTok5, "FallbackMuse");
      // Never open WS for fbMuse (pure HTTP polling path); first claim_message marks setup_done=1
      const emptyPoll = await httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: {
          "x-relay-token": fbMuse.token,
          "X-Relay-Version": "2.0.0",
          "X-Patch-Seq": "4",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(emptyPoll.status, 200);
      assert.deepEqual(emptyPoll.body, { message: null });

      const subRes = await httpJson(`${srv5.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders5,
        body: JSON.stringify({
          recipient: fbMuse.recipient,
          action: "chat",
          params: { prompt: "Delivered while WS off" },
        }),
      });
      assert.equal(subRes.status, 201);
      const msgId = (subRes.body as { message_id: string }).message_id;

      const claimRes = await httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": fbMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({ wait_seconds: 2 }),
      });
      assert.equal(claimRes.status, 200);
      const claimed = (claimRes.body as {
        message: { id: string; claim_id: string; params: { prompt: string } } | null;
      }).message;
      assert.ok(claimed, "Expected HTTP claim_message polling to retrieve queued message");
      assert.equal(claimed.id, msgId);
      assert.equal(claimed.params.prompt, "Delivered while WS off");

      const payloadBuf = Buffer.from("http-fallback-output-bytes", "utf8");
      const upRes = await fetch(`${srv5.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": fbMuse.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "fallback.txt",
          "x-message-id": claimed.id,
          "x-claim-id": claimed.claim_id,
          "x-content-sha256": sha256BufHex(payloadBuf),
        },
        body: payloadBuf,
      });
      assert.equal(upRes.status, 201);
      const upJson = (await upRes.json()) as { gw_path: string };

      const doneRes = await httpJson(`${srv5.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": fbMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: claimed.id,
          claim_id: claimed.claim_id,
          status: "done",
          output: { file_paths: [upJson.gw_path], notes: null, text: "HTTP fallback complete" },
        }),
      });
      assert.equal(doneRes.status, 200);
      assert.deepEqual(doneRes.body, { ok: true, message_id: claimed.id, status: "done" });
    });

    await test("13b. WS reconnect re-emits pending bells (and emits 0 bells when queue is empty)", async () => {
      const rcMuse = await seedMuseOn(srv5.baseUrl, ownerTok5, "ReconnectMuse");
      const ws1 = await openWsClient(srv5.baseUrl, rcMuse.token, {
        "X-Relay-Version": "1.0.0",
        "X-Patch-Seq": "0",
      });
      await ws1.nextFrame((f) => f.type === "welcome");
      ws1.sendJson({ type: "ping", id: "rc-init" });
      await ws1.nextFrame((f) => f.type === "pong" && f.id === "rc-init");
      await ws1.closeAndWait();

      // Queue 55 messages (> WS_MAX_BELL_BATCH=50) + 1 migration while disconnected
      const sentIds: string[] = [];
      for (let idx = 1; idx <= 55; idx++) {
        const sub = await httpJson(`${srv5.baseUrl}/api/messages/submit`, {
          method: "POST",
          headers: ownerHeaders5,
          body: JSON.stringify({
            recipient: rcMuse.recipient,
            action: "chat",
            params: { prompt: `Missed Msg ${idx}` },
          }),
        });
        assert.equal(sub.status, 201);
        sentIds.push((sub.body as { message_id: string }).message_id);
      }

      const migRes = await httpJson(`${srv5.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders5,
        body: JSON.stringify({
          direction: "upgrade",
          semver: "1.0.1",
          prompt: "Reconnect sync migration 1.0.1",
        }),
      });
      assert.equal(migRes.status, 201);

      // Reconnect WS -> expect welcome + 55 message_available bells + 1 patch_available bell (without claiming!)
      const ws2 = await openWsClient(srv5.baseUrl, rcMuse.token, {
        "X-Relay-Version": "1.0.0",
        "X-Patch-Seq": "0",
      });
      await ws2.nextFrame((f) => f.type === "welcome");

      const bellMsgIds: string[] = [];
      for (let i = 0; i < 55; i++) {
        const bf = await ws2.nextFrame((f) => f.type === "message_available", 10_000);
        assert.deepEqual(Object.keys(bf).sort(), ["message_id", "recipient", "type"]);
        assert.equal(bf.recipient, rcMuse.recipient);
        bellMsgIds.push(String(bf.message_id));
      }
      assert.deepEqual(
        [...bellMsgIds].sort(),
        [...sentIds].sort(),
        "Expected reconnect to emit message_available bells for all 55 pending messages",
      );

      const pBell = await ws2.nextFrame((f) => f.type === "patch_available");
      assert.deepEqual(Object.keys(pBell).sort(), ["patch_id", "recipient", "type"]);
      assert.equal(pBell.recipient, rcMuse.recipient);

      // Verify all 55 messages and the patch are still pending in DB before HTTP claim
      const roBeforeHttp = new Database(srv5.dbPath, { readonly: true });
      const pendingMsgCount = (
        roBeforeHttp
          .prepare("SELECT COUNT(*) AS cnt FROM relay_messages WHERE LOWER(recipient) = ? AND status = 'pending'")
          .get(rcMuse.recipient) as { cnt: number }
      ).cnt;
      const pendingPatchCount = (
        roBeforeHttp
          .prepare("SELECT COUNT(*) AS cnt FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'pending'")
          .get(rcMuse.recipient) as { cnt: number }
      ).cnt;
      roBeforeHttp.close();
      assert.equal(pendingMsgCount, 55, "WS reconnect bells must NOT claim messages");
      assert.equal(pendingPatchCount, 1, "WS reconnect bell must NOT claim patch");

      // Claim all 55 messages via HTTP claim_message and submit results over WS
      const claimedMsgs: Array<{ id: string; claim_id: string }> = [];
      for (let i = 0; i < 55; i++) {
        const cr = await httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: { "x-relay-token": rcMuse.token, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(cr.status, 200);
        const cm = (cr.body as { message: { id: string; claim_id: string } | null }).message;
        assert.ok(cm, `Expected HTTP claim_message #${i + 1} to succeed`);
        claimedMsgs.push(cm);
      }
      const emptyAfter = await httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": rcMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.deepEqual(emptyAfter.body, { message: null });

      const cpRes = await httpJson(`${srv5.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": rcMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpRes.status, 200);
      const claimedPatch = (cpRes.body as { patch: { id: string; claim_id: string; semver: string } | null }).patch;
      assert.ok(claimedPatch);
      assert.equal(claimedPatch.id, pBell.patch_id);
      assert.equal(claimedPatch.semver, "1.0.1");

      await Promise.all(
        claimedMsgs.map(async (m, idx) => {
          const ackId = `rc-sr-${idx}`;
          ws2.sendJson({
            type: "submit_result",
            id: ackId,
            message_id: m.id,
            claim_id: m.claim_id,
            status: "done",
            output: { file_paths: [], notes: null, text: `Reconnected reply ${idx + 1}` },
          });
          const ack = await ws2.nextFrame((f) => f.type === "submit_result_ack" && f.id === ackId);
          assert.equal(ack.status, 200);
        }),
      );

      ws2.sendJson({
        type: "submit_patch_result",
        id: "rc-spr-1",
        patch_id: claimedPatch.id,
        claim_id: claimedPatch.claim_id,
        status: "applied",
        result: { semver: "1.0.1", patch_seq: 1 },
      });
      const pAck = await ws2.nextFrame((f) => f.type === "submit_patch_result_ack" && f.id === "rc-spr-1");
      assert.equal(pAck.status, 201);
      await ws2.closeAndWait();

      // Reconnect when NO pending messages/patches remain -> welcome + pong only, 0 stray bells!
      const ws3 = await openWsClient(srv5.baseUrl, rcMuse.token, {
        "X-Relay-Version": "1.0.1",
        "X-Patch-Seq": "1",
      });
      await ws3.nextFrame((f) => f.type === "welcome");
      ws3.sendJson({ type: "ping", id: "rc-empty-check" });
      await ws3.nextFrame((f) => f.type === "pong" && f.id === "rc-empty-check");
      await sleep(50);
      const strayBells = ws3.drainFrames(
        (f) => f.type === "message_available" || f.type === "patch_available" || f.type === "message" || f.type === "patch",
      );
      assert.equal(strayBells.length, 0, `Expected 0 bells when queue is empty, got ${JSON.stringify(strayBells)}`);
      await ws3.closeAndWait();
    });

    await test("13c. Concurrent HTTP claim_message & claim_patch races -> strictly 1 winner, losers get null", async () => {
      const raceMuse = await seedMuseOn(srv5.baseUrl, ownerTok5, "RaceMuse");
      const initWs = await openWsClient(srv5.baseUrl, raceMuse.token, {
        "X-Relay-Version": "1.0.1",
        "X-Patch-Seq": "1",
      });
      await initWs.nextFrame((f) => f.type === "welcome");
      initWs.sendJson({ type: "ping", id: "race-init" });
      await initWs.nextFrame((f) => f.type === "pong" && f.id === "race-init");

      // Concurrent HTTP claim_message race (3 rounds: 2-3 parallel HTTP claim_message calls while WS bell rings)
      for (let round = 1; round <= 3; round++) {
        const sub = await httpJson(`${srv5.baseUrl}/api/messages/submit`, {
          method: "POST",
          headers: ownerHeaders5,
          body: JSON.stringify({
            recipient: raceMuse.recipient,
            action: "chat",
            params: { prompt: `Concurrent HTTP race round ${round}` },
          }),
        });
        assert.equal(sub.status, 201);
        const targetId = (sub.body as { message_id: string }).message_id;

        const bell = await initWs.nextFrame(
          (f) => f.type === "message_available" && f.message_id === targetId,
        );
        assert.equal(bell.recipient, raceMuse.recipient);

        const [h1, h2, h3] = await Promise.all([
          httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
            method: "POST",
            headers: { "x-relay-token": raceMuse.token, "Content-Type": "application/json" },
            body: "{}",
          }),
          httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
            method: "POST",
            headers: { "x-relay-token": raceMuse.token, "Content-Type": "application/json" },
            body: "{}",
          }),
          httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
            method: "POST",
            headers: { "x-relay-token": raceMuse.token, "Content-Type": "application/json" },
            body: "{}",
          }),
        ]);

        const winners: Array<{ id: string; claim_id: string }> = [];
        let nullCount = 0;
        for (const hr of [h1, h2, h3]) {
          assert.equal(hr.status, 200);
          const m = (hr.body as { message: { id: string; claim_id: string } | null }).message;
          if (m) {
            winners.push(m);
          } else {
            assert.deepEqual(hr.body, { message: null });
            nullCount++;
          }
        }
        assert.equal(winners.length, 1, `Message race round ${round} must yield strictly 1 winner, got ${winners.length}`);
        assert.equal(nullCount, 2, `Message race round ${round} must yield 2 nulls`);
        assert.equal(winners[0]!.id, targetId);

        const done = await httpJson(`${srv5.baseUrl}/functions/v1/submit_result`, {
          method: "POST",
          headers: { "x-relay-token": raceMuse.token, "Content-Type": "application/json" },
          body: JSON.stringify({
            message_id: winners[0]!.id,
            claim_id: winners[0]!.claim_id,
            status: "done",
            output: { file_paths: [], notes: null, text: `Race round ${round} done` },
          }),
        });
        assert.equal(done.status, 200);
      }

      // Patch race: queue migration 1.0.2, await patch_available bell, then race 2 concurrent HTTP claim_patch calls
      const migRace = await httpJson(`${srv5.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders5,
        body: JSON.stringify({
          direction: "upgrade",
          semver: "1.0.2",
          prompt: "Concurrent HTTP patch race 1.0.2",
        }),
      });
      assert.equal(migRace.status, 201);

      const patchBell = await initWs.nextFrame((f) => f.type === "patch_available");
      assert.equal(patchBell.recipient, raceMuse.recipient);

      const [hp1, hp2] = await Promise.all([
        httpJson(`${srv5.baseUrl}/functions/v1/claim_patch`, {
          method: "POST",
          headers: { "x-relay-token": raceMuse.token, "Content-Type": "application/json" },
          body: "{}",
        }),
        httpJson(`${srv5.baseUrl}/functions/v1/claim_patch`, {
          method: "POST",
          headers: { "x-relay-token": raceMuse.token, "Content-Type": "application/json" },
          body: "{}",
        }),
      ]);

      const patchWinners: Array<{ id: string; claim_id: string; semver: string }> = [];
      let patchNulls = 0;
      for (const hpr of [hp1, hp2]) {
        assert.equal(hpr.status, 200);
        const p = (hpr.body as { patch: { id: string; claim_id: string; semver: string } | null }).patch;
        if (p) {
          patchWinners.push(p);
        } else {
          assert.deepEqual(hpr.body, { patch: null });
          patchNulls++;
        }
      }
      assert.equal(patchWinners.length, 1, `Patch race must yield strictly 1 winner, got ${patchWinners.length}`);
      assert.equal(patchNulls, 1);
      assert.equal(patchWinners[0]!.semver, "1.0.2");

      const donePatch = await httpJson(`${srv5.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": raceMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          patch_id: patchWinners[0]!.id,
          claim_id: patchWinners[0]!.claim_id,
          status: "applied",
          result: { semver: "1.0.2", patch_seq: 2 },
        }),
      });
      assert.equal(donePatch.status, 201);
      await initWs.closeAndWait();
    });

    await test("13d. Replay submit across WS & cross-transport + upload retry dedup", async () => {
      const repMuse = await seedMuseOn(srv5.baseUrl, ownerTok5, "ReplayMuse");
      const ws = await openWsClient(srv5.baseUrl, repMuse.token, {
        "X-Relay-Version": "1.0.2",
        "X-Patch-Seq": "2",
      });
      await ws.nextFrame((f) => f.type === "welcome");
      ws.sendJson({ type: "ping", id: "rep-init" });
      await ws.nextFrame((f) => f.type === "pong" && f.id === "rep-init");

      // Message submit + WS bell -> HTTP claim + bound upload retry dedup + WS/HTTP replay + mismatch 409
      const sub = await httpJson(`${srv5.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders5,
        body: JSON.stringify({
          recipient: repMuse.recipient,
          action: "chat",
          params: { prompt: "Replay submit test" },
        }),
      });
      assert.equal(sub.status, 201);
      const subId = (sub.body as { message_id: string }).message_id;

      const bell = await ws.nextFrame((f) => f.type === "message_available" && f.message_id === subId);
      assert.equal(bell.recipient, repMuse.recipient);

      const clRes = await httpJson(`${srv5.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": repMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(clRes.status, 200);
      const msg = (clRes.body as { message: { id: string; claim_id: string } }).message;
      assert.ok(msg);
      assert.equal(msg.id, subId);

      const upBuf = Buffer.from("replay-dedup-file", "utf8");
      const upSha = sha256BufHex(upBuf);

      // 5 concurrent uploads for the same (message_id, claim_id, sha256) -> 1 created, 4 deduplicated, 1 DB row
      const concUploads = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${srv5.baseUrl}/functions/v1/upload`, {
            method: "POST",
            headers: {
              "x-relay-token": repMuse.token,
              "Content-Type": "application/octet-stream",
              "x-file-name": "replay.txt",
              "x-message-id": msg.id,
              "x-claim-id": msg.claim_id,
              "x-content-sha256": upSha,
            },
            body: upBuf,
          }).then(async (r) => ({
            status: r.status,
            body: (await r.json()) as { id: string; gw_path: string; deduplicated: boolean },
          })),
        ),
      );
      for (const cu of concUploads) {
        assert.ok(cu.status === 200 || cu.status === 201, `Unexpected concurrent upload status ${cu.status}`);
        assert.equal(cu.body.id, concUploads[0]!.body.id);
        assert.equal(cu.body.gw_path, concUploads[0]!.body.gw_path);
      }
      const createdUploads = concUploads.filter((c) => !c.body.deduplicated);
      const dedupedUploads = concUploads.filter((c) => c.body.deduplicated);
      assert.equal(createdUploads.length, 1, `Expected 1 non-deduplicated concurrent upload, got ${createdUploads.length}`);
      assert.equal(dedupedUploads.length, 4);
      assert.equal(createdUploads[0]!.status, 201);
      assert.ok(dedupedUploads.every((d) => d.status === 200));

      const readFileRowsForBinding = () => {
        const ro = new Database(srv5.dbPath, { readonly: true });
        try {
          return ro
            .prepare(
              `SELECT id, disk_path
               FROM relay_files
               WHERE recipient = ? AND message_id = ? AND claim_id = ? AND sha256 = ?`,
            )
            .all(repMuse.recipient, msg.id, msg.claim_id, upSha) as Array<{
            id: string;
            disk_path: string;
          }>;
        } finally {
          ro.close();
        }
      };

      const rowsAfterConc = readFileRowsForBinding();
      assert.equal(rowsAfterConc.length, 1, "Concurrent uploads must persist strictly 1 relay_files row");
      const staleAbsPath = path.join(path.dirname(srv5.dbPath), "files", rowsAfterConc[0]!.disk_path);
      assert.ok(fs.existsSync(staleAbsPath), "Expected uploaded file on disk");

      // Stale disk recovery: delete physical file on disk, retry upload -> 201 replaces stale row with valid file
      fs.rmSync(staleAbsPath, { force: true });
      assert.equal(fs.existsSync(staleAbsPath), false);

      const recoverRes = await fetch(`${srv5.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": repMuse.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "replay.txt",
          "x-message-id": msg.id,
          "x-claim-id": msg.claim_id,
          "x-content-sha256": upSha,
        },
        body: upBuf,
      });
      assert.equal(recoverRes.status, 201);
      const recoveredJson = (await recoverRes.json()) as {
        id: string;
        gw_path: string;
        deduplicated: boolean;
      };
      assert.equal(recoveredJson.deduplicated, false);
      assert.notEqual(recoveredJson.id, rowsAfterConc[0]!.id);

      const rowsAfterRecover = readFileRowsForBinding();
      assert.equal(rowsAfterRecover.length, 1, "Stale row must be replaced cleanly (1 row total)");
      assert.equal(rowsAfterRecover[0]!.id, recoveredJson.id);
      const recoveredAbsPath = path.join(path.dirname(srv5.dbPath), "files", rowsAfterRecover[0]!.disk_path);
      assert.deepEqual(fs.readFileSync(recoveredAbsPath), upBuf);

      const resultBody = {
        message_id: msg.id,
        claim_id: msg.claim_id,
        status: "done",
        output: { file_paths: [recoveredJson.gw_path], notes: null, text: "Replay canonical" },
        error: null,
      };

      ws.sendJson({ type: "submit_result", id: "sr-1", ...resultBody });
      const ack1 = await ws.nextFrame((f) => f.type === "submit_result_ack" && f.id === "sr-1");
      assert.equal(ack1.status, 200);
      assert.deepEqual(ack1.body, { ok: true, message_id: msg.id, status: "done" });

      // Delete the uploaded disk file AFTER first submit_result -> replays must still return 200
      fs.rmSync(recoveredAbsPath, { force: true });

      // Identical replay over WS
      ws.sendJson({ type: "submit_result", id: "sr-2", ...resultBody });
      const ack2 = await ws.nextFrame((f) => f.type === "submit_result_ack" && f.id === "sr-2");
      assert.equal(ack2.status, 200);
      assert.deepEqual(ack2.body, ack1.body);

      // Identical cross-transport replay over HTTP
      const httpMsgReplay = await httpJson(`${srv5.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": repMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify(resultBody),
      });
      assert.equal(httpMsgReplay.status, 200);
      assert.deepEqual(httpMsgReplay.body, ack1.body);

      // Mismatched replay over WS -> 409 result_already_exists
      ws.sendJson({
        type: "submit_result",
        id: "sr-mismatch",
        ...resultBody,
        output: { file_paths: [recoveredJson.gw_path], notes: null, text: "TAMPERED REPLAY" },
      });
      const ackMismatch = await ws.nextFrame(
        (f) => f.type === "submit_result_ack" && f.id === "sr-mismatch",
      );
      assert.equal(ackMismatch.status, 409);
      assert.deepEqual(ackMismatch.body, { error: "result_already_exists" });

      // Patch submit_patch_result replay across WS & HTTP + mismatch 409
      const migRep = await httpJson(`${srv5.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders5,
        body: JSON.stringify({
          direction: "upgrade",
          semver: "1.0.3",
          prompt: "Replay patch 1.0.3",
        }),
      });
      assert.equal(migRep.status, 201);

      const pBell = await ws.nextFrame((f) => f.type === "patch_available");
      assert.equal(pBell.recipient, repMuse.recipient);
      const cpRep = await httpJson(`${srv5.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": repMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpRep.status, 200);
      const patch = (cpRep.body as { patch: { id: string; claim_id: string; semver: string } }).patch;
      assert.ok(patch);
      assert.equal(patch.id, pBell.patch_id);
      assert.equal(patch.semver, "1.0.3");

      const patchResultBody = {
        patch_id: patch.id,
        claim_id: patch.claim_id,
        status: "applied",
        result: { semver: "1.0.3", patch_seq: 3 },
      };

      ws.sendJson({ type: "submit_patch_result", id: "spr-1", ...patchResultBody });
      const pAck1 = await ws.nextFrame((f) => f.type === "submit_patch_result_ack" && f.id === "spr-1");
      assert.equal(pAck1.status, 201);
      assert.deepEqual(pAck1.body, {
        status: "recorded",
        patch_id: patch.id,
        result_status: "applied",
      });

      ws.sendJson({ type: "submit_patch_result", id: "spr-2", ...patchResultBody });
      const pAck2 = await ws.nextFrame((f) => f.type === "submit_patch_result_ack" && f.id === "spr-2");
      assert.equal(pAck2.status, 201);
      assert.deepEqual(pAck2.body, pAck1.body);

      const httpPatchReplay = await httpJson(`${srv5.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": repMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify(patchResultBody),
      });
      assert.equal(httpPatchReplay.status, 201);
      assert.deepEqual(httpPatchReplay.body, pAck1.body);

      ws.sendJson({
        type: "submit_patch_result",
        id: "spr-mismatch",
        patch_id: patch.id,
        claim_id: patch.claim_id,
        status: "failed",
        error: "mismatched_replay",
      });
      const pAckMismatch = await ws.nextFrame(
        (f) => f.type === "submit_patch_result_ack" && f.id === "spr-mismatch",
      );
      assert.equal(pAckMismatch.status, 409);
      assert.deepEqual(pAckMismatch.body, { error: "result_already_exists" });

      await ws.closeAndWait();
    });

    await srv5.stop();

    // =========================================================================
    // 13e. Rollback Patch Flow (isolated srv6)
    // =========================================================================
    const srv6 = await startIsolatedServer({
      tmpDir,
      label: "rollback-flow",
      ownerEmail,
      ownerPassword: initialPassword,
      signingSecret,
      patchPrivatePem: ed25519.privatePem,
      patchPublicBase64: ed25519.publicKeyBase64,
    });
    servers.push(srv6);

    await test("13e. Rollback patch flow (1.0.0 -> 1.1.0 -> 1.2.0 -> rollback 1.1.0, Ed25519 verify, failed rollback blocks)", async () => {
      const ownerTok6 = await loginOwner(srv6.baseUrl, ownerEmail, initialPassword);
      const ownerHeaders6 = {
        Authorization: `Bearer ${ownerTok6}`,
        "Content-Type": "application/json",
      };

      const rbMuseA = await seedMuseOn(srv6.baseUrl, ownerTok6, "RollbackMuseA");
      const rbMuseB = await seedMuseOn(srv6.baseUrl, ownerTok6, "RollbackMuseB");
      const rbMuseC = await seedMuseOn(srv6.baseUrl, ownerTok6, "RollbackMuseC");

      // Register all 3 at 1.0.0, patch_seq=0
      for (const m of [rbMuseA, rbMuseB, rbMuseC]) {
        const init = await httpJson(`${srv6.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: {
            "x-relay-token": m.token,
            "x-relay-version": "1.0.0",
            "x-patch-seq": "0",
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        assert.equal(init.status, 200);
      }

      // Upgrade 1.0.0 -> 1.1.0 (migration_seq=1) -> 1.2.0 (migration_seq=2)
      for (const [seq, ver] of [
        [1, "1.1.0"],
        [2, "1.2.0"],
      ] as const) {
        const mig = await httpJson(`${srv6.baseUrl}/api/patches/migrations`, {
          method: "POST",
          headers: ownerHeaders6,
          body: JSON.stringify({
            direction: "upgrade",
            semver: ver,
            prompt: `Upgrade to ${ver}`,
          }),
        });
        assert.equal(mig.status, 201);

        for (const m of [rbMuseA, rbMuseB, rbMuseC]) {
          const cp = await httpJson(`${srv6.baseUrl}/functions/v1/claim_patch`, {
            method: "POST",
            headers: { "x-relay-token": m.token, "Content-Type": "application/json" },
            body: "{}",
          });
          assert.equal(cp.status, 200);
          const p = (cp.body as { patch: { id: string; claim_id: string; semver: string; migration_seq: number } | null }).patch;
          assert.ok(p && p.semver === ver && p.migration_seq === seq);

          const pr = await httpJson(`${srv6.baseUrl}/functions/v1/submit_patch_result`, {
            method: "POST",
            headers: { "x-relay-token": m.token, "Content-Type": "application/json" },
            body: JSON.stringify({
              patch_id: p.id,
              claim_id: p.claim_id,
              status: "applied",
              result: { semver: ver, patch_seq: seq },
            }),
          });
          assert.equal(pr.status, 201);
        }
      }

      // Dispatch rollback to 1.1.0 (target_migration_seq: 1, target_semver: "1.1.0")
      const migRb = await httpJson(`${srv6.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders6,
        body: JSON.stringify({
          direction: "rollback",
          semver: "1.1.0",
          target_migration_seq: 1,
          target_semver: "1.1.0",
          prompt: "Rollback to 1.1.0",
        }),
      });
      assert.equal(migRb.status, 201);

      const assertRollbackPatchShape = (p: {
        direction: string;
        semver: string;
        target_semver: string | null;
        target_patch_seq: number | null;
        migration_seq: number | null;
        manifest: Record<string, unknown>;
        signature: string;
      }) => {
        assert.equal(p.direction, "rollback");
        assert.equal(p.semver, "1.1.0");
        assert.equal(p.target_semver, "1.1.0");
        assert.equal(p.target_patch_seq, 1);
        assert.equal(p.migration_seq, 3);
        assert.equal(p.manifest.direction, "rollback");
        assert.equal(p.manifest.target_semver, "1.1.0");
        assert.equal(p.manifest.target_patch_seq, 1);
        assert.deepEqual(p.manifest.operations, [
          { type: "rollback", target_patch_seq: 1, target_semver: "1.1.0" },
        ]);
        const sigOk = crypto.verify(
          null,
          Buffer.from(stableStringify(p.manifest), "utf8"),
          ed25519.publicKeyObj,
          Buffer.from(p.signature, "base64"),
        );
        assert.equal(sigOk, true, "Rollback manifest Ed25519 signature must verify");
      };

      const readMuseState = (recipient: string) => {
        const ro = new Database(srv6.dbPath, { readonly: true });
        try {
          return ro
            .prepare("SELECT relay_version, patch_seq FROM relay_muses WHERE LOWER(recipient) = ?")
            .get(recipient) as { relay_version: string; patch_seq: number };
        } finally {
          ro.close();
        }
      };

      // RollbackMuseA: submit applied with explicit result
      const cpA = await httpJson(`${srv6.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": rbMuseA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpA.status, 200);
      const patchA = (cpA.body as {
        patch: {
          id: string;
          claim_id: string;
          direction: string;
          semver: string;
          target_semver: string | null;
          target_patch_seq: number | null;
          migration_seq: number | null;
          manifest: Record<string, unknown>;
          signature: string;
        } | null;
      }).patch;
      assert.ok(patchA);
      assertRollbackPatchShape(patchA);

      const prA = await httpJson(`${srv6.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": rbMuseA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          patch_id: patchA.id,
          claim_id: patchA.claim_id,
          status: "applied",
          result: { semver: "1.1.0", patch_seq: 1 },
        }),
      });
      assert.equal(prA.status, 201);
      assert.deepEqual(readMuseState(rbMuseA.recipient), { relay_version: "1.1.0", patch_seq: 1 });

      // RollbackMuseC: submit applied with empty result {} -> server rolls back using target_semver & target_patch_seq
      const cpC = await httpJson(`${srv6.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": rbMuseC.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpC.status, 200);
      const patchC = (cpC.body as { patch: typeof patchA }).patch;
      assert.ok(patchC);
      assertRollbackPatchShape(patchC);

      const prC = await httpJson(`${srv6.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": rbMuseC.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          patch_id: patchC.id,
          claim_id: patchC.claim_id,
          status: "applied",
          result: {},
        }),
      });
      assert.equal(prC.status, 201);
      assert.deepEqual(readMuseState(rbMuseC.recipient), { relay_version: "1.1.0", patch_seq: 1 });

      // RollbackMuseB: claim rollback (#3), dispatch #4 (1.3.0) while #3 is processing, fail #3 -> blocked_by_migration_seq: 3
      const cpB = await httpJson(`${srv6.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": rbMuseB.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpB.status, 200);
      const patchB = (cpB.body as { patch: typeof patchA }).patch;
      assert.ok(patchB);
      assertRollbackPatchShape(patchB);

      const mig4 = await httpJson(`${srv6.baseUrl}/api/patches/migrations`, {
        method: "POST",
        headers: ownerHeaders6,
        body: JSON.stringify({
          direction: "upgrade",
          semver: "1.3.0",
          prompt: "Upgrade to 1.3.0",
        }),
      });
      assert.equal(mig4.status, 201);

      const prBFail = await httpJson(`${srv6.baseUrl}/functions/v1/submit_patch_result`, {
        method: "POST",
        headers: { "x-relay-token": rbMuseB.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          patch_id: patchB.id,
          claim_id: patchB.claim_id,
          status: "failed",
          error: "rollback_apply_failed",
        }),
      });
      assert.equal(prBFail.status, 201);

      const cpBBlocked = await httpJson(`${srv6.baseUrl}/functions/v1/claim_patch`, {
        method: "POST",
        headers: { "x-relay-token": rbMuseB.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cpBBlocked.status, 200);
      assert.deepEqual(cpBBlocked.body, {
        patch: null,
        blocked_by_migration_seq: 3,
      });
      assert.deepEqual(readMuseState(rbMuseB.recipient), { relay_version: "1.2.0", patch_seq: 2 });

      // Non-zero starting patch_seq (patch_seq=4, relay_version="2.0.0") on isolated srv7:
      // Verify rollback translates target_migration_seq=1 -> target_patch_seq=5 (not 1),
      // emits rollback operation, and restores patch_seq=5 even if result reports patch_seq=7.
      const srv7 = await startIsolatedServer({
        tmpDir,
        label: "rollback-nonzero",
        ownerEmail,
        ownerPassword: initialPassword,
        signingSecret,
        patchPrivatePem: ed25519.privatePem,
        patchPublicBase64: ed25519.publicKeyBase64,
      });
      servers.push(srv7);
      try {
        const ownerTok7 = await loginOwner(srv7.baseUrl, ownerEmail, initialPassword);
        const ownerHeaders7 = {
          Authorization: `Bearer ${ownerTok7}`,
          "Content-Type": "application/json",
        };
        const rbNz = await seedMuseOn(srv7.baseUrl, ownerTok7, "RollbackMuseNonZero");

        const initNz = await httpJson(`${srv7.baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: {
            "x-relay-token": rbNz.token,
            "x-relay-version": "2.0.0",
            "x-patch-seq": "4",
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        assert.equal(initNz.status, 200);

        // Upgrade 2.0.0 (patch_seq=4) -> 2.1.0 (migration_seq=1, version_seq=5) -> 2.2.0 (migration_seq=2, version_seq=6)
        for (const [mSeq, vSeq, ver] of [
          [1, 5, "2.1.0"],
          [2, 6, "2.2.0"],
        ] as const) {
          const migNz = await httpJson(`${srv7.baseUrl}/api/patches/migrations`, {
            method: "POST",
            headers: ownerHeaders7,
            body: JSON.stringify({
              direction: "upgrade",
              semver: ver,
              prompt: `Upgrade to ${ver}`,
            }),
          });
          assert.equal(migNz.status, 201);

          const cpNz = await httpJson(`${srv7.baseUrl}/functions/v1/claim_patch`, {
            method: "POST",
            headers: { "x-relay-token": rbNz.token, "Content-Type": "application/json" },
            body: "{}",
          });
          assert.equal(cpNz.status, 200);
          const pNz = (cpNz.body as {
            patch: {
              id: string;
              claim_id: string;
              version_seq: number;
              migration_seq: number;
              semver: string;
            } | null;
          }).patch;
          assert.ok(pNz);
          assert.equal(pNz.migration_seq, mSeq);
          assert.equal(pNz.version_seq, vSeq);
          assert.equal(pNz.semver, ver);

          const prNz = await httpJson(`${srv7.baseUrl}/functions/v1/submit_patch_result`, {
            method: "POST",
            headers: { "x-relay-token": rbNz.token, "Content-Type": "application/json" },
            body: JSON.stringify({
              patch_id: pNz.id,
              claim_id: pNz.claim_id,
              status: "applied",
              result: { semver: ver, patch_seq: vSeq },
            }),
          });
          assert.equal(prNz.status, 201);
        }

        // Dispatch rollback targeting migration_seq=1 (2.1.0) -> version_seq=7, target_patch_seq=5
        const migRbNz = await httpJson(`${srv7.baseUrl}/api/patches/migrations`, {
          method: "POST",
          headers: ownerHeaders7,
          body: JSON.stringify({
            direction: "rollback",
            semver: "2.1.0",
            target_migration_seq: 1,
            target_semver: "2.1.0",
            prompt: "Rollback to 2.1.0",
          }),
        });
        assert.equal(migRbNz.status, 201);

        const cpRbNz = await httpJson(`${srv7.baseUrl}/functions/v1/claim_patch`, {
          method: "POST",
          headers: { "x-relay-token": rbNz.token, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(cpRbNz.status, 200);
        const rbPatchNz = (cpRbNz.body as {
          patch: {
            id: string;
            claim_id: string;
            version_seq: number;
            target_patch_seq: number | null;
            target_semver: string | null;
            direction: string;
            manifest: Record<string, unknown>;
            signature: string;
          } | null;
        }).patch;
        assert.ok(rbPatchNz);
        assert.equal(rbPatchNz.version_seq, 7);
        assert.equal(rbPatchNz.direction, "rollback");
        assert.equal(rbPatchNz.target_patch_seq, 5);
        assert.equal(rbPatchNz.target_semver, "2.1.0");
        assert.equal(rbPatchNz.manifest.version_seq, 7);
        assert.equal(rbPatchNz.manifest.target_patch_seq, 5);
        assert.equal(rbPatchNz.manifest.target_semver, "2.1.0");
        assert.deepEqual(rbPatchNz.manifest.operations, [
          { type: "rollback", target_patch_seq: 5, target_semver: "2.1.0" },
        ]);
        assert.equal(
          crypto.verify(
            null,
            Buffer.from(stableStringify(rbPatchNz.manifest), "utf8"),
            ed25519.publicKeyObj,
            Buffer.from(rbPatchNz.signature, "base64"),
          ),
          true,
        );

        // Even if client submits result.patch_seq = 7, server restores target_patch_seq = 5
        const prRbNz = await httpJson(`${srv7.baseUrl}/functions/v1/submit_patch_result`, {
          method: "POST",
          headers: { "x-relay-token": rbNz.token, "Content-Type": "application/json" },
          body: JSON.stringify({
            patch_id: rbPatchNz.id,
            claim_id: rbPatchNz.claim_id,
            status: "applied",
            result: { semver: "2.1.0", patch_seq: 7 },
          }),
        });
        assert.equal(prRbNz.status, 201);

        const ro7 = new Database(srv7.dbPath, { readonly: true });
        const nzState = ro7
          .prepare("SELECT relay_version, patch_seq FROM relay_muses WHERE LOWER(recipient) = ?")
          .get(rbNz.recipient) as { relay_version: string; patch_seq: number };
        ro7.close();
        assert.deepEqual(nzState, { relay_version: "2.1.0", patch_seq: 5 });
      } finally {
        await srv7.stop();
      }
    });

    await srv6.stop();

    // =========================================================================
    // 14. Submit Result Worker Metadata (X-Worker-Chat-Id & X-Runner-Id)
    // =========================================================================
    const srv8 = await startIsolatedServer({
      tmpDir,
      label: "submit-meta",
      ownerEmail,
      ownerPassword: initialPassword,
      signingSecret,
    });
    servers.push(srv8);

    await test("14a. submit_result captures X-Worker-Chat-Id & X-Runner-Id (HTTP, WS, group, null default, idempotent replay)", async () => {
      const ownerTok8 = await loginOwner(srv8.baseUrl, ownerEmail, initialPassword);
      const ownerHeaders8 = {
        Authorization: `Bearer ${ownerTok8}`,
        "Content-Type": "application/json",
      };

      const metaMuse = await seedMuseOn(srv8.baseUrl, ownerTok8, "MetaMuse");
      const metaMuseB = await seedMuseOn(srv8.baseUrl, ownerTok8, "MetaMuseB");

      // 0. CORS preflight exposes x-worker-chat-id and x-runner-id
      const optRes = await fetch(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "OPTIONS",
      });
      assert.equal(optRes.status, 204);
      const allowHeaders = (optRes.headers.get("access-control-allow-headers") ?? "").toLowerCase();
      assert.ok(allowHeaders.includes("x-worker-chat-id"), "CORS must allow x-worker-chat-id");
      assert.ok(allowHeaders.includes("x-runner-id"), "CORS must allow x-runner-id");

      // 1. Direct message with X-Worker-Chat-Id & X-Runner-Id headers + idempotent replay with different X-Runner-Id
      const sub1 = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          recipient: metaMuse.recipient,
          action: "chat",
          params: { prompt: "Direct with metadata" },
        }),
      });
      assert.equal(sub1.status, 201);
      const msg1Id = (sub1.body as { message_id: string }).message_id;

      const cl1 = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": metaMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cl1.status, 200);
      const claimed1 = (cl1.body as { message: { id: string; claim_id: string } }).message;
      assert.equal(claimed1.id, msg1Id);

      const res1Body = {
        message_id: claimed1.id,
        claim_id: claimed1.claim_id,
        status: "done",
        output: { file_paths: [], notes: null, text: "Direct reply 1" },
      };

      const sr1 = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: {
          "x-relay-token": metaMuse.token,
          "Content-Type": "application/json",
          "X-Worker-Chat-Id": "  chat-alpha-01  ",
          "X-Runner-Id": "  runner-host-a  ",
        },
        body: JSON.stringify(res1Body),
      });
      assert.equal(sr1.status, 200);

      // Idempotent replay with a different X-Runner-Id (simulating runner restart/reconnect) -> 200
      const sr1Replay = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: {
          "x-relay-token": metaMuse.token,
          "Content-Type": "application/json",
          "X-Worker-Chat-Id": "chat-alpha-02",
          "X-Runner-Id": "runner-host-b-restarted",
        },
        body: JSON.stringify(res1Body),
      });
      assert.equal(sr1Replay.status, 200);
      assert.deepEqual(sr1Replay.body, sr1.body);

      // 2. Direct message WITHOUT headers -> succeeds and yields null metadata
      const sub2 = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          recipient: metaMuse.recipient,
          action: "chat",
          params: { prompt: "Direct without metadata" },
        }),
      });
      assert.equal(sub2.status, 201);
      const msg2Id = (sub2.body as { message_id: string }).message_id;

      const cl2 = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": metaMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cl2.status, 200);
      const claimed2 = (cl2.body as { message: { id: string; claim_id: string } }).message;
      assert.equal(claimed2.id, msg2Id);

      const sr2 = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": metaMuse.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: claimed2.id,
          claim_id: claimed2.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Direct reply 2" },
        }),
      });
      assert.equal(sr2.status, 200);

      // Verify SQLite relay_results & /api/muses/:recipient/thread
      const ro8 = new Database(srv8.dbPath, { readonly: true });
      const dbRow1 = ro8
        .prepare("SELECT worker_chat_id, runner_id FROM relay_results WHERE message_id = ?")
        .get(msg1Id) as { worker_chat_id: string | null; runner_id: string | null };
      const dbRow2 = ro8
        .prepare("SELECT worker_chat_id, runner_id FROM relay_results WHERE message_id = ?")
        .get(msg2Id) as { worker_chat_id: string | null; runner_id: string | null };
      ro8.close();
      assert.deepEqual(dbRow1, { worker_chat_id: "chat-alpha-01", runner_id: "runner-host-a" });
      assert.deepEqual(dbRow2, { worker_chat_id: null, runner_id: null });

      const threadRes = await httpJson(
        `${srv8.baseUrl}/api/muses/${encodeURIComponent(metaMuse.recipient)}/thread`,
        { method: "GET", headers: ownerHeaders8 },
      );
      assert.equal(threadRes.status, 200);
      const threadItems = (threadRes.body as {
        items: Array<{
          message: { id: string };
          result: { worker_chat_id: string | null; runner_id: string | null } | null;
        }>;
      }).items;
      const item1 = threadItems.find((it) => it.message.id === msg1Id)?.result;
      const item2 = threadItems.find((it) => it.message.id === msg2Id)?.result;
      assert.ok(item1, "Expected result for msg1 in /api/muses/:recipient/thread");
      assert.equal(item1.worker_chat_id, "chat-alpha-01");
      assert.equal(item1.runner_id, "runner-host-a");
      assert.ok(item2, "Expected result for msg2 in /api/muses/:recipient/thread");
      assert.equal(item2.worker_chat_id, null);
      assert.equal(item2.runner_id, null);

      // 3. Group message -> surfaced via /api/groups/:groupId/thread (plus WS upgrade fallback & frame override)
      const grpRes = await httpJson(`${srv8.baseUrl}/api/groups`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          name: "Meta Group",
          members: [
            { muse_recipient: metaMuse.recipient, name: "MetaMuse" },
            { muse_recipient: metaMuseB.recipient, name: "MetaMuseB" },
          ],
        }),
      });
      assert.equal(grpRes.status, 201);
      const groupId = (grpRes.body as { id: string }).id;

      const grpSend = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          group_id: groupId,
          action: "chat",
          params: { prompt: "@MetaMuse @MetaMuseB report metadata" },
        }),
      });
      assert.equal(grpSend.status, 201);

      const clGrpA = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": metaMuse.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(clGrpA.status, 200);
      const msgGrpA = (clGrpA.body as { message: { id: string; claim_id: string } }).message;

      const srGrpA = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: {
          "x-relay-token": metaMuse.token,
          "Content-Type": "application/json",
          "X-Worker-Chat-Id": "grp-chat-a",
          "X-Runner-Id": "grp-runner-a",
        },
        body: JSON.stringify({
          message_id: msgGrpA.id,
          claim_id: msgGrpA.claim_id,
          status: "done",
          output: { file_paths: [], notes: null, text: "Group reply from A" },
        }),
      });
      assert.equal(srGrpA.status, 200);

      // MetaMuseB submits via WebSocket with upgrade header fallback + frame override & control-char/length normalization
      const clGrpB = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": metaMuseB.token, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(clGrpB.status, 200);
      const msgGrpB = (clGrpB.body as { message: { id: string; claim_id: string } }).message;

      const wsMetaB = await openWsClient(srv8.baseUrl, metaMuseB.token, {
        "X-Worker-Chat-Id": "ws-upgrade-chat-b",
        "X-Runner-Id": "ws-upgrade-runner-b",
      });
      await wsMetaB.nextFrame((f) => f.type === "welcome");

      const longWorkerChat = `  \u0007ws-frame-chat-\u0000${"x".repeat(300)}  `;
      wsMetaB.sendJson({
        type: "submit_result",
        id: "meta-ws-1",
        message_id: msgGrpB.id,
        claim_id: msgGrpB.claim_id,
        status: "done",
        worker_chat_id: longWorkerChat,
        // omit runner_id so WS upgrade header fallback ("ws-upgrade-runner-b") applies
        output: { file_paths: [], notes: null, text: "Group reply from B via WS" },
      });
      const ackMetaB = await wsMetaB.nextFrame(
        (f) => f.type === "submit_result_ack" && f.id === "meta-ws-1",
      );
      assert.equal(ackMetaB.status, 200);
      await wsMetaB.closeAndWait();

      const grpThreadRes = await httpJson(`${srv8.baseUrl}/api/groups/${groupId}/thread`, {
        method: "GET",
        headers: ownerHeaders8,
      });
      assert.equal(grpThreadRes.status, 200);
      const grpResults = (grpThreadRes.body as {
        results: Array<{
          message_id: string;
          worker_chat_id: string | null;
          runner_id: string | null;
        }>;
      }).results;
      const grpResA = grpResults.find((r) => r.message_id === msgGrpA.id);
      const grpResB = grpResults.find((r) => r.message_id === msgGrpB.id);
      assert.ok(grpResA, "Expected msgGrpA result in /api/groups/:groupId/thread");
      assert.equal(grpResA.worker_chat_id, "grp-chat-a");
      assert.equal(grpResA.runner_id, "grp-runner-a");
      assert.ok(grpResB, "Expected msgGrpB result in /api/groups/:groupId/thread");
      assert.equal(grpResB.runner_id, "ws-upgrade-runner-b");
      assert.equal(grpResB.worker_chat_id?.length, 256);
      assert.ok(grpResB.worker_chat_id?.startsWith("ws-frame-chat-"));
    });

    await test("14b. Gateway SHA-256 deduplication & reuse (owner, agent quote, security isolation, pre-existing row reuse)", async () => {
      const ownerTok8 = await loginOwner(srv8.baseUrl, ownerEmail, initialPassword);
      const ownerHeaders8 = {
        Authorization: `Bearer ${ownerTok8}`,
        "Content-Type": "application/json",
      };
      const meRes = await httpJson(`${srv8.baseUrl}/api/auth/me`, {
        method: "GET",
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(meRes.status, 200);
      const ownerId = (meRes.body as { user: { id: string } }).user.id;

      const quoteMuseA = await seedMuseOn(srv8.baseUrl, ownerTok8, "QuoteMuseA");
      const quoteMuseB = await seedMuseOn(srv8.baseUrl, ownerTok8, "QuoteMuseB");

      const ownerBytes = Buffer.from("sha256-dedup-owner-shared-payload-01", "utf8");
      const ownerSha256 = sha256BufHex(ownerBytes);
      const ownerFilesDir = path.join(path.dirname(srv8.dbPath), "files", ownerId);

      // 1. Owner SHA-256 reuse across /api/files/upload and /api/resources/upload (even with different filenames)
      const oUp1 = await fetch(`${srv8.baseUrl}/api/files/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerTok8}`,
          "Content-Type": "application/octet-stream",
          "x-file-name": "owner-first.txt",
        },
        body: ownerBytes,
      });
      assert.equal(oUp1.status, 201);
      const oUp1Json = (await oUp1.json()) as {
        file_id: string;
        path: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(oUp1Json.deduplicated, false);
      assert.equal(oUp1Json.sha256, ownerSha256);
      assert.equal(oUp1Json.path, `gw://${oUp1Json.file_id}/owner-first.txt`);

      const oUp2 = await fetch(`${srv8.baseUrl}/api/files/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerTok8}`,
          "Content-Type": "application/octet-stream",
          "x-file-name": "owner-renamed.txt",
        },
        body: ownerBytes,
      });
      assert.equal(oUp2.status, 200);
      const oUp2Json = (await oUp2.json()) as {
        file_id: string;
        path: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(oUp2Json.deduplicated, true);
      assert.equal(oUp2Json.file_id, oUp1Json.file_id);
      assert.equal(oUp2Json.path, oUp1Json.path);
      assert.equal(oUp2Json.sha256, ownerSha256);

      const oResUp = await fetch(`${srv8.baseUrl}/api/resources/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerTok8}`,
          "Content-Type": "application/octet-stream",
          "x-file-name": "owner-resource-alias.txt",
          "x-recipient": quoteMuseA.recipient,
        },
        body: ownerBytes,
      });
      assert.equal(oResUp.status, 200);
      const oResJson = (await oResUp.json()) as {
        file_path: string;
        path: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(oResJson.deduplicated, true);
      assert.equal(oResJson.path, oUp1Json.path);
      assert.equal(oResJson.file_path, oUp1Json.path);
      assert.equal(oResJson.sha256, ownerSha256);

      const roCheck1 = new Database(srv8.dbPath, { readonly: true });
      const ownerRowCount = (
        roCheck1
          .prepare("SELECT COUNT(*) AS c FROM relay_files WHERE owner_id = ? AND sha256 = ?")
          .get(ownerId, ownerSha256) as { c: number }
      ).c;
      roCheck1.close();
      assert.equal(ownerRowCount, 1, "Expected strictly 1 relay_files row after owner SHA-256 reuse");
      assert.equal(
        fs.readdirSync(ownerFilesDir).length,
        1,
        "Expected strictly 1 file on disk after owner SHA-256 reuse",
      );

      // 2. Agent ("quote lại") SHA-256 reuse + security isolation
      const subQ1 = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          recipient: quoteMuseA.recipient,
          action: "chat",
          params: { prompt: "Quote owner file test", reference_file_paths: [oUp1Json.path] },
        }),
      });
      assert.equal(subQ1.status, 201);
      const clQ1 = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msgQ1 = (clQ1.body as { message: { id: string; claim_id: string } }).message;
      assert.ok(msgQ1);

      // Direct attach without uploading/quoting for active claim MUST fail with 403 file_binding_mismatch
      const unquotedSubmit = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgQ1.id,
          claim_id: msgQ1.claim_id,
          status: "done",
          output: { file_paths: [oUp1Json.path], notes: null, text: "Unquoted owner file" },
        }),
      });
      assert.equal(unquotedSubmit.status, 403);
      assert.equal(
        (unquotedSubmit.body as { error?: string }).error,
        "file_binding_mismatch",
      );

      // Agent re-uploads ("quote lại") identical bytes for active (message_id, claim_id) -> 200 deduplicated + reuses gw://
      const agentQuoteUp = await fetch(`${srv8.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": quoteMuseA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "muse-quoted-copy.txt",
          "x-message-id": msgQ1.id,
          "x-claim-id": msgQ1.claim_id,
          "x-content-sha256": ownerSha256,
        },
        body: ownerBytes,
      });
      assert.equal(agentQuoteUp.status, 200);
      const agentQuoteJson = (await agentQuoteUp.json()) as {
        id: string;
        gw_path: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(agentQuoteJson.deduplicated, true);
      assert.equal(agentQuoteJson.id, oUp1Json.file_id);
      assert.equal(agentQuoteJson.gw_path, oUp1Json.path);
      assert.equal(agentQuoteJson.sha256, ownerSha256);
      assert.equal(fs.readdirSync(ownerFilesDir).length, 1, "Agent quote must not write duplicate file to disk");

      const quotedSubmit = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgQ1.id,
          claim_id: msgQ1.claim_id,
          status: "done",
          output: { file_paths: [agentQuoteJson.gw_path], notes: null, text: "Quoted owner file OK" },
        }),
      });
      assert.equal(quotedSubmit.status, 200);

      // Another agent (QuoteMuseB) cannot attach that gw:// without uploading/quoting it for its own claim
      const subQ2 = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          recipient: quoteMuseB.recipient,
          action: "chat",
          params: { prompt: "Cross-agent isolation and quote test" },
        }),
      });
      assert.equal(subQ2.status, 201);
      const clQ2 = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseB.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msgQ2 = (clQ2.body as { message: { id: string; claim_id: string } }).message;
      assert.ok(msgQ2);

      const unquotedB = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseB.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgQ2.id,
          claim_id: msgQ2.claim_id,
          status: "done",
          output: { file_paths: [oUp1Json.path], notes: null, text: "Should fail without quote" },
        }),
      });
      assert.equal(unquotedB.status, 403);
      assert.equal((unquotedB.body as { error?: string }).error, "file_binding_mismatch");

      const agentBQuote = await fetch(`${srv8.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": quoteMuseB.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "b-quote.txt",
          "x-message-id": msgQ2.id,
          "x-claim-id": msgQ2.claim_id,
        },
        body: ownerBytes,
      });
      assert.equal(agentBQuote.status, 200);
      const agentBQuoteJson = (await agentBQuote.json()) as { gw_path: string; deduplicated: boolean };
      assert.equal(agentBQuoteJson.deduplicated, true);
      assert.equal(agentBQuoteJson.gw_path, oUp1Json.path);

      const okBSubmit = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseB.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgQ2.id,
          claim_id: msgQ2.claim_id,
          status: "done",
          output: { file_paths: [agentBQuoteJson.gw_path], notes: null, text: "QuoteMuseB quoted OK" },
        }),
      });
      assert.equal(okBSubmit.status, 200);

      // Agent previous-job file reuse + fresh job isolation
      const agentBytes = Buffer.from("sha256-dedup-agent-previous-job-bytes", "utf8");
      const subQ3 = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          recipient: quoteMuseA.recipient,
          action: "chat",
          params: { prompt: "Job 3 fresh upload" },
        }),
      });
      assert.equal(subQ3.status, 201);
      const clQ3 = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msgQ3 = (clQ3.body as { message: { id: string; claim_id: string } }).message;

      const upQ3 = await fetch(`${srv8.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": quoteMuseA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "job3.txt",
          "x-message-id": msgQ3.id,
          "x-claim-id": msgQ3.claim_id,
        },
        body: agentBytes,
      });
      assert.equal(upQ3.status, 201);
      const upQ3Json = (await upQ3.json()) as { id: string; gw_path: string; deduplicated: boolean };
      assert.equal(upQ3Json.deduplicated, false);

      const okQ3 = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgQ3.id,
          claim_id: msgQ3.claim_id,
          status: "done",
          output: { file_paths: [upQ3Json.gw_path], notes: null, text: "Job 3 done" },
        }),
      });
      assert.equal(okQ3.status, 200);

      const subQ4 = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          recipient: quoteMuseA.recipient,
          action: "chat",
          params: { prompt: "Job 4 reuse job 3 bytes" },
        }),
      });
      assert.equal(subQ4.status, 201);
      const clQ4 = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: "{}",
      });
      const msgQ4 = (clQ4.body as { message: { id: string; claim_id: string } }).message;

      // Without uploading in job 4, attaching job 3 file MUST fail 403
      const failQ4 = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgQ4.id,
          claim_id: msgQ4.claim_id,
          status: "done",
          output: { file_paths: [upQ3Json.gw_path], notes: null, text: "Should fail" },
        }),
      });
      assert.equal(failQ4.status, 403);
      assert.equal((failQ4.body as { error?: string }).error, "file_binding_mismatch");

      const upQ4 = await fetch(`${srv8.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": quoteMuseA.token,
          "Content-Type": "application/octet-stream",
          "x-file-name": "job4-reupload.txt",
          "x-message-id": msgQ4.id,
          "x-claim-id": msgQ4.claim_id,
        },
        body: agentBytes,
      });
      assert.equal(upQ4.status, 200);
      const upQ4Json = (await upQ4.json()) as { id: string; gw_path: string; deduplicated: boolean };
      assert.equal(upQ4Json.deduplicated, true);
      assert.equal(upQ4Json.id, upQ3Json.id);
      assert.equal(upQ4Json.gw_path, upQ3Json.gw_path);

      const okQ4 = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "x-relay-token": quoteMuseA.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: msgQ4.id,
          claim_id: msgQ4.claim_id,
          status: "done",
          output: { file_paths: [upQ4Json.gw_path], notes: null, text: "Job 4 reused OK" },
        }),
      });
      assert.equal(okQ4.status, 200);

      // 3. Pre-existing relay_files row reuse by sha256 (plus stale missing-disk row pruning)
      const legacyBytes = Buffer.from("preexisting-sha256-file-payload", "utf8");
      const legacySha256 = sha256BufHex(legacyBytes);
      const legacyId = crypto.randomUUID();
      const staleLegacyId = crypto.randomUUID();
      const legacyRelPath = path.join(ownerId, `${legacyId}_preexisting-old.txt`);
      const legacyAbsPath = path.join(path.dirname(srv8.dbPath), "files", legacyRelPath);
      fs.mkdirSync(path.dirname(legacyAbsPath), { recursive: true });
      fs.writeFileSync(legacyAbsPath, legacyBytes);

      const rwLegacyDb = new Database(srv8.dbPath);
      rwLegacyDb
        .prepare(
          `INSERT INTO relay_files
             (id, owner_id, uploader_kind, recipient, thread_id, message_id, claim_id, filename, mime_type, size_bytes, sha256, disk_path, created_at)
           VALUES (?, ?, 'owner', NULL, NULL, NULL, NULL, 'preexisting-old.txt', 'text/plain; charset=utf-8', ?, ?, ?, '2026-01-02T00:00:00.000Z')`,
        )
        .run(legacyId, ownerId, legacyBytes.length, legacySha256, legacyRelPath);
      rwLegacyDb
        .prepare(
          `INSERT INTO relay_files
             (id, owner_id, uploader_kind, recipient, thread_id, message_id, claim_id, filename, mime_type, size_bytes, sha256, disk_path, created_at)
           VALUES (?, ?, 'owner', NULL, NULL, NULL, NULL, 'stale-missing.txt', 'text/plain; charset=utf-8', ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
        )
        .run(staleLegacyId, ownerId, legacyBytes.length, legacySha256, path.join(ownerId, `${staleLegacyId}_stale.txt`));
      rwLegacyDb.close();

      const diskCountBeforeReuse = fs.readdirSync(ownerFilesDir).length;
      const legacyReupload = await fetch(`${srv8.baseUrl}/api/files/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerTok8}`,
          "Content-Type": "application/octet-stream",
          "x-file-name": "preexisting-reupload.txt",
        },
        body: legacyBytes,
      });
      assert.equal(legacyReupload.status, 200);
      const legacyJson = (await legacyReupload.json()) as {
        file_id: string;
        path: string;
        sha256: string;
        deduplicated: boolean;
      };
      assert.equal(legacyJson.deduplicated, true);
      assert.equal(legacyJson.file_id, legacyId);
      assert.equal(legacyJson.path, `gw://${legacyId}/preexisting-old.txt`);
      assert.equal(legacyJson.sha256, legacySha256);
      assert.equal(
        fs.readdirSync(ownerFilesDir).length,
        diskCountBeforeReuse,
        "Pre-existing sha256 row reuse must not write duplicate file to disk",
      );

      const roLegacyDb = new Database(srv8.dbPath, { readonly: true });
      const staleRow = roLegacyDb
        .prepare("SELECT id FROM relay_files WHERE id = ?")
        .get(staleLegacyId) as { id: string } | undefined;
      roLegacyDb.close();
      assert.equal(staleRow, undefined, "Stale missing-disk row matching sha256 must be pruned");
    });

    await test("14c. Reverse paged infinite scroll (/thread, /groups/:id/thread batch boundary, /openai-messages >300 rows)", async () => {
      const ownerTok8 = await loginOwner(srv8.baseUrl, ownerEmail, initialPassword);
      const ownerHeaders8 = {
        Authorization: `Bearer ${ownerTok8}`,
        "Content-Type": "application/json",
      };
      const meRes = await httpJson(`${srv8.baseUrl}/api/auth/me`, {
        method: "GET",
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(meRes.status, 200);
      const ownerId = (meRes.body as { user: { id: string } }).user.id;

      // 1. Private thread /api/muses/:recipient/thread reverse keyset pagination
      const pageMuse = await seedMuseOn(srv8.baseUrl, ownerTok8, "PageMuse");
      const museMsgIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        const sub = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
          method: "POST",
          headers: ownerHeaders8,
          body: JSON.stringify({
            recipient: pageMuse.recipient,
            action: "chat",
            params: { prompt: `dm-page-${i}` },
          }),
        });
        assert.equal(sub.status, 201);
        museMsgIds.push((sub.body as { id: string }).id);
      }

      const rwDb1 = new Database(srv8.dbPath);
      rwDb1.transaction(() => {
        for (let i = 0; i < museMsgIds.length; i++) {
          const ts = new Date(Date.UTC(2026, 1, 1, 0, 0, i)).toISOString();
          rwDb1
            .prepare("UPDATE relay_messages SET created_at = ? WHERE id = ?")
            .run(ts, museMsgIds[i]);
        }
      })();
      rwDb1.close();

      type MusePageBody = {
        items: Array<{ message: { id: string; params: { prompt?: string } } }>;
        has_more: boolean;
        next_cursor: { before: string; before_id: string } | null;
      };
      const dmP1 = await httpJson(
        `${srv8.baseUrl}/api/muses/${encodeURIComponent(pageMuse.recipient)}/thread?limit=2`,
        { method: "GET", headers: ownerHeaders8 },
      );
      assert.equal(dmP1.status, 200);
      const dmB1 = dmP1.body as MusePageBody;
      assert.deepEqual(
        dmB1.items.map((it) => it.message.params.prompt),
        ["dm-page-3", "dm-page-4"],
      );
      assert.equal(dmB1.has_more, true);
      assert.ok(dmB1.next_cursor);

      const dmP2 = await httpJson(
        `${srv8.baseUrl}/api/muses/${encodeURIComponent(pageMuse.recipient)}/thread?limit=2&before=${encodeURIComponent(dmB1.next_cursor.before)}&before_id=${encodeURIComponent(dmB1.next_cursor.before_id)}`,
        { method: "GET", headers: ownerHeaders8 },
      );
      assert.equal(dmP2.status, 200);
      const dmB2 = dmP2.body as MusePageBody;
      assert.deepEqual(
        dmB2.items.map((it) => it.message.params.prompt),
        ["dm-page-1", "dm-page-2"],
      );
      assert.equal(dmB2.has_more, true);
      assert.ok(dmB2.next_cursor);

      const dmP3 = await httpJson(
        `${srv8.baseUrl}/api/muses/${encodeURIComponent(pageMuse.recipient)}/thread?limit=2&before=${encodeURIComponent(dmB2.next_cursor.before)}&before_id=${encodeURIComponent(dmB2.next_cursor.before_id)}`,
        { method: "GET", headers: ownerHeaders8 },
      );
      assert.equal(dmP3.status, 200);
      const dmB3 = dmP3.body as MusePageBody;
      assert.deepEqual(
        dmB3.items.map((it) => it.message.params.prompt),
        ["dm-page-0"],
      );
      assert.equal(dmB3.has_more, false);
      assert.equal(dmB3.next_cursor, null);

      // 2. Group thread /api/groups/:id/thread preserves fan-out batch_id across boundary
      const grpA = await seedMuseOn(srv8.baseUrl, ownerTok8, "PageGrpA");
      const grpB = await seedMuseOn(srv8.baseUrl, ownerTok8, "PageGrpB");
      const grpCreate = await httpJson(`${srv8.baseUrl}/api/groups`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          name: "Paging Fanout Group",
          members: [
            { muse_recipient: grpA.recipient, name: grpA.name },
            { muse_recipient: grpB.recipient, name: grpB.name },
          ],
        }),
      });
      assert.equal(grpCreate.status, 201);
      const grpId = (grpCreate.body as { id: string }).id;

      const firstMsgIds: string[] = [];
      for (let b = 0; b < 3; b++) {
        const sub = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
          method: "POST",
          headers: ownerHeaders8,
          body: JSON.stringify({
            group_id: grpId,
            action: "chat",
            params: { prompt: `@${grpA.name} @${grpB.name} batch-${b}` },
          }),
        });
        assert.equal(sub.status, 201);
        const msgIds = (sub.body as { message_ids: string[] }).message_ids;
        assert.equal(msgIds.length, 2);
        firstMsgIds.push(msgIds[0]);
      }

      const batchIds: string[] = [];
      const rwDb2 = new Database(srv8.dbPath);
      rwDb2.transaction(() => {
        for (let b = 0; b < firstMsgIds.length; b++) {
          const row = rwDb2
            .prepare("SELECT batch_id FROM relay_group_posts WHERE message_id = ? LIMIT 1")
            .get(firstMsgIds[b]) as { batch_id: string };
          assert.ok(row?.batch_id);
          batchIds.push(row.batch_id);
          const ts = new Date(Date.UTC(2026, 1, 1, 1, 0, b)).toISOString();
          rwDb2
            .prepare("UPDATE relay_group_posts SET created_at = ? WHERE group_id = ? AND batch_id = ?")
            .run(ts, grpId, row.batch_id);
          rwDb2
            .prepare(
              "UPDATE relay_messages SET created_at = ? WHERE id IN (SELECT message_id FROM relay_group_posts WHERE group_id = ? AND batch_id = ?)",
            )
            .run(ts, grpId, row.batch_id);
        }
      })();
      rwDb2.close();

      type GroupPageBody = {
        posts: Array<{ message_id: string; batch_id: string }>;
        messages: Array<{ id: string; recipient: string }>;
        has_more: boolean;
        next_cursor: { before: string; before_id: string } | null;
      };
      // 3 batches * 2 fan-out rows = 6 rows. limit=3 cuts mid-batch-1 unless expanded to complete batch!
      const gp1 = await httpJson(`${srv8.baseUrl}/api/groups/${grpId}/thread?limit=3`, {
        method: "GET",
        headers: ownerHeaders8,
      });
      assert.equal(gp1.status, 200);
      const gb1 = gp1.body as GroupPageBody;
      assert.equal(
        gb1.posts.length,
        4,
        "Group fan-out batch_id must not split across page boundary",
      );
      assert.equal(gb1.messages.length, 4);
      assert.equal(gb1.has_more, true);
      assert.ok(gb1.next_cursor);
      const p1Batches = new Set(gb1.posts.map((p) => p.batch_id));
      assert.equal(p1Batches.size, 2);
      assert.ok(p1Batches.has(batchIds[1]) && p1Batches.has(batchIds[2]));

      const gp2 = await httpJson(
        `${srv8.baseUrl}/api/groups/${grpId}/thread?limit=3&before=${encodeURIComponent(gb1.next_cursor.before)}&before_id=${encodeURIComponent(gb1.next_cursor.before_id)}`,
        { method: "GET", headers: ownerHeaders8 },
      );
      assert.equal(gp2.status, 200);
      const gb2 = gp2.body as GroupPageBody;
      assert.equal(gb2.posts.length, 2);
      assert.equal(gb2.messages.length, 2);
      assert.equal(gb2.has_more, false);
      assert.equal(gb2.next_cursor, null);
      assert.ok(gb2.posts.every((p) => p.batch_id === batchIds[0]));

      // 3. OpenAI messages >300 rows returns newest first and pages cleanly to the oldest
      const projCreate = await httpJson(`${srv8.baseUrl}/api/projects`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({ name: "Paging OpenAI Project" }),
      });
      assert.equal(projCreate.status, 201);
      const projId = (projCreate.body as { data: { id: string } }).data.id;

      const oaCreate = await httpJson(`${srv8.baseUrl}/api/openai-agents`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          name: "PagingGPT",
          base_url: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          api_key: "sk-test-paging",
          system_prompt: "Paging test",
        }),
      });
      assert.equal(oaCreate.status, 201);
      const oaId = (oaCreate.body as { data: { id: string } }).data.id;

      await httpJson(`${srv8.baseUrl}/api/projects/${projId}/agents`, {
        method: "PUT",
        headers: ownerHeaders8,
        body: JSON.stringify({
          desired: [{ agent_kind: "openai", agent_ref: oaId, agent_name: "PagingGPT" }],
        }),
      });

      const convCreate = await httpJson(`${srv8.baseUrl}/api/conversations`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          project_id: projId,
          title: "Long OpenAI Paging Conv",
          mode: "openai",
          participants: [{ kind: "openai", ref: oaId, name: "PagingGPT" }],
        }),
      });
      assert.equal(convCreate.status, 201);
      const convId = (convCreate.body as { data: { id: string } }).data.id;

      const totalOai = 310;
      const rwDb3 = new Database(srv8.dbPath);
      const insOai = rwDb3.prepare(
        `INSERT INTO relay_openai_messages
           (id, conversation_id, owner_id, role, agent_ref, agent_name, content, status, file_paths, created_at)
         VALUES (?, ?, ?, 'agent', ?, 'PagingGPT', ?, 'done', '[]', ?)`,
      );
      rwDb3.transaction(() => {
        for (let i = 0; i < totalOai; i++) {
          const ts = new Date(Date.UTC(2026, 1, 2, 0, 0, i)).toISOString();
          insOai.run(
            `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
            convId,
            ownerId,
            oaId,
            `oai-msg-${String(i).padStart(3, "0")}`,
            ts,
          );
        }
      })();
      rwDb3.close();

      type OaiPageBody = {
        data: Array<{ id: string; content: string }>;
        has_more: boolean;
        next_cursor: { before: string; before_id: string } | null;
      };
      const oaiLatest = await httpJson(
        `${srv8.baseUrl}/api/conversations/${convId}/openai-messages`,
        { method: "GET", headers: ownerHeaders8 },
      );
      assert.equal(oaiLatest.status, 200);
      const oaiLatestBody = oaiLatest.body as OaiPageBody;
      assert.equal(oaiLatestBody.data.length, 40);
      assert.equal(oaiLatestBody.data[0].content, "oai-msg-270");
      assert.equal(
        oaiLatestBody.data[39].content,
        "oai-msg-309",
        "Must return newest messages above old 300-row cap",
      );
      assert.equal(oaiLatestBody.has_more, true);

      // Walk backwards across full 310-row history in chunks of 100
      const collected: string[] = [];
      let cursor: { before: string; before_id: string } | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const qs = cursor
          ? `limit=100&before=${encodeURIComponent(cursor.before)}&before_id=${encodeURIComponent(cursor.before_id)}`
          : "limit=100";
        const pg = await httpJson(
          `${srv8.baseUrl}/api/conversations/${convId}/openai-messages?${qs}`,
          { method: "GET", headers: ownerHeaders8 },
        );
        assert.equal(pg.status, 200);
        const body = pg.body as OaiPageBody;
        // Prepend older slice
        collected.unshift(...body.data.map((r) => r.content));
        if (!body.has_more) {
          assert.equal(body.next_cursor, null);
          break;
        }
        assert.ok(body.next_cursor);
        cursor = body.next_cursor;
      }
      assert.equal(collected.length, totalOai);
      assert.equal(collected[0], "oai-msg-000");
      assert.equal(collected[totalOai - 1], "oai-msg-309");
    });

    await test("14d. relay_conversation_files M2M tracking, backfill, shared SHA-256 GC, clearMuseThread & agent deletion", async () => {
      const ownerTok8 = await loginOwner(srv8.baseUrl, ownerEmail, initialPassword);
      const ownerHeaders8 = {
        Authorization: `Bearer ${ownerTok8}`,
        "Content-Type": "application/json",
      };
      const meRes = await httpJson(`${srv8.baseUrl}/api/auth/me`, {
        method: "GET",
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(meRes.status, 200);
      const ownerId = (meRes.body as { user: { id: string } }).user.id;

      const museGc = await seedMuseOn(srv8.baseUrl, ownerTok8, "GcMuse");
      const oaCreate = await httpJson(`${srv8.baseUrl}/api/openai-agents`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          name: "GcGPT",
          base_url: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          api_key: "sk-test-gc",
          system_prompt: "GC test",
        }),
      });
      assert.equal(oaCreate.status, 201);
      const oaId = (oaCreate.body as { data: { id: string } }).data.id;

      const projRes = await httpJson(`${srv8.baseUrl}/api/projects`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({ name: "GC Test Project" }),
      });
      assert.equal(projRes.status, 201);
      const projId = (projRes.body as { data: { id: string } }).data.id;

      await httpJson(`${srv8.baseUrl}/api/projects/${projId}/agents`, {
        method: "PUT",
        headers: ownerHeaders8,
        body: JSON.stringify({
          desired: [
            { agent_kind: "openai", agent_ref: oaId, agent_name: "GcGPT" },
            { agent_kind: "muse", agent_ref: museGc.recipient, agent_name: museGc.name },
          ],
        }),
      });

      const grpRes = await httpJson(`${srv8.baseUrl}/api/groups`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          name: "GC Group B",
          members: [{ muse_recipient: museGc.recipient, name: museGc.name }],
        }),
      });
      assert.equal(grpRes.status, 201);
      const grpId = (grpRes.body as { id: string }).id;

      const convARes = await httpJson(`${srv8.baseUrl}/api/conversations`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          project_id: projId,
          title: "GC Conv A",
          mode: "openai",
          participants: [{ kind: "openai", ref: oaId, name: "GcGPT" }],
        }),
      });
      assert.equal(convARes.status, 201);
      const convA = (convARes.body as { data: { id: string } }).data.id;

      const convBRes = await httpJson(`${srv8.baseUrl}/api/conversations`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          project_id: projId,
          title: "GC Conv B",
          mode: "mixed",
          group_id: grpId,
          participants: [
            { kind: "openai", ref: oaId, name: "GcGPT" },
            { kind: "muse", ref: museGc.recipient, name: museGc.name },
          ],
        }),
      });
      assert.equal(convBRes.status, 201);
      const convB = (convBRes.body as { data: { id: string } }).data.id;

      const uploadFile = async (
        name: string,
        bytes: Buffer,
        opts?: { threadId?: string; recipient?: string; viaResources?: boolean },
      ) => {
        const url = opts?.viaResources
          ? `${srv8.baseUrl}/api/resources/upload`
          : `${srv8.baseUrl}/api/files/upload`;
        const headers: Record<string, string> = {
          Authorization: `Bearer ${ownerTok8}`,
          "Content-Type": "application/octet-stream",
          "x-file-name": encodeURIComponent(name),
          "x-mime-type": "text/plain",
        };
        if (opts?.viaResources) {
          headers["x-recipient"] = opts.recipient ?? "owner";
        }
        if (opts?.threadId) headers["x-thread-id"] = opts.threadId;
        const r = await fetch(url, { method: "POST", headers, body: new Uint8Array(bytes) });
        assert.ok(r.status === 200 || r.status === 201, `upload ${name} failed: ${r.status}`);
        const j = (await r.json()) as { file_id?: string; path: string; deduplicated?: boolean };
        const idMatch = /^gw:\/\/([0-9a-f-]+)\//i.exec(j.path);
        return { id: j.file_id ?? idMatch![1]!.toLowerCase(), gwPath: j.path, deduplicated: Boolean(j.deduplicated) };
      };

      const fileA = await uploadFile("exclusive-a.txt", Buffer.from("exclusive-a-content-" + crypto.randomUUID()), {
        threadId: convA,
      });
      const fileB = await uploadFile("exclusive-b.txt", Buffer.from("exclusive-b-content-" + crypto.randomUUID()), {
        threadId: convB,
        viaResources: true,
      });
      const sharedBytes = Buffer.from("shared-sha256-content-" + crypto.randomUUID());
      const shared1 = await uploadFile("shared.txt", sharedBytes, { threadId: convA });
      const shared2 = await uploadFile("shared-again.txt", sharedBytes, { threadId: convB, viaResources: true });
      assert.equal(shared2.deduplicated, true);
      assert.equal(shared2.id, shared1.id, "Shared SHA-256 must reuse same file_id");

      // Also record OpenAI messages in convA referencing fileA & shared1
      const oaiMsgRes = await httpJson(`${srv8.baseUrl}/api/conversations/${convA}/openai-messages`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          role: "owner",
          agent_name: "Owner",
          content: `Check ${shared1.gwPath}`,
          file_paths: [fileA.gwPath],
        }),
      });
      assert.equal(oaiMsgRes.status, 201);

      // Send group message in convB and have Muse upload output WITHOUT x-thread-id (tests message_id thread lookup fallback!)
      const grpSub = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          group_id: grpId,
          action: "chat",
          params: { prompt: `@${museGc.name} inspect`, reference_file_paths: [shared1.gwPath] },
        }),
      });
      assert.equal(grpSub.status, 201);
      const claimRes = await httpJson(`${srv8.baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-relay-token": museGc.token },
        body: JSON.stringify({}),
      });
      assert.equal(claimRes.status, 200);
      const claimedMsg = (claimRes.body as { message: { id: string; claim_id: string } }).message;
      assert.ok(claimedMsg);

      const museBytes = Buffer.from("muse-output-content-" + crypto.randomUUID());
      const museUpRes = await fetch(`${srv8.baseUrl}/functions/v1/upload`, {
        method: "POST",
        headers: {
          "x-relay-token": museGc.token,
          "x-message-id": claimedMsg.id,
          "x-claim-id": claimedMsg.claim_id,
          "x-file-name": "muse-out.txt",
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(museBytes),
      });
      assert.equal(museUpRes.status, 201);
      const museUpBody = (await museUpRes.json()) as { id: string; path: string };

      const subRes = await httpJson(`${srv8.baseUrl}/functions/v1/submit_result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-relay-token": museGc.token },
        body: JSON.stringify({
          message_id: claimedMsg.id,
          claim_id: claimedMsg.claim_id,
          status: "done",
          output: { text: "Done", file_paths: [museUpBody.path] },
        }),
      });
      assert.equal(subRes.status, 200);

      // Also upload a file shared between convB and a direct Muse thread
      const sharedDirectBytes = Buffer.from("shared-direct-content-" + crypto.randomUUID());
      const sharedDirect = await uploadFile("shared-direct.txt", sharedDirectBytes, { threadId: convB });
      const directOnly = await uploadFile("direct-only.txt", Buffer.from("direct-only-" + crypto.randomUUID()), {
        recipient: museGc.recipient,
        viaResources: true,
      });
      await httpJson(`${srv8.baseUrl}/api/conversations/${convB}/openai-messages`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          role: "owner",
          agent_name: "Owner",
          content: "Shared with direct",
          file_paths: [sharedDirect.gwPath],
        }),
      });
      const dmSub = await httpJson(`${srv8.baseUrl}/api/messages/submit`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          recipient: museGc.recipient,
          action: "chat",
          params: { prompt: "Direct thread", reference_file_paths: [sharedDirect.gwPath, directOnly.gwPath] },
        }),
      });
      assert.equal(dmSub.status, 201);

      // Verify M2M links in relay_conversation_files
      const checkM2m = (dbConn: InstanceType<typeof Database>) => {
        const linksA = (
          dbConn
            .prepare("SELECT file_id FROM relay_conversation_files WHERE conversation_id = ?")
            .all(convA) as Array<{ file_id: string }>
        ).map((r) => r.file_id);
        assert.ok(linksA.includes(fileA.id), "convA linked to fileA");
        assert.ok(linksA.includes(shared1.id), "convA linked to shared1");

        const linksB = (
          dbConn
            .prepare("SELECT file_id FROM relay_conversation_files WHERE conversation_id = ?")
            .all(convB) as Array<{ file_id: string }>
        ).map((r) => r.file_id);
        assert.ok(linksB.includes(fileB.id), "convB linked to fileB");
        assert.ok(linksB.includes(shared1.id), "convB linked to shared1");
        assert.ok(linksB.includes(museUpBody.id), "convB linked to muse output without x-thread-id");
        assert.ok(linksB.includes(sharedDirect.id), "convB linked to sharedDirect");
      };

      const rwGcDb = new Database(srv8.dbPath);
      checkM2m(rwGcDb);

      // Test backfillConversationFiles idempotency & resilience to malformed JSON
      const badMsgId = crypto.randomUUID();
      rwGcDb.exec("PRAGMA user_version = 0");
      rwGcDb.prepare("DELETE FROM relay_conversation_files").run();
      rwGcDb
        .prepare(
          `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature)
           VALUES (?, ?, ?, 'chat', '{malformed json', 'done', ?, '2099-01-01T00:00:00Z', 4070908800, 'sig')`,
        )
        .run(badMsgId, ownerId, museGc.recipient, crypto.randomUUID());
      backfillConversationFiles(rwGcDb as unknown as Parameters<typeof backfillConversationFiles>[0]);
      checkM2m(rwGcDb);
      rwGcDb.prepare("DELETE FROM relay_messages WHERE id = ?").run(badMsgId);
      const filesRoot = path.join(path.dirname(srv8.dbPath), "files");
      const getDiskPath = (fid: string) => {
        const row = rwGcDb
          .prepare("SELECT disk_path FROM relay_files WHERE id = ?")
          .get(fid) as { disk_path: string } | undefined;
        return row ? path.join(filesRoot, row.disk_path) : null;
      };
      const fileADisk = getDiskPath(fileA.id)!;
      const fileBDisk = getDiskPath(fileB.id)!;
      const sharedDisk = getDiskPath(shared1.id)!;
      const museOutDisk = getDiskPath(museUpBody.id)!;
      const sharedDirectDisk = getDiskPath(sharedDirect.id)!;
      const directOnlyDisk = getDiskPath(directOnly.id)!;
      assert.ok(fs.existsSync(fileADisk) && fs.existsSync(sharedDisk));
      rwGcDb.close();

      // 1) Delete convA -> fileA must be removed from DB & disk, shared1 MUST survive!
      const delA = await httpJson(`${srv8.baseUrl}/api/conversations/${convA}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(delA.status, 200);
      assert.equal(fs.existsSync(fileADisk), false, "fileA must be deleted from disk");
      assert.equal(fs.existsSync(sharedDisk), true, "shared1 must stay on disk while convB references it");
      const getSharedAfterA = await fetch(`${srv8.baseUrl}/api/files/${shared1.id}`, {
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(getSharedAfterA.status, 200);
      const getFileAAfterA = await fetch(`${srv8.baseUrl}/api/files/${fileA.id}`, {
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(getFileAAfterA.status, 404);

      // 2) Delete convB -> fileB, shared1, museOut must be deleted; sharedDirect MUST survive because direct Muse thread still uses it!
      const delB = await httpJson(`${srv8.baseUrl}/api/conversations/${convB}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(delB.status, 200);
      assert.equal(fs.existsSync(fileBDisk), false, "fileB must be deleted from disk");
      assert.equal(fs.existsSync(sharedDisk), false, "shared1 must be deleted once last referencing conversation is gone");
      assert.equal(fs.existsSync(museOutDisk), false, "museOut must be deleted from disk");
      assert.equal(fs.existsSync(sharedDirectDisk), true, "sharedDirect must survive due to direct Muse thread");

      // 3) Upload an unattached recent owner draft, then clear direct Muse thread:
      //    sharedDirect & directOnly must be GC'd, while recent unattached draft survives!
      const recentDraft = await uploadFile("recent-draft.txt", Buffer.from("recent-draft-" + crypto.randomUUID()), {
        recipient: museGc.recipient,
        viaResources: true,
      });
      const roDraftDb = new Database(srv8.dbPath, { readonly: true });
      const draftRow = roDraftDb
        .prepare("SELECT disk_path FROM relay_files WHERE id = ?")
        .get(recentDraft.id) as { disk_path: string };
      roDraftDb.close();
      const draftDisk = path.join(filesRoot, draftRow.disk_path);

      const clearDm = await httpJson(
        `${srv8.baseUrl}/api/muses/${encodeURIComponent(museGc.recipient)}/thread`,
        { method: "DELETE", headers: { Authorization: `Bearer ${ownerTok8}` } },
      );
      assert.equal(clearDm.status, 200);
      assert.equal(fs.existsSync(sharedDirectDisk), false, "sharedDirect must be GC'd after clearMuseThread");
      assert.equal(fs.existsSync(directOnlyDisk), false, "directOnly must be GC'd after clearMuseThread");
      assert.equal(fs.existsSync(draftDisk), true, "recent unattached owner draft must survive clearMuseThread");

      // 4) Agent deletion GC: create convC with OpenAI agent + Muse, upload exclusive fileC, delete OpenAI agent -> convC deleted + fileC GC'd
      const convCRes = await httpJson(`${srv8.baseUrl}/api/conversations`, {
        method: "POST",
        headers: ownerHeaders8,
        body: JSON.stringify({
          project_id: projId,
          title: "GC Conv C",
          mode: "openai",
          participants: [{ kind: "openai", ref: oaId, name: "GcGPT" }],
        }),
      });
      assert.equal(convCRes.status, 201);
      const convC = (convCRes.body as { data: { id: string } }).data.id;
      const fileC = await uploadFile("exclusive-c.txt", Buffer.from("exclusive-c-" + crypto.randomUUID()), {
        threadId: convC,
      });
      const roDbC = new Database(srv8.dbPath, { readonly: true });
      const fileCRow = roDbC
        .prepare("SELECT disk_path FROM relay_files WHERE id = ?")
        .get(fileC.id) as { disk_path: string };
      roDbC.close();
      const fileCDisk = path.join(filesRoot, fileCRow.disk_path);
      assert.equal(fs.existsSync(fileCDisk), true);

      const delOa = await httpJson(`${srv8.baseUrl}/api/agents/openai/${oaId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerTok8}` },
      });
      assert.equal(delOa.status, 200);
      assert.equal(fs.existsSync(fileCDisk), false, "deleting last OpenAI agent in convC must delete convC and GC fileC");
    });

    await srv8.stop();
  } finally {
    for (const srv of servers) {
      try {
        await srv.stop();
      } catch {
        // best-effort cleanup
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const passed = outcomes.filter((o) => o.passed).length;
  const failed = outcomes.filter((o) => !o.passed).length;
  console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${outcomes.length})`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error("Fatal test runner error:", err);
  process.exit(1);
});
