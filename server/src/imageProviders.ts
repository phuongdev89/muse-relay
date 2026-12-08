import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import sharp from "sharp";

export type ImageOperation = "generate" | "edit";
type OptionValue = string | number | boolean;
export interface ImageConfig {
  supports_generations: boolean;
  supports_edits: boolean;
  multipart_image_field: "image" | "image[]";
  response_format: "auto" | "b64_json" | "url";
  supported_options: Record<string, OptionValue[]>;
  defaults: Record<string, OptionValue>;
  max_input_images: number;
  max_input_bytes: number;
  max_output_images: number;
  max_output_bytes: number;
  max_pixels: number;
  timeout_ms: number;
  max_concurrency: number;
  output_url_allowlist: Array<{ hostname: string; allow_private: boolean }>;
}
export class ImageProviderError extends Error {
  constructor(public readonly code: string, message = code, public readonly uncertain = false, public readonly status = 400) { super(message); }
}
const OPTION_KEYS = new Set(["n", "size", "quality", "output_format", "background", "output_compression", "moderation", "input_fidelity"]);
const CONFIG_KEYS = new Set(["supports_generations", "supports_edits", "multipart_image_field", "response_format", "supported_options", "defaults", "max_input_images", "max_input_bytes", "max_output_images", "max_output_bytes", "max_pixels", "timeout_ms", "max_concurrency", "output_url_allowlist"]);
export const DEFAULT_IMAGE_CONFIG: ImageConfig = {
  supports_generations: true, supports_edits: true, multipart_image_field: "image[]", response_format: "auto",
  supported_options: { n: [1, 2, 3, 4], size: ["1024x1024", "1024x1536", "1536x1024", "auto"], quality: ["auto", "low", "medium", "high"], output_format: ["png", "jpeg", "webp"] },
  defaults: { n: 1 }, max_input_images: 4, max_input_bytes: 10 * 1024 * 1024,
  max_output_images: 4, max_output_bytes: 20 * 1024 * 1024, max_pixels: 40_000_000,
  timeout_ms: 300_000, max_concurrency: 2, output_url_allowlist: [],
};
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function fail(code: string): never { throw new ImageProviderError(code); }
function int(value: unknown, min: number, max: number): number { if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail("invalid_image_config"); return value; }
export function parseImageConfig(raw: unknown = {}): ImageConfig {
  if (typeof raw === "string") { try { raw = JSON.parse(raw); } catch { fail("invalid_image_config"); } }
  if (!record(raw) || Object.keys(raw).some(k => !CONFIG_KEYS.has(k))) fail("invalid_image_config");
  const c: ImageConfig = structuredClone(DEFAULT_IMAGE_CONFIG);
  for (const key of ["supports_generations", "supports_edits"] as const) if (raw[key] !== undefined) { if (typeof raw[key] !== "boolean") fail("invalid_image_config"); c[key] = raw[key]; }
  if (!c.supports_generations && !c.supports_edits) fail("image_operation_required");
  if (raw.multipart_image_field !== undefined) { if (raw.multipart_image_field !== "image" && raw.multipart_image_field !== "image[]") fail("invalid_image_config"); c.multipart_image_field = raw.multipart_image_field; }
  if (raw.response_format !== undefined) { if (raw.response_format !== "auto" && raw.response_format !== "b64_json" && raw.response_format !== "url") fail("invalid_image_config"); c.response_format = raw.response_format; }
  for (const [key, min, max] of [["max_input_images", 1, 4], ["max_input_bytes", 1024, 10 * 1024 * 1024], ["max_output_images", 1, 4], ["max_output_bytes", 1024, 20 * 1024 * 1024], ["max_pixels", 1, 40_000_000], ["timeout_ms", 1000, 600_000], ["max_concurrency", 1, 4]] as const) if (raw[key] !== undefined) c[key] = int(raw[key], min, max);
  if (raw.supported_options !== undefined) {
    if (!record(raw.supported_options)) fail("invalid_image_options_profile");
    c.supported_options = {};
    for (const [key, values] of Object.entries(raw.supported_options)) {
      if (!OPTION_KEYS.has(key) || !Array.isArray(values) || !values.length || values.length > 50 || values.some(v => !["string", "number", "boolean"].includes(typeof v) || (typeof v === "number" && !Number.isFinite(v)) || (typeof v === "string" && (!v.length || v.length > 128)))) fail("invalid_image_options_profile");
      if (key === "n" && values.some(v => typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > c.max_output_images)) fail("invalid_image_options_profile");
      if (key === "output_compression" && values.some(v => typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 100)) fail("invalid_image_options_profile");
      c.supported_options[key] = values as OptionValue[];
    }
  }
  // Tightening max outputs also tightens the implicit count profile.
  if (raw.supported_options === undefined) c.supported_options.n = c.supported_options.n!.filter(v => typeof v === "number" && v <= c.max_output_images);
  if (raw.defaults !== undefined) { if (!record(raw.defaults)) fail("invalid_image_options_profile"); c.defaults = raw.defaults as Record<string, OptionValue>; }
  else if (!c.supported_options.n) c.defaults = {};
  if (raw.output_url_allowlist !== undefined) {
    if (!Array.isArray(raw.output_url_allowlist) || raw.output_url_allowlist.length > 20) fail("invalid_image_output_allowlist");
    c.output_url_allowlist = raw.output_url_allowlist.map(item => {
      if (!record(item) || Object.keys(item).some(k => k !== "hostname" && k !== "allow_private") || typeof item.hostname !== "string" || !item.hostname.length || item.hostname.length > 253 || /[\s/@?#*]/.test(item.hostname) || typeof item.allow_private !== "boolean") fail("invalid_image_output_allowlist");
      return { hostname: item.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, ""), allow_private: item.allow_private };
    });
  }
  validateImageOptions(c, c.defaults, false);
  return c;
}
export function validateImageOptions(config: ImageConfig, raw: unknown, mergeDefaults = true): Record<string, OptionValue> {
  if (!record(raw)) fail("invalid_image_options");
  const opts = { ...(mergeDefaults ? config.defaults : {}), ...raw };
  for (const [key, value] of Object.entries(opts)) if (!OPTION_KEYS.has(key) || !config.supported_options[key]?.includes(value as OptionValue)) fail("unsupported_image_option");
  if (opts.n !== undefined && (typeof opts.n !== "number" || !Number.isInteger(opts.n) || opts.n < 1 || opts.n > config.max_output_images)) fail("invalid_image_count");
  return opts as Record<string, OptionValue>;
}
export function getImageEndpoints(base: string): { generations: string; edits: string } {
  let u: URL;
  try { u = new URL(base.trim()); } catch { fail("invalid_image_base_url"); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash || /\/(images\/(generations|edits)|chat\/completions|responses|messages)\/?$/i.test(u.pathname)) fail("invalid_image_base_url");
  const prefix = u.toString().replace(/\/+$/, "");
  return { generations: `${prefix}/images/generations`, edits: `${prefix}/images/edits` };
}
export interface RasterImage { mimeType: string; extension: string; width: number; height: number; }
export async function validateRasterImage(bytes: Buffer, maxBytes: number, maxPixels: number): Promise<RasterImage> {
  if (!bytes.length || bytes.length > maxBytes) fail("image_file_too_large");
  try {
    const image = sharp(bytes, { limitInputPixels: maxPixels, failOn: "warning", animated: true });
    const meta = await image.metadata();
    if (!meta.width || !meta.height || meta.width * meta.height > maxPixels || !["png", "jpeg", "webp"].includes(meta.format ?? "") || (meta.pages ?? 1) > 1) fail("invalid_raster_image");
    // Force decoding rather than trusting metadata/signatures alone.
    await image.stats();
    return { mimeType: `image/${meta.format}`, extension: meta.format === "jpeg" ? "jpg" : meta.format!, width: meta.width, height: meta.height };
  } catch (err) { if (err instanceof ImageProviderError) throw err; fail("invalid_raster_image"); }
}
export interface ImageReference { buffer: Buffer; filename: string; mimeType: string; }
export interface ProviderImageOutput { b64_json?: string; url?: string; revised_prompt?: string; }
export interface ProviderImageResponse { outputs: ProviderImageOutput[]; requestId: string | null; }
async function readResponseBounded(response: globalThis.Response, limit: number): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > limit) { await response.body?.cancel(); fail("image_response_too_large"); }
  if (!response.body) fail("empty_image_response");
  const reader = response.body.getReader(); let size = 0; const chunks: Buffer[] = [];
  try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > limit) { await reader.cancel(); fail("image_response_too_large"); } chunks.push(Buffer.from(part.value)); } }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}
