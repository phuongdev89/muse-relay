import assert from "node:assert/strict";
import {generateToolMediaStream} from "../dashboard/src/lib/api.ts";

const input = {kind: "image", prompt: "Next frame", aspect_ratio: "9:16", count: 1} as const;
const pending = () => Response.json({error: "quota_check_pending", message: "Checking usage"}, {status: 409});
const exhausted = () => Response.json({error: "agent_quota_exhausted", message: "Quota exhausted"}, {status: 409});
let requests = 0;
globalThis.fetch = async () => ++requests === 1 ? pending() : new Response(
  'event: result\ndata: {"file_paths":["/image.png"]}\n\nevent: done\ndata: {}\n\n',
  {headers: {"content-type": "text/event-stream"}},
);
const automatic = await generateToolMediaStream("project", input, {waitForQuota: true});
assert.deepEqual(automatic.file_paths, ["/image.png"], "automatic frame resumes after quota check");
assert.equal(requests, 2);

requests = 0;
globalThis.fetch = async () => { requests++; return pending(); };
assert.equal((await generateToolMediaStream("project", input)).error, "Checking usage");
assert.equal(requests, 1);

requests = 0;
globalThis.fetch = async () => { requests++; return exhausted(); };
assert.equal((await generateToolMediaStream("project", input, {waitForQuota: true})).error, "Quota exhausted");
assert.equal(requests, 1);

requests = 0;
const ctrl = new AbortController();
globalThis.fetch = async () => { requests++; setTimeout(() => ctrl.abort(), 10); return pending(); };
await generateToolMediaStream("project", input, {waitForQuota: true, signal: ctrl.signal});
assert.equal(requests, 1);
const realNow = Date.now;
try {
  requests = 0;
  const start = realNow();
  Date.now = () => start + requests * 5 * 60_000;
  globalThis.fetch = async () => { requests++; return pending(); };
  const timedOut = await generateToolMediaStream("project", input, {waitForQuota: true});
  assert.match(timedOut.error ?? "", /Chưa nhận được kết quả|did not return in time/);
  assert.equal(requests, 1);
} finally {
  Date.now = realNow;
}
console.log("PASS: auto resume, manual response, exhausted stop, cancellation, timeout");
