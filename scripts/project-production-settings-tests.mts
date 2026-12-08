import https from "node:https";
import { Readable, Writable } from "node:stream";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const dir = await mkdtemp(path.join(tmpdir(), "project-production-test-"));
process.env.RELAY_DB_PATH = path.join(dir, "test.db");
process.env.RELAY_SIGNING_SECRET = "project-production-test-only";
process.env.FREEZE_SUBMIT = "false";
const { db } = await import("../server/src/db.js");
const { mountTools } = await import("../server/src/tools.js");
const { productionPolicy, qaFailureDecision } = await import("../server/src/productionSettings.js");
const { updateRuntimeSettings } = await import("../server/src/runtimeSettings.js");
const { cinemaManagerInfo, runCinemaManager, stopCinemaManagers, waitForIdleCinemaManagersForTest } = await import("../server/src/cinemaManager.js");
const { startImageJobs, stopImageJobs } = await import("../server/src/imageJobs.js");
const { insertMuseJobSync } = await import("../server/src/gateway.js");
const { saveGatewayFile } = await import("../server/src/files.js");
const require = createRequire(path.resolve("server/package.json"));
const app = require("express")();
mountTools(app);
const owner = randomUUID(), chat = randomUUID(), image = randomUUID(), staff = randomUUID();
const originalRequest = https.request;
const originalFetch = globalThis.fetch;
let qaScore = 30;
let qaCalls = 0;
https.request = ((_url: unknown, _options: unknown, callback: (res: any) => void) => {
  const req = new Writable({write(_chunk,_encoding,done){done();}, final(done){
    qaCalls++;
    const body = JSON.stringify({choices:[{message:{content:JSON.stringify({approved:true,score:qaScore,reason:"Kiểm tra chất lượng",revised_prompt:"Improved scene"})}}]});
    const res = Readable.from([Buffer.from(body)]) as any;
    res.statusCode = 200; res.headers = {"content-type":"application/json"};
    queueMicrotask(() => callback(res)); done();
  }}) as any;
  req.setTimeout = () => req;
  return req;
}) as typeof https.request;
async function route(method: string, routePath: string, body: any = {}, id?: string) {
  const layer = app.router.stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  assert.ok(layer, routePath);
  const handler = layer.route.stack.at(-1).handle;
  const req = { body, params:{id}, query:{tool_id:"cinemaflow"}, auth:{userId:owner,actorId:owner,role:"admin",displayName:"Test owner"} };
  let code = 200, payload: any;
  const res = {status(n:number){code=n;return this;}, json(value:any){payload=value;return this;}};
  await handler(req,res);
  return {code,payload};
}
const stateOf = (id:string) => JSON.parse((db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(id) as any).state_json);
const progressOf = (id:string) => JSON.parse(cinemaManagerInfo(id)!.progress_json);
function seed(id:string, state:any, progress:any) {
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(state),id);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running', progress_json = ? WHERE project_id = ?").run(JSON.stringify({epoch:0,jobs:{},pendingQa:{},nodes:{},...progress}),id);
}
try {
  db.prepare("INSERT INTO owner_users (id,email,password_hash,display_name,role) VALUES (?,'test@local','test','Test','admin')").run(owner);
  db.prepare("INSERT INTO relay_agents_openai (id,owner_id,name,base_url,model,api_key) VALUES (?,?,'Director','https://example.test/v1','model','key')").run(chat,owner);
  db.prepare("INSERT INTO relay_agents_openai (id,owner_id,name,base_url,model,api_key,modality) VALUES (?,?,'Image model','https://example.test/v1','image','key','image')").run(image,owner);
  db.prepare("INSERT INTO relay_muses (id,owner_id,recipient,name,cap_image,cap_video,setup_done,last_claim_at) VALUES (?,?,?,'Production agent',1,1,1,?)").run(randomUUID(),owner,staff,new Date().toISOString());
  db.prepare("UPDATE relay_agents_openai SET image_config_json = '{}' WHERE id = ?").run(image);
  updateRuntimeSettings({DEFAULT_QA_PASS_SCORE:75, MAX_QA_ATTEMPTS:3, JOB_WAIT_TIMEOUT_MS:2100000});
  const settings = {managerTimeoutSeconds:120,qaPassScore:93,maxQaFails:5,imageQaFailsBeforeFallback:2,imageAgentId:image};
  assert.equal(productionPolicy(settings).timeoutMs,120000);
  assert.equal(productionPolicy(settings).qaPassScore,93);
  assert.equal(productionPolicy({}).timeoutMs,2100000);
  assert.equal(qaFailureDecision(settings,"video",2,0).useImageAgent,false);
  assert.equal(qaFailureDecision({...settings,imageAgentId:null},"image",3,0).useImageAgent,false);
  assert.equal(qaFailureDecision(settings,"image",2,3).stop,true);
  const created = await route("post","/api/tools/projects",{tool_id:"cinemaflow",name:"Policy test",description:"",openai_agent_id:chat,muse_recipients:[staff],llm_managed:true,production_settings:settings});
  assert.equal(created.code,201,JSON.stringify(created.payload));
  const id = created.payload.project.id;
  assert.deepEqual(stateOf(id),settings);
  const scene = {plan:{videoPrompt:"Scene",durationSeconds:8},startFrame:{prompt:"Scene",selected:null},endFrame:{prompt:"End",selected:null},video:{}};
  const canvas = {storyboard:{topic:"Test"},scenes:[scene],managerTimeoutSeconds:600,qaPassScore:75,maxQaFails:3,imageAgentId:null};
  assert.equal((await route("patch","/api/tools/projects/:id",{state:canvas},id)).code,200);
  assert.equal(stateOf(id).qaPassScore,93,"canvas autosave must preserve project score");
  assert.equal(stateOf(id).managerTimeoutSeconds,120,"canvas autosave must preserve project timeout");
  assert.equal(stateOf(id).imageAgentId,image);
  const listed = await route("get","/api/tools/projects");
  assert.equal(listed.payload.projects.find((p:any)=>p.id===id).state.maxQaFails,5,"edit from project list retains settings");
  assert.equal((await route("patch","/api/tools/projects/:id",{production_settings:{maxQaFails:0}},id)).code,400);
  assert.equal((await route("patch","/api/tools/projects/:id",{production_settings:{imageAgentId:chat}},id)).code,400);
  assert.equal((await route("patch","/api/tools/projects/:id",{production_settings:{qaPassScore:null}},id)).code,200);
  assert.equal(productionPolicy(stateOf(id)).qaPassScore,75);
  await route("patch","/api/tools/projects/:id",{production_settings:{qaPassScore:93}},id);
  const state = stateOf(id);
  seed(id,state,{nodes:{"0:startFrame":{attempts:1,museQaFails:2,imageQaFails:0}}});
  await runCinemaManager(cinemaManagerInfo(id)!);
  let progress = progressOf(id);
  let job:any = Object.values(progress.jobs).find((j:any)=>j.imageModel);
  assert.ok(job,`image failure threshold must enqueue image model job: ${JSON.stringify({manager:cinemaManagerInfo(id),logs:db.prepare("SELECT content FROM relay_openai_messages").all()})}`);
  assert.equal(job.recipient,image);
  assert.equal(qaCalls,0,"dispatch should not call QA before image exists");
  const requireSharp = require("sharp");
  const bytes = await requireSharp({create:{width:32,height:32,channels:3,background:"red"}}).png().toBuffer();
  const file = saveGatewayFile({ownerId:owner,uploaderKind:"owner",filename:"qa.png",mimeType:"image/png",buffer:bytes});
  db.prepare("UPDATE relay_image_jobs SET status = 'succeeded', output_json = ? WHERE id = ?").run(JSON.stringify([{index:0,file_path:file.gwPath}]),job.id);
  await runCinemaManager(cinemaManagerInfo(id)!);
  await waitForIdleCinemaManagersForTest(id);
  progress = progressOf(id);
  assert.equal(progress.nodes["0:startFrame"].imageQaFails,1,`low score approval counts as a model QA failure: ${JSON.stringify({progress,qaCalls,logs:db.prepare("SELECT content FROM relay_openai_messages").all()})}`);
  assert.equal(progress.nodes["0:startFrame"].museQaFails,2,"model retry preserves production-agent failures");
  job = Object.values(progress.jobs).find((j:any)=>j.imageModel);
  assert.ok(job,"model must retry after failed QA");
  // Next model failure reaches combined limit: no agent rotation may reset it.
  progress.nodes["0:startFrame"].imageQaFails = 2;
  seed(id,state,progress);
  db.prepare("UPDATE relay_image_jobs SET status = 'succeeded', output_json = ? WHERE id = ?").run(JSON.stringify([{index:0,file_path:file.gwPath}]),job.id);
  await runCinemaManager(cinemaManagerInfo(id)!);
  await waitForIdleCinemaManagersForTest(id);
  assert.equal(cinemaManagerInfo(id)!.status,"error");
  assert.equal(progressOf(id).nodes["0:startFrame"].imageQaFails,3);
  assert.equal(Object.keys(progressOf(id).jobs).length,0,"limit stops dispatch globally");
  // No image model configured: the same total stop rule applies to production agents.
  const noImage = {...state,imageAgentId:null,maxQaFails:2};
  seed(id,noImage,{nodes:{"0:startFrame":{attempts:1,museQaFails:2}}});
  await runCinemaManager(cinemaManagerInfo(id)!);
  assert.equal(cinemaManagerInfo(id)!.status,"error");
  // A real production-agent QA rejection increments its own counter and stops.
  const museJob = insertMuseJobSync({ownerId:owner,recipient:staff,action:"image",params:{prompt:"Scene"}})!;
  db.prepare("INSERT INTO relay_results (id,message_id,owner_id,status,output) VALUES (?,?,?,'done',?)").run(randomUUID(),museJob.id,owner,JSON.stringify({file_paths:[file.gwPath]}));
  const active = {id:museJob.id,scene:0,node:"startFrame",kind:"image",recipient:staff,museName:"Production agent",prompt:"Scene",refs:[],startedAt:Date.now()};
  seed(id,noImage,{jobs:{[active.id]:active},nodes:{"0:startFrame":{attempts:1,museQaFails:1,dispatchedInRound:1}}});
  await runCinemaManager(cinemaManagerInfo(id)!);
  await waitForIdleCinemaManagersForTest(id);
  assert.equal(progressOf(id).nodes["0:startFrame"].museQaFails,2);
  assert.equal(cinemaManagerInfo(id)!.status,"error");
  const quotaJob = insertMuseJobSync({ownerId:owner,recipient:staff,action:"command",params:{command:"usage",prompt:"/usage"}})!;
  db.prepare("UPDATE relay_messages SET status = 'done' WHERE id = ?").run(quotaJob.id);
  db.prepare("INSERT INTO relay_results (id,message_id,owner_id,status,output) VALUES (?,?,?,'done',?)").run(randomUUID(),quotaJob.id,owner,JSON.stringify({notes:{weekly_remaining_percent:100,additional_tokens_remaining:0}}));
  // Video never crosses over to the image model, even above its image threshold.
  const selected = {file_path:file.gwPath};
  const videoState = {...state,scenes:[{...scene,startFrame:{...scene.startFrame,selected},endFrame:{...scene.endFrame,selected}}]};
  db.prepare("UPDATE relay_messages SET status = 'done' WHERE owner_id = ?").run(owner);
  seed(id,videoState,{nodes:{"0:video":{attempts:1,museQaFails:2}}});
  await runCinemaManager(cinemaManagerInfo(id)!);
  assert.ok(Object.values(progressOf(id).jobs).some((j:any)=>j.kind==="video" && !j.imageModel),JSON.stringify({manager:cinemaManagerInfo(id),logs:db.prepare("SELECT content FROM relay_openai_messages").all()}));
  // Recover persisted model QA without relying on relay_results.
  const recoveryJob = {...job,id:randomUUID(),imageModel:true};
  const priorImage = db.prepare("SELECT * FROM relay_image_jobs WHERE id = ?").get(job.id) as any;
  db.prepare("INSERT INTO relay_image_jobs (id,owner_id,actor_id,agent_id,client_request_id,request_hash,operation,prompt,input_json,options_json,snapshot_json,status,stage,output_json,created_at,updated_at) VALUES (?,?,?,?,?,?,'generate','Scene','[]','{}',?,'succeeded','succeeded',?,?,?)")
    .run(recoveryJob.id,owner,owner,image,randomUUID(),"recovery",priorImage.snapshot_json,JSON.stringify([{index:0,file_path:file.gwPath}]),new Date().toISOString(),new Date().toISOString());
  qaScore = 99;
  seed(id,state,{pendingQa:{[recoveryJob.id]:recoveryJob},nodes:{"0:startFrame":{attempts:1,museQaFails:2,imageQaFails:1,dispatchedInRound:1}}});
  await runCinemaManager(cinemaManagerInfo(id)!);
  await waitForIdleCinemaManagersForTest(id);
  assert.equal(stateOf(id).scenes[0].startFrame.selected.file_path,file.gwPath,"recovered model result must pass through actual QA");
  // Production workers admit ordinary owners, without granting admin-test access.
  seed(id,state,{nodes:{"0:startFrame":{attempts:1,museQaFails:2,imageQaFails:0}}});
  await runCinemaManager(cinemaManagerInfo(id)!);
  const workerJob:any = Object.values(progressOf(id).jobs).find((j:any)=>j.imageModel);
  assert.ok(workerJob);
  db.prepare("UPDATE owner_users SET role = 'user' WHERE id = ?").run(owner);
  globalThis.fetch = async () => new Response(JSON.stringify({data:[{b64_json:bytes.toString("base64")}]}),{headers:{"content-type":"application/json"}});
  startImageJobs();
  const deadline = Date.now()+3000;
  while (true) {
    const result = db.prepare("SELECT status,error_code FROM relay_image_jobs WHERE id = ?").get(workerJob.id) as any;
    if (!["queued","running","persisting"].includes(result.status)) { assert.equal(result.status,"succeeded",JSON.stringify(result)); break; }
    assert.ok(Date.now()<deadline,"image worker should finish");
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  stopImageJobs();
  console.log("PASS: create/edit/inherit, canvas isolation, image-model QA retry, combined hard stop, production-agent stop, video routing, model QA recovery, non-admin image worker");
} finally {
  globalThis.fetch = originalFetch;
  stopImageJobs();
  https.request = originalRequest;
  stopCinemaManagers();
  db.close();
  await rm(dir,{recursive:true,force:true});
}
