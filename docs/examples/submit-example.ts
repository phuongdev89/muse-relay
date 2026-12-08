const GATEWAY_URL = "http://localhost:3000";
const RECIPIENT_ID = "<recipient-uuid>";

export async function signInOwner(email: string, password: string): Promise<string> {
  const res = await fetch(`${GATEWAY_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`Login failed: HTTP ${res.status}`);
  const payload = (await res.json()) as { token: string };
  return payload.token;
}

export async function uploadReferenceFile(
  token: string,
  recipient: string,
  fileName: string,
  bytes: ArrayBuffer,
  threadId?: string,
): Promise<string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/octet-stream",
    "x-recipient": recipient,
    "x-file-name": encodeURIComponent(fileName),
  };
  if (threadId) headers["x-thread-id"] = threadId;

  const res = await fetch(`${GATEWAY_URL}/api/resources/upload`, {
    method: "POST",
    headers,
    body: bytes,
  });
  if (!res.ok) throw new Error(`Upload failed: HTTP ${res.status}`);
  const payload = (await res.json()) as { file_path: string };
  return payload.file_path;
}

async function submitMessage(
  token: string,
  action: "chat" | "image" | "video",
  params: Record<string, unknown>,
) {
  const res = await fetch(`${GATEWAY_URL}/api/messages/submit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      recipient: RECIPIENT_ID,
      action,
      params,
    }),
  });
  if (!res.ok) throw new Error(`Submit failed: HTTP ${res.status}`);
  return (await res.json()) as { message_id: string; status: string; expires_at: string };
}

export async function requestChat(token: string, prompt: string, threadId?: string) {
  return submitMessage(token, "chat", {
    prompt,
    thread_id: threadId ?? null,
    resource_type: "auto",
    output_format: "auto",
    aspect_ratio: "9:16",
    count: 1,
    duration_seconds: 8,
    reference_file_paths: [],
  });
}

export async function requestImage(
  token: string,
  prompt: string,
  referenceFilePaths: string[] = [],
  threadId?: string,
) {
  return submitMessage(token, "image", {
    prompt,
    aspect_ratio: "9:16",
    count: 1,
    reference_file_paths: referenceFilePaths,
    thread_id: threadId ?? null,
  });
}

export async function requestVideo(
  token: string,
  prompt: string,
  referenceFilePaths: string[] = [],
  threadId?: string,
) {
  return submitMessage(token, "video", {
    prompt,
    aspect_ratio: "9:16",
    duration_seconds: 8,
    reference_file_paths: referenceFilePaths,
    thread_id: threadId ?? null,
  });
}
