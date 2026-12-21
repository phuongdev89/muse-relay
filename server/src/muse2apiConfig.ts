import "./env.js";

const baseUrl = process.env.MUSE2API_BASE_URL?.trim();
const apiKey = process.env.MUSE2API_API_KEY?.trim();
const accountId = process.env.MUSE2API_ACCOUNT_ID?.trim();

function chatEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("MUSE2API_BASE_URL must be an HTTP(S) URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("MUSE2API_BASE_URL must be an HTTP(S) URL without credentials, query or fragment");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/chat/completions") ? path
    : path.endsWith("/v1") ? path + "/chat/completions"
    : path + "/v1/chat/completions";
  return url.href;
}

export const muse2apiConfig = baseUrl && apiKey
  ? { endpoint: chatEndpoint(baseUrl), apiKey, accountId }
  : null;
