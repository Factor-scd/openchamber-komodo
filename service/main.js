// extensions/komodo/service/main.ts
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { promises as fs3 } from "node:fs";

// extensions/komodo/lib/config.ts
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

class ConfigError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}
var configPath = () => {
  const override = process.env.OPENCHAMBER_KOMODO_CONFIG?.trim();
  if (override)
    return override;
  return path.join(os.homedir(), ".config", "openchamber-komodo", "config.json");
};
var isNonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
var validateConfig = (value) => {
  if (typeof value !== "object" || value === null) {
    throw new ConfigError("config-invalid", "config must be a JSON object");
  }
  const { baseUrl, apiKey, apiSecret } = value;
  if (!isNonEmptyString(baseUrl)) {
    throw new ConfigError("config-invalid", "baseUrl must be a non-empty string");
  }
  const url = baseUrl.trim();
  if (url.endsWith("/")) {
    throw new ConfigError("config-invalid", "baseUrl must not end with a trailing slash");
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError("config-invalid", `baseUrl is not a valid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("config-invalid", `baseUrl must use http or https, got ${parsed.protocol}`);
  }
  if (!isNonEmptyString(apiKey)) {
    throw new ConfigError("config-invalid", "apiKey must be a non-empty string");
  }
  if (!isNonEmptyString(apiSecret)) {
    throw new ConfigError("config-invalid", "apiSecret must be a non-empty string");
  }
  return { baseUrl: url, apiKey: apiKey.trim(), apiSecret: apiSecret.trim() };
};
var mergeConfig = (existing, patch) => validateConfig({
  baseUrl: isNonEmptyString(patch.baseUrl) ? patch.baseUrl : existing?.baseUrl,
  apiKey: isNonEmptyString(patch.apiKey) ? patch.apiKey : existing?.apiKey,
  apiSecret: isNonEmptyString(patch.apiSecret) ? patch.apiSecret : existing?.apiSecret
});
var loadConfig = async () => {
  const file = configPath();
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    const code = error?.code;
    if (code === "ENOENT") {
      throw new ConfigError("config-missing", `No Komodo config at ${file}`);
    }
    throw new ConfigError("config-unreadable", `Could not read Komodo config at ${file}: ${String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError("config-parse", `Komodo config at ${file} is not valid JSON: ${String(error)}`);
  }
  return validateConfig(parsed);
};
var writeConfig = async (config) => {
  const file = configPath();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 448 });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(config, null, 2)}
`, {
      encoding: "utf8",
      mode: 384
    });
    await fs.chmod(temporary, 384).catch(() => {});
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
};

// extensions/komodo/lib/git-project.ts
import { execFile } from "node:child_process";
import { promises as fs2 } from "node:fs";
import path2 from "node:path";

class ProjectPathError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProjectPathError";
  }
}
var GIT_TIMEOUT_MS = 2000;
var MAX_GIT_OUTPUT = 64 * 1024;
var MAX_DIRECTORY_CHARS = 4096;
var MAX_REMOTES = 20;
var MAX_URL_CHARS = 2048;
var runGit = (directory, args) => new Promise((resolve, reject) => {
  execFile("git", ["-C", directory, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT,
    windowsHide: true,
    encoding: "utf8"
  }, (error, stdout) => {
    if (error) {
      reject(error);
      return;
    }
    resolve(String(stdout ?? "").trim());
  });
});
var resolveProjectDirectory = async (value) => {
  if (typeof value !== "string")
    throw new ProjectPathError("directory must be a string");
  const raw = value.trim();
  if (!raw)
    throw new ProjectPathError("directory is required");
  if (raw.length > MAX_DIRECTORY_CHARS)
    throw new ProjectPathError("directory is too long");
  if (raw.includes("\x00"))
    throw new ProjectPathError("directory contains a null byte");
  if (!path2.isAbsolute(raw))
    throw new ProjectPathError("directory must be an absolute path");
  let real;
  try {
    real = await fs2.realpath(raw);
  } catch {
    throw new ProjectPathError("directory does not exist");
  }
  const stat = await fs2.stat(real).catch(() => null);
  if (!stat?.isDirectory())
    throw new ProjectPathError("directory is not a directory");
  return real;
};
var parseRemoteConfig = (output) => {
  const remotes = [];
  const seen = new Set;
  for (const line of output.split(`
