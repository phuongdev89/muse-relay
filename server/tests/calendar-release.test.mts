import assert from "node:assert/strict";
import { createCalendarHandlers, MAX_CALENDAR_UPLOAD_BYTES } from "../src/calendar.js";

function createMockResponse() {
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
  };
  return {
    res: res as any,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
  };
}

// 1. handleListTasks normalizes and filters tasks
{
  const handlers = createCalendarHandlers({
    getConfig: () => ({ baseUrl: "http://calendar.local:59592", token: "tok" }),
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(url), "http://calendar.local:59592/api/campaigns");
      assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer tok");
      return new Response(
        JSON.stringify([
          {
            id: "2027-01-08_WB_cat",
            title: "Beach Cat",
            date: "2027-01-08",
            scheduled_date: "2027-01-08",
            status: "DRAFT",
            koc_workflow: { key: "wildbait" },
          },
          {
            id: "2027-01-09_KOC_dog",
            title: "Park Dog",
            date: "2027-01-09",
            scheduled_date: "2027-01-09",
            status: "READY",
            koc_workflow: { key: "koc2" },
          },
        ]),
        { status: 200 },
      );
    }) as typeof fetch,
  });

  const mock = createMockResponse();
  await handlers.handleListTasks({ query: { q: "beach" } } as any, mock.res);
  assert.equal(mock.getStatus(), 200);
  const tasks = mock.getBody().tasks as Array<Record<string, unknown>>;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.id, "2027-01-08_WB_cat");
  assert.equal(tasks[0]?.koc, "wildbait");
}

// 2. handleUploadClip enforces 256 MB max size
{
  let calledFetch = false;
  const handlers = createCalendarHandlers({
    getConfig: () => ({ baseUrl: "http://calendar.local:59592", token: "" }),
    getOwnerId: () => "owner-1",
    resolveOwnerFile: () => ({
      absPath: "/tmp/too_big.mp4",
      sizeBytes: MAX_CALENDAR_UPLOAD_BYTES + 1,
      mimeType: "video/mp4",
      filename: "too_big.mp4",
    }),
    fetchImpl: (async () => {
      calledFetch = true;
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });

  const mock = createMockResponse();
  await handlers.handleUploadClip(
    {
      params: { taskId: "task-1" },
      body: { file_path: "gw://00000000-0000-4000-8000-000000000001/too_big.mp4", filename: "S01_VIDEO.mp4" },
      ownerAuth: { userId: "owner-1" },
    } as any,
    mock.res,
  );
  assert.equal(calledFetch, false);
  assert.equal(mock.getStatus(), 413);
  assert.equal(mock.getBody().error, "file_too_large");
}

// 3. handleUploadClip sends single multipart file with category=clips & node filename
{
  let capturedCategory = "";
  let capturedFilename = "";
  let capturedUrl = "";
  const handlers = createCalendarHandlers({
    getConfig: () => ({ baseUrl: "http://calendar.local:59592", token: "" }),
    getOwnerId: () => "owner-1",
    resolveOwnerFile: () => ({
      absPath: "/tmp/clip.mp4",
      sizeBytes: 1024,
      mimeType: "video/mp4",
      filename: "clip.mp4",
    }),
    openBlob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" }),
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      assert.equal(init?.redirect, "manual");
      const form = init?.body as FormData;
      capturedCategory = String(form.get("category") ?? "");
      const uploaded = form.get("file") as File;
      capturedFilename = uploaded?.name ?? "";
      return new Response(JSON.stringify({ id: "task-1" }), { status: 200 });
    }) as typeof fetch,
  });

  const mock = createMockResponse();
  await handlers.handleUploadClip(
    {
      params: { taskId: "task-1" },
      body: { file_path: "gw://00000000-0000-4000-8000-000000000001/clip.mp4", filename: "S01_VIDEO.mp4" },
      ownerAuth: { userId: "owner-1" },
    } as any,
    mock.res,
  );
  assert.equal(capturedUrl, "http://calendar.local:59592/api/campaigns/task-1/upload-asset");
  assert.equal(capturedCategory, "clips");
  assert.equal(capturedFilename, "S01_VIDEO.mp4");
  assert.equal(mock.getStatus(), 200);
  assert.equal(mock.getBody().ok, true);
}

// 4. handleUploadClip preserves target on 409 and forwards other HTTP errors + body
{
  const makeHandler = (status: number, text: string) =>
    createCalendarHandlers({
      getConfig: () => ({ baseUrl: "http://calendar.local:59592", token: "" }),
      getOwnerId: () => "owner-1",
      resolveOwnerFile: () => ({
        absPath: "/tmp/clip.mp4",
        sizeBytes: 512,
        mimeType: "video/mp4",
        filename: "clip.mp4",
      }),
      openBlob: async () => new Blob([new Uint8Array([1])], { type: "video/mp4" }),
      fetchImpl: (async () => new Response(text, { status })) as typeof fetch,
    });

  const conflictMock = createMockResponse();
  await makeHandler(409, "Already exists in 03_visuals").handleUploadClip(
    {
      params: { taskId: "task-1" },
      body: { file_path: "gw://00000000-0000-4000-8000-000000000001/clip.mp4", filename: "S01_VIDEO.mp4" },
      ownerAuth: { userId: "owner-1" },
    } as any,
    conflictMock.res,
  );
  assert.equal(conflictMock.getStatus(), 409);
  assert.equal(conflictMock.getBody().keptExisting, true);
  assert.equal(conflictMock.getBody().detail, "Already exists in 03_visuals");

  const errMock = createMockResponse();
  await makeHandler(422, "Invalid clip payload").handleUploadClip(
    {
      params: { taskId: "task-1" },
      body: { file_path: "gw://00000000-0000-4000-8000-000000000001/clip.mp4", filename: "S01_VIDEO.mp4" },
      ownerAuth: { userId: "owner-1" },
    } as any,
    errMock.res,
  );
  assert.equal(errMock.getStatus(), 422);
  assert.equal(errMock.getBody().httpStatus, 422);
  assert.equal(errMock.getBody().detail, "Invalid clip payload");

  for (const [status, detail] of [[302, "Login required"], [202, "Queued"]] as const) {
    const mock = createMockResponse();
    await makeHandler(status, detail).handleUploadClip(
      {
        params: { taskId: "task-1" },
        body: { file_path: "gw://00000000-0000-4000-8000-000000000001/clip.mp4" },
      } as any,
      mock.res,
    );
    assert.equal(mock.getStatus(), 502);
    assert.equal(mock.getBody().ok, false);
    assert.equal(mock.getBody().httpStatus, status);
    assert.equal(mock.getBody().detail, detail);
  }
}

console.log("calendar-release-tests: PASS");