export async function requestProviderImages(opts: {
  baseUrl: string; apiKey: string; model: string; prompt: string; operation: ImageOperation;
  config: ImageConfig; options: Record<string, OptionValue>; references: ImageReference[]; signal?: AbortSignal;
}): Promise<ProviderImageResponse> {
  const endpoints = getImageEndpoints(opts.baseUrl);
  let body: string | FormData;
  const fields = { model: opts.model, prompt: opts.prompt, ...opts.options, ...(opts.config.response_format === "auto" ? {} : { response_format: opts.config.response_format }) };
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.apiKey}` };
  if (opts.operation === "generate") { body = JSON.stringify(fields); headers["Content-Type"] = "application/json"; }
  else {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
    for (const ref of opts.references) form.append(opts.config.multipart_image_field, new Blob([new Uint8Array(ref.buffer)], { type: ref.mimeType }), ref.filename);
    body = form;
  }
  const timeout = AbortSignal.timeout(opts.config.timeout_ms);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  let response: globalThis.Response;
  try { response = await fetch(opts.operation === "generate" ? endpoints.generations : endpoints.edits, { method: "POST", headers, body, signal, redirect: "error" }); }
  catch { throw new ImageProviderError("image_upstream_unknown", "The provider outcome is unknown; creating again may incur another charge.", true, 502); }
  if (!response.ok) { await response.body?.cancel(); throw new ImageProviderError(`image_upstream_http_${response.status}`, `Image provider returned HTTP ${response.status}.`, response.status >= 500, 502); }
  let raw: unknown;
  try { raw = JSON.parse((await readResponseBounded(response, Math.ceil(opts.config.max_output_bytes * opts.config.max_output_images * 1.4) + 1024 * 1024)).toString("utf8")); }
  catch (err) { throw new ImageProviderError(err instanceof ImageProviderError ? err.code : "invalid_image_response", "Provider returned an unreadable image response; its outcome may already have been billed.", true, 502); }
  if (!record(raw) || !Array.isArray(raw.data) || !raw.data.length || raw.data.length > opts.config.max_output_images) throw new ImageProviderError("unsupported_image_response", "Provider did not return a supported synchronous image result.", true, 502);
  const outputs = raw.data.map(item => {
    // A malformed sibling must not discard otherwise valid, possibly billed images.
    if (!record(item)) return {};
    return { ...(typeof item.b64_json === "string" ? { b64_json: item.b64_json } : typeof item.url === "string" ? { url: item.url } : {}), ...(typeof item.revised_prompt === "string" ? { revised_prompt: item.revised_prompt.slice(0, 20_000) } : {}) };
  });
  return { outputs, requestId: response.headers.get("x-request-id")?.slice(0, 256) ?? null };
}
export function decodeImageBase64(value: string, maxBytes: number): Buffer {
  if (!value || value.length > Math.ceil(maxBytes / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) fail("invalid_image_base64");
  const buffer = Buffer.from(value, "base64");
  if (!buffer.length || buffer.length > maxBytes || buffer.toString("base64").replace(/=+$/, "") !== value.replace(/=+$/, "")) fail("invalid_image_base64");
  return buffer;
}
function addressClass(address: string): "public" | "private" | "forbidden" {
  let ip = address.toLowerCase().split("%")[0]!;
  if (ip.startsWith("::ffff:")) {
    const tail = ip.slice(7);
    if (tail.includes(".")) ip = tail;
    else { const parts = tail.split(":"); if (parts.length === 2) { const n = parseInt(parts[0]!, 16) * 65536 + parseInt(parts[1]!, 16); ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."); } }
  }
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    if (a === 0 || a >= 224 || (a === 169 && b === 254) || (a === 192 && b === 0) || (a === 192 && b === 88) || (a === 198 && b === 51) || (a === 203 && b === 0)) return "forbidden";
    if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))) return "private";
    return "public";
  }
  if (isIP(ip) !== 6) return "forbidden";
  if (ip === "::" || ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb") || ip.startsWith("ff")) return "forbidden";
  if (ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd")) return "private";
  // Only ordinary globally routable unicast; reject embedded IPv4/tunneling ranges.
  if (!/^[23]/.test(ip) || ip.startsWith("2001:0:") || ip.startsWith("2001:db8:") || ip.startsWith("2002:")) return "forbidden";
  return "public";
}
/** Every redirect is resolved and checked, then its approved address is pinned on the socket. */
export async function downloadImageOutput(raw: string, config: ImageConfig, signal?: AbortSignal): Promise<Buffer> {
  let current = raw;
  const deadline = Date.now() + Math.min(config.timeout_ms, 60_000);
  for (let hop = 0; hop <= 3; hop++) {
    let url: URL;
    try { url = new URL(current); } catch { fail("invalid_image_output_url"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || current.length > 16_384) fail("invalid_image_output_url");
    const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    const hostPolicy = config.output_url_allowlist.find(x => x.hostname === hostname);
    const allowPrivate = Boolean(hostPolicy?.allow_private);
    if (url.protocol !== "https:" && !hostPolicy) fail("image_output_url_forbidden");
    const dnsTimeout = Math.max(1, deadline - Date.now());
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => { dnsTimer = setTimeout(() => reject(new ImageProviderError("image_output_download_timeout")), dnsTimeout); }),
    ]).finally(() => { if (dnsTimer) clearTimeout(dnsTimer); });
    if (!addresses.length || addresses.some(x => { const kind = addressClass(x.address); return kind === "forbidden" || (kind === "private" && !allowPrivate); })) fail("image_output_url_forbidden");
    const chosen = addresses[0]!;
    const remaining = deadline - Date.now(); if (remaining <= 0) fail("image_output_download_timeout");
    const result = await new Promise<{ bytes?: Buffer; redirect?: string }>((resolve, reject) => {
      const transport = url.protocol === "https:" ? https : http;
      const req = transport.request(url, {
        method: "GET", headers: { Accept: "image/png,image/jpeg,image/webp" },
        lookup: ((_host: string, options: unknown, callback: (...args: unknown[]) => void) => {
          if (typeof options === "object" && options && "all" in options && options.all) callback(null, [chosen]);
          else callback(null, chosen.address, chosen.family);
        }) as import("node:net").LookupFunction,
        signal,
      }, response => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
          response.resume(); const location = response.headers.location;
          if (!location || hop >= 3) { reject(new ImageProviderError("image_output_redirect_rejected")); return; }
          try { resolve({ redirect: new URL(location, url).toString() }); } catch { reject(new ImageProviderError("invalid_image_output_url")); }
          return;
        }
        if (response.statusCode !== 200 || Number(response.headers["content-length"] ?? 0) > config.max_output_bytes) { response.destroy(); reject(new ImageProviderError("image_output_download_failed")); return; }
        let size = 0; const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > config.max_output_bytes) { response.destroy(new ImageProviderError("image_output_too_large")); return; } chunks.push(chunk); });
        response.on("end", () => resolve({ bytes: Buffer.concat(chunks, size) }));
        response.on("error", () => reject(new ImageProviderError("image_output_download_failed")));
      });
      const timer = setTimeout(() => req.destroy(new ImageProviderError("image_output_download_timeout")), remaining);
      req.once("close", () => clearTimeout(timer));
      req.once("error", err => reject(err instanceof ImageProviderError ? err : new ImageProviderError("image_output_download_failed")));
      req.end();
    });
    if (result.bytes) return result.bytes;
    current = result.redirect!;
  }
  fail("image_output_redirect_rejected");
}

/** Alias for `downloadImageOutput` enforcing allowlist + SSRF socket pinning. */
export const fetchAllowlistedOutputUrl = downloadImageOutput;

/** Decodes or allowlist-fetches a provider image output and validates raster dimensions/bytes. */
export async function resolveAndValidateProviderOutput(
  output: ProviderImageOutput,
  config: ImageConfig,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; raster: RasterImage }> {
  let bytes: Buffer;
  if (output.b64_json !== undefined) {
    bytes = decodeImageBase64(output.b64_json, config.max_output_bytes);
  } else if (output.url) {
    bytes = await fetchAllowlistedOutputUrl(output.url, config, signal);
  } else {
    fail("unsupported_image_response");
  }
  const raster = await validateRasterImage(bytes, config.max_output_bytes, config.max_pixels);
  return { bytes, raster };
}