`)) {
    const match = /^remote\.(.+)\.url\s+(.+)$/.exec(line.trim());
    if (!match)
      continue;
    const name = (match[1] ?? "").trim();
    const url = (match[2] ?? "").trim();
    if (!name || !url || url.length > MAX_URL_CHARS)
      continue;
    const identity = `${name}:${url}`;
    if (seen.has(identity))
      continue;
    seen.add(identity);
    remotes.push({ name, url });
    if (remotes.length >= MAX_REMOTES)
      break;
  }
  return remotes;
};
var absoluteFrom = (root, value) => path2.isAbsolute(value) ? value : path2.resolve(root, value);
var detectProject = async (directory) => {
  const resolved = await resolveProjectDirectory(directory);
  const detection = { directory: resolved, isGit: false, remotes: [] };
  let root;
  try {
    root = await runGit(resolved, ["rev-parse", "--show-toplevel"]);
  } catch {
    return detection;
  }
  if (!root)
    return detection;
  detection.isGit = true;
  detection.root = root;
  const [commonDir, branch, remoteConfig] = await Promise.allSettled([
    runGit(resolved, ["rev-parse", "--git-common-dir"]),
    runGit(resolved, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(resolved, ["config", "--get-regexp", "^remote\\..*\\.url$"])
  ]);
  if (commonDir.status === "fulfilled" && commonDir.value) {
    detection.commonDir = absoluteFrom(root, commonDir.value);
  }
  if (branch.status === "fulfilled" && branch.value && branch.value !== "HEAD") {
    detection.branch = branch.value;
  } else {
    detection.branch = null;
  }
  if (remoteConfig.status === "fulfilled") {
    detection.remotes = parseRemoteConfig(remoteConfig.value);
  }
  return detection;
};

// extensions/komodo/lib/komodo.ts
class KomodoError extends Error {
  status;
  body;
  constructor(status, body, message) {
    super(message ?? `Komodo HTTP ${status}`);
    this.name = "KomodoError";
    this.status = status;
    this.body = body;
  }
}
var createKomodoClient = ({
  baseUrl,
  apiKey,
  apiSecret,
  fetchImpl = fetch,
  timeoutMs = 15000
}) => {
  const request = async (bucket, name, params) => {
    const response = await fetchImpl(`${baseUrl}/${bucket}/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Api-Key": apiKey,
        "X-Api-Secret": apiSecret
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let body = null;
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (response.status === 200) {
      return body;
    }
    const errorBody = body && typeof body === "object" ? body : undefined;
    const message = typeof errorBody?.error === "string" ? errorBody.error : `Komodo HTTP ${response.status}`;
    throw new KomodoError(response.status, body, message);
  };
  return {
    read: (name, params = {}) => request("read", name, params),
    execute: (name, params = {}) => request("execute", name, params)
  };
};
var MAX_LOG_CHARS = 200000;
var TRUNCATION_MARKER = "…[truncated]";
var HUGE_KEYS = new Set(["config", "deployed_contents", "remote_contents"]);
var isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var clip = (text, maxChars) => {
  if (typeof text !== "string" || text.length <= maxChars)
    return text;
  return TRUNCATION_MARKER + text.slice(-maxChars);
};
var trimLogs = (logs, maxChars = MAX_LOG_CHARS) => {
  if (!logs)
    return logs;
  return logs.map((log) => ({
    ...log,
    stdout: clip(log.stdout, maxChars),
    stderr: clip(log.stderr, maxChars)
  }));
};
var trimStack = (stack, maxChars = MAX_LOG_CHARS) => {
  if (Array.isArray(stack))
    return stack.map((entry) => trimStack(entry, maxChars));
  if (!isPlainObject(stack))
    return stack;
  const out = {};
  for (const [key, value] of Object.entries(stack)) {
    if (HUGE_KEYS.has(key))
      continue;
    if (key === "logs" && Array.isArray(value)) {
      out.logs = trimLogs(value, maxChars);
      continue;
    }
    if ((key === "stdout" || key === "stderr") && typeof value === "string") {
      out[key] = clip(value, maxChars);
      continue;
    }
    out[key] = trimStack(value, maxChars);
  }
  return out;
};
var stringify = (value) => {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
};
var fits = (value, maxChars) => stringify(value).length <= maxChars;
var clampResponse = (value, maxChars = 500000) => {
  if (fits(value, maxChars)) {
    return { data: value, truncated: false };
  }
  for (const cap of [MAX_LOG_CHARS, 50000, 20000, 8000, 2000, 500]) {
    const trimmed = trimStack(value, cap);
    if (fits(trimmed, maxChars)) {
      return { data: trimmed, truncated: true };
    }
  }
  return {
    data: { truncated: true, note: "response too large for the extension transport" },
    truncated: true
  };
};

