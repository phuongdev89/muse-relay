import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(os.tmpdir(), "cinema-test-"));
process.env.RELAY_DB_PATH = path.join(dir, "test.db");
process.env.RELAY_SIGNING_SECRET = "cinema-test-only";
process.env.FREEZE_SUBMIT = "false";
const { db } = await import("../server/src/db.js");
const { configureCinemaManager, cinemaManagerInfo, runCinemaManager } = await import("../server/src/cinemaManager.js");
const { saveGatewayFile } = await import("../server/src/files.js");
const owner = randomUUID(), agent = randomUUID(), project = randomUUID();
const recipients = [randomUUID(), randomUUID(), randomUUID()];
let reject = false;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (_url, options) => {
  const body = JSON.parse(String(options?.body));
  const directive = body.messages[0].content as string;
  const content = directive.includes("Name this") ? { title: "Approved film", summary: "Plan" }
    : directive.includes("Review the") ? { approved: !reject, reason: "Checked supplied images", revised_prompt: "Correct the framing" }
      : { prompt: "A cinematic miniature scene", reason: "Follow storyboard" };
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), { headers: { "content-type": "application/json" } });
};
try {
  db.prepare("INSERT INTO relay_agents_openai (id,owner_id,name,base_url,model,api_key) VALUES (?,?, 'Director','http://test/v1','test','test')").run(agent, owner);
  for (const [i, recipient] of recipients.entries()) db.prepare("INSERT INTO relay_muses (id,owner_id,recipient,name,cap_image,cap_video,setup_done,last_claim_at) VALUES (?,?,?,?,?,?,1,?)")
    .run(randomUUID(), owner, recipient, `Agent ${i}`, i < 2 ? 1 : 0, i === 2 ? 1 : 0, new Date().toISOString());
  const scene = { plan: { videoPrompt: "Video scene", durationSeconds: 8 }, startFrame: { prompt: "Start", selected: null }, endFrame: { prompt: "End", selected: null }, video: {} };
  db.prepare(`INSERT INTO relay_tool_projects (id,owner_id,tool_id,name,openai_agent_id,muse_recipients_json,state_json,created_at,updated_at)
    VALUES (?,?,'cinemaflow','Test',?,?,?,?,?)`).run(project, owner, agent, JSON.stringify(recipients), JSON.stringify({ storyboard: { topic: "Test" }, scenes: [scene], aspectRatio: "9:16" }), new Date().toISOString(), new Date().toISOString());
  configureCinemaManager(project, owner, true);
  configureCinemaManager(project, owner, true);
  assert.equal((db.prepare("SELECT count(*) n FROM relay_conversations").get() as any).n, 1);
  assert.equal((db.prepare("SELECT name FROM relay_projects").get() as any).name, "CinemaFlow");
  db.prepare("UPDATE relay_cinema_managers SET status='running'").run();
  const tick = () => runCinemaManager(cinemaManagerInfo(project)!);
  await tick();
  db.prepare("UPDATE relay_messages SET status='done' WHERE action='command'").run();
  await tick();
  let progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.equal(progress.recipient, recipients[0], JSON.stringify(db.prepare("SELECT content FROM relay_openai_messages").all()));
  const first = progress.job;
  await tick();
  assert.equal(JSON.parse(cinemaManagerInfo(project)!.progress_json).job, first, "no duplicate after worker restart");
  const file = saveGatewayFile({ ownerId: owner, uploaderKind: "owner", filename: "frame.png", mimeType: "image/png", buffer: Buffer.from("fake-image-for-mocked-vision") });
  const complete = (job: string) => {
    db.prepare("INSERT INTO relay_results (id,message_id,owner_id,status,output) VALUES (?,?,?,'done',?)").run(randomUUID(), job, owner, JSON.stringify({ text: "Done", file_paths: [file.gwPath] }));
    db.prepare("UPDATE relay_messages SET status='done' WHERE id=?").run(job);
  };
  complete(first); await tick(); await tick();
  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.equal(progress.recipient, recipients[1], "round robin images");
  reject = true; complete(progress.job); await tick(); await tick();
  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.equal(progress.recipient, recipients[0], "QA rejection rotates agent");
  reject = false; complete(progress.job); await tick(); await tick();
  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.equal(progress.kind, "video"); assert.equal(progress.recipient, recipients[2], "video capability enforced");
  db.prepare("UPDATE relay_cinema_managers SET status='paused'").run();
  await tick();
  assert.equal(cinemaManagerInfo(project)!.status, "paused");
  assert.ok((db.prepare("SELECT count(*) n FROM relay_openai_messages").get() as any).n >= 6);
  db.prepare("DELETE FROM relay_conversations").run();
  assert.equal(cinemaManagerInfo(project), undefined, "deleting conversation removes worker");
  console.log("PASS CinemaFlow: linked conversation, idempotency, durable job, round robin, routing, QA retry, stop, history, cleanup");
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  await rm(dir, { recursive: true, force: true });
}