// extensions/komodo/lib/rpc.ts
var READ_WHITELIST = new Set([
  "GetVersion",
  "ListServers",
  "GetServersSummary",
  "GetSystemStats",
  "GetHistoricalServerStats",
  "GetContainersSummary",
  "ListContainers",
  "GetContainerLog",
  "ListStacks",
  "GetStacksSummary",
  "GetStack",
  "GetStackLog",
  "ListDeployments",
  "GetDeploymentsSummary",
  "GetDeployment",
  "GetDeploymentLog",
  "GetDeploymentStats",
  "ListBuilds",
  "GetBuildsSummary",
  "GetBuild",
  "GetBuildMonthlyStats",
  "ListRepos",
  "GetReposSummary",
  "GetRepo",
  "ListProcedures",
  "GetProceduresSummary",
  "GetProcedure",
  "ListActions",
  "GetActionsSummary",
  "GetAction",
  "ListUpdates",
  "GetUpdate"
]);
var EXECUTE_WHITELIST = new Set([
  "DeployStack",
  "PullStack",
  "StartStack",
  "StopStack",
  "RestartStack",
  "DestroyStack",
  "Deploy",
  "PullDeployment",
  "StartDeployment",
  "StopDeployment",
  "RestartDeployment",
  "DestroyDeployment",
  "RunBuild",
  "BuildRepo",
  "CloneRepo",
  "PullRepo",
  "RunProcedure",
  "RunAction"
]);

// extensions/komodo/service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !token) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var LOG_TAIL_DEFAULT = 200;
var LOG_TAIL_MAX = 2000;
var MAX_BODY_BYTES = 64000;

class BodyTooLargeError extends Error {
  constructor() {
    super(`request body exceeds ${MAX_BODY_BYTES} bytes`);
    this.name = "BodyTooLargeError";
  }
}
var json = (res, status, body) => {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(body));
};
var readBody = (req) => new Promise((resolve, reject) => {
  let body = "";
  let bytes = 0;
  req.setEncoding("utf8");
  req.on("data", (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_BODY_BYTES) {
      reject(new BodyTooLargeError);
      return;
    }
    body += chunk;
  });
  req.on("end", () => resolve(body));
  req.on("error", reject);
});
var errorMessage = (error) => {
  if (error instanceof KomodoError) {
    if (error.status === 401 || error.status === 403) {
      return `Komodo rejected the API key (HTTP ${error.status})`;
    }
    return error.message;
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "Komodo did not answer in time";
    }
    if (error.message === "fetch failed") {
      const cause = error.cause;
      const detail = cause instanceof Error ? cause.message : null;
      return detail ? `Could not reach Komodo: ${detail}` : "Could not reach Komodo";
    }
    return error.message;
  }
  return String(error);
};
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var ensureConfigPerms = async () => {
  try {
    const file = configPath();
    const stat = await fs3.stat(file);
    if ((stat.mode & 63) !== 0) {
      await fs3.chmod(file, 384);
    }
  } catch {}
};
var sameToken = (header) => {
  if (!header)
    return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
var normalizeParams = (name, params = {}) => {
  const next = { ...params };
  if (name.startsWith("List") && next.limit === undefined) {
    next.limit = 100;
  }
  if (name === "GetStackLog" || name === "GetDeploymentLog" || name === "GetContainerLog") {
    const requested = typeof next.tail === "number" ? next.tail : LOG_TAIL_DEFAULT;
    next.tail = Math.min(Math.max(1, requested), LOG_TAIL_MAX);
  }
  if (name === "GetStackLog" && !Array.isArray(next.services)) {
    next.services = [];
  }
  if (name === "GetHistoricalServerStats") {
    if (typeof next.granularity !== "string")
      next.granularity = "1-hr";
    if (next.page === undefined)
      next.page = 0;
  }
  if (name === "GetUpdate" && typeof next.id !== "string" && typeof next.update_id === "string") {
    next.id = next.update_id;
  }
  if (name === "ListUpdates") {
    const query = next.query;
    const type = isRecord(query) ? query["target.type"] : undefined;
    const id = isRecord(query) ? query["target.id"] : undefined;
    if (typeof type === "string" && type.length <= 64 && typeof id === "string" && id.length <= 256) {
      next.query = { "target.type": type, "target.id": id };
    } else {
      delete next.query;
    }
    if (typeof next.page !== "number" || !Number.isInteger(next.page) || next.page < 0) {
      next.page = 0;
    }
  }
  return next;
};
var handleStatus = async (res) => {
  let config;
  try {
    config = await loadConfig();
  } catch (error) {
    const body = {
      configured: false,
      configPath: configPath(),
      ...error instanceof ConfigError ? { code: error.code } : {},
      error: errorMessage(error)
    };
    json(res, 200, body);
    return;
  }
  try {
    const client = createKomodoClient({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      apiSecret: config.apiSecret
    });
    const data = await client.read("GetVersion");
    json(res, 200, {
      configured: true,
      baseUrl: config.baseUrl,
      configPath: configPath(),
      coreVersion: data?.version
    });
  } catch (error) {
    json(res, 200, {
      configured: true,
      baseUrl: config.baseUrl,
      configPath: configPath(),
      error: errorMessage(error)
    });
  }
};
var readPatch = (body) => {
  const pick = (key) => {
    const value = body[key];
    if (value === undefined || value === null)
      return;
    if (typeof value !== "string") {
      throw new ConfigError("config-invalid", `${key} must be a string`);
    }
    return value;
  };
  return { baseUrl: pick("baseUrl"), apiKey: pick("apiKey"), apiSecret: pick("apiSecret") };
};
var handleSaveConfig = async (req, res) => {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      json(res, 413, { error: error.message });
      return;
    }
    json(res, 400, { error: "invalid-json" });
    return;
  }
  if (!isRecord(body)) {
    json(res, 400, { error: "invalid-body" });
    return;
  }
  let existing = null;
  try {
    existing = await loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      json(res, 500, { error: errorMessage(error) });
      return;
    }
  }
  try {
    const next = mergeConfig(existing, readPatch(body));
    await writeConfig(next);
    json(res, 200, { ok: true, baseUrl: next.baseUrl });
  } catch (error) {
    json(res, error instanceof ConfigError ? 400 : 500, { error: errorMessage(error) });
  }
};
var handleProject = async (req, res) => {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      json(res, 413, { error: error.message });
      return;
    }
    json(res, 400, { error: "invalid-json" });
    return;
  }
  if (!isRecord(body) || typeof body.directory !== "string") {
    json(res, 400, { error: "invalid-body" });
    return;
  }
  try {
    json(res, 200, await detectProject(body.directory));
  } catch (error) {
    if (error instanceof ProjectPathError) {
      json(res, 400, { error: "invalid-directory", message: error.message });
      return;
    }
    json(res, 500, { error: errorMessage(error) });
  }
};
var handleRpc = async (req, res) => {
  let raw;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      json(res, 413, { error: error.message });
      return;
    }
    json(res, 400, { error: "invalid-body" });
    return;
  }
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "invalid-json" });
    return;
  }
  if (!isRecord(request)) {
    json(res, 400, { error: "invalid-body" });
    return;
  }
  const { bucket, name } = request;
  if (bucket !== "read" && bucket !== "execute") {
    json(res, 400, { error: `invalid-bucket: ${String(bucket)}` });
    return;
  }
  if (typeof name !== "string" || name.length === 0) {
    json(res, 400, { error: "invalid-name" });
    return;
  }
  const allow = bucket === "read" ? READ_WHITELIST : EXECUTE_WHITELIST;
  if (!allow.has(name)) {
    json(res, 400, { error: `rpc-not-allowed: ${name}` });
    return;
  }
  let config;
  try {
    config = await loadConfig();
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
    return;
  }
  try {
    const client = createKomodoClient({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      apiSecret: config.apiSecret
    });
    const params = normalizeParams(name, isRecord(request.params) ? request.params : {});
    const result = bucket === "read" ? await client.read(name, params) : await client.execute(name, params);
    const clamped = clampResponse(result);
    json(res, 200, clamped.truncated ? { data: clamped.data, truncated: true } : { data: clamped.data });
  } catch (error) {
    json(res, 502, { error: errorMessage(error) });
  }
};
var methodNotAllowed = (res, allow) => {
  res.writeHead(405, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Allow: allow
  });
  res.end(JSON.stringify({ error: "method-not-allowed" }));
};
var route = async (req, res) => {
  if (!sameToken(req.headers.authorization)) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  await ensureConfigPerms();
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/health") {
    if (req.method !== "GET")
      return methodNotAllowed(res, "GET");
    json(res, 200, { ok: true });
    return;
  }
  if (url.pathname === "/status") {
    if (req.method !== "GET")
      return methodNotAllowed(res, "GET");
    await handleStatus(res);
    return;
  }
  if (url.pathname === "/rpc") {
    if (req.method !== "POST")
      return methodNotAllowed(res, "POST");
    await handleRpc(req, res);
    return;
  }
  if (url.pathname === "/project") {
    if (req.method !== "POST")
      return methodNotAllowed(res, "POST");
    await handleProject(req, res);
    return;
  }
  if (url.pathname === "/config") {
    if (req.method !== "POST")
      return methodNotAllowed(res, "POST");
    await handleSaveConfig(req, res);
    return;
  }
  json(res, 404, { error: "not-found" });
};
var server = http.createServer((req, res) => route(req, res).catch((error) => {
  if (res.headersSent) {
    res.end();
    return;
  }
  json(res, 500, { error: errorMessage(error) });
}));
server.listen(port, "127.0.0.1");
export {
  normalizeParams,
  READ_WHITELIST,
  EXECUTE_WHITELIST
};
