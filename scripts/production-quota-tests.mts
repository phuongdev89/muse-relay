import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createRequire} from "node:module";
import {EventEmitter} from "node:events";
const dir=await mkdtemp(path.join(tmpdir(),"production-quota-"));
process.env.RELAY_DB_PATH=path.join(dir,"test.db");
process.env.RELAY_SIGNING_SECRET="test-quota-only";
const {db}=await import("../server/src/db.js");
const {mountTools}=await import("../server/src/tools.js");
const {checkProductionQuotas,hasProductionQuota,PRODUCTION_QUOTA_MAX_AGE_MS}=await import("../server/src/productionQuota.js");
const {cinemaManagerInfo,runCinemaManager,stopCinemaManagers}=await import("../server/src/cinemaManager.js");
const {insertMuseJobSync}=await import("../server/src/gateway.js");
const require=createRequire(path.resolve("server/package.json"));
const app=require("express")();mountTools(app);
const owner=randomUUID(),agent=randomUUID(),recipient=randomUUID();
async function route(method:string,url:string,body:any={},id?:string){
  const handler=app.router.stack.find((l:any)=>l.route?.path===url&&l.route.methods[method]).route.stack.at(-1).handle;
  let code=200,payload:any;
  const events:Array<{event:string;data:any}>=[];
  const res:any=new EventEmitter();
  res.writableEnded=false;res.destroyed=false;
  res.status=(n:number)=>{code=n;return res;};
  res.setHeader=()=>{};
  res.flushHeaders=()=>{};
  res.json=(value:any)=>{payload=value;res.writableEnded=true;return res;};
  res.write=(chunk:string)=>{
    const m=/event:\s*(\S+)\ndata:\s*(.+)\n/.exec(chunk);
    if(m){
      events.push({event:m[1]!,data:JSON.parse(m[2]!)});
      if(m[1]==='started'){res.emit('close');}
    }
    return true;
  };
  res.end=()=>{res.writableEnded=true;};
  await handler({body,params:{id},query:{tool_id:"cinemaflow"},auth:{userId:owner,actorId:owner,role:"admin",displayName:"Owner"}},res);
  return {code,payload,events};
}
const usages=()=> (db.prepare("SELECT count(*) n FROM relay_messages WHERE action='command' AND json_extract(params,'$.command')='usage'").get() as any).n;
function report(payload:any, at=Date.now(), rec=recipient){
  const pending=db.prepare("SELECT id FROM relay_messages WHERE recipient=? AND action='command' AND json_extract(params,'$.command')='usage' AND status IN ('pending','processing') ORDER BY rowid DESC LIMIT 1").get(rec) as any;
  const job=pending??insertMuseJobSync({ownerId:owner,recipient:rec,action:"command",params:{command:"usage",prompt:"/usage"}})!;
  db.prepare("UPDATE relay_messages SET status='done' WHERE id=?").run(job.id);
  db.prepare("INSERT INTO relay_results(id,message_id,owner_id,status,output,created_at) VALUES(?,?,?,'done',?,?)").run(randomUUID(),job.id,owner,JSON.stringify({notes:payload}),new Date(at).toISOString());
}
try{
  db.prepare("INSERT INTO owner_users(id,email,password_hash,display_name) VALUES(?,'quota@test.local','test','Owner')").run(owner);
  db.prepare("INSERT INTO relay_agents_openai(id,owner_id,name,base_url,model,api_key) VALUES(?,?,'Director','https://example.test','test','test')").run(agent,owner);
  db.prepare("INSERT INTO relay_muses(id,owner_id,recipient,name,setup_done,cap_image,cap_video,last_claim_at) VALUES(?,?,?,'Worker',1,1,1,?)").run(randomUUID(),owner,recipient,new Date().toISOString());
  const created=await route('post','/api/tools/projects',{tool_id:'cinemaflow',name:'Manual project',description:'',openai_agent_id:agent,muse_recipients:[recipient],llm_managed:false});
  assert.equal(created.code,201);
  const id=created.payload.project.id;
  const original=cinemaManagerInfo(id)!;
  assert.ok(original.conversation_id&&original.group_id,'manual project creates companion group/conversation');
  assert.equal(original.enabled,0);
  assert.ok(db.prepare('SELECT id FROM relay_conversations WHERE id=?').get(original.conversation_id));
  await route('patch','/api/tools/projects/:id',{llm_managed:true},id);
  assert.equal(cinemaManagerInfo(id)!.enabled,1);
  assert.equal(cinemaManagerInfo(id)!.conversation_id,original.conversation_id,'conversion reuses conversation');
  await route('patch','/api/tools/projects/:id',{llm_managed:false},id);
  for (const duration_seconds of [3,11]) {
    const invalid=await route('post','/api/tools/projects/:id/generate',{kind:'video',prompt:'Test',aspect_ratio:'9:16',duration_seconds},id);
    assert.equal(invalid.code,400);
  }
  const fourSeconds=await route('post','/api/tools/projects/:id/generate',{kind:'video',prompt:'Test',aspect_ratio:'9:16',duration_seconds:4,stream:true},id);
  assert.equal(fourSeconds.code,200,'4s video starts immediately without blocking on pending quota check');
  assert.equal(fourSeconds.events.find(e=>e.event==='started')?.data?.jobs?.length,1);
  const manual=await route('post','/api/tools/projects/:id/generate',{kind:'image',prompt:'Test scene',aspect_ratio:'9:16',count:1,stream:true},id);
  assert.equal(manual.code,200,'manual image starts immediately while quota refreshes in background');
  assert.equal(manual.events.find(e=>e.event==='started')?.data?.jobs?.length,1);
  const muse=db.prepare('SELECT * FROM relay_muses WHERE recipient=?').get(recipient) as any;
  assert.equal(usages(),1);
  assert.equal(checkProductionQuotas(owner,[muse]).size,0);
  assert.equal(usages(),1,'pending quota request is deduplicated');
  report({weekly_remaining_percent:0,additional_tokens_remaining:0});
  assert.equal(hasProductionQuota(checkProductionQuotas(owner,[muse]).get(recipient)),false);
  const exhausted=await route('post','/api/tools/projects/:id/generate',{kind:'image',prompt:'Test scene',aspect_ratio:'9:16'},id);
  assert.equal(exhausted.payload.error,'agent_quota_exhausted');
  // x10 dispatch must preserve full count=10 even when 9/10 muses have stale/used reports
  const fleetRecipients=[recipient,...Array.from({length:9},()=>randomUUID())];
  for (let i=1;i<fleetRecipients.length;i++) {
    db.prepare("INSERT INTO relay_muses(id,owner_id,recipient,name,setup_done,cap_image,cap_video,last_claim_at) VALUES(?,?,?,?,1,1,1,?)").run(randomUUID(),owner,fleetRecipients[i],`Worker-${i+1}`,new Date().toISOString());
    const prior=insertMuseJobSync({ownerId:owner,recipient:fleetRecipients[i]!,action:'image',params:{prompt:'Prior'}})!;
    db.prepare("UPDATE relay_messages SET status='done',completed_at=? WHERE id=?").run(new Date(Date.now()+10).toISOString(),prior.id);
  }
  report({weekly_remaining_percent:50,additional_tokens_remaining:0},Date.now(),recipient);
  const fleetProj=await route('post','/api/tools/projects',{tool_id:'cinemaflow',name:'Fleet x10',description:'',openai_agent_id:agent,muse_recipients:fleetRecipients,llm_managed:false});
  assert.equal(fleetProj.code,201);
  const x10=await route('post','/api/tools/projects/:id/generate',{kind:'image',prompt:'Batch 10',aspect_ratio:'9:16',count:10,stream:true},fleetProj.payload.project.id);
  assert.equal(x10.code,200);
  assert.equal(x10.events.find(e=>e.event==='started')?.data?.jobs?.length,10,'x10 dispatches all 10 jobs instead of clamping to fresh-quota count');
  report({weekly_remaining_percent:0,additional_tokens_remaining:'2M'});
  assert.equal(hasProductionQuota(checkProductionQuotas(owner,[muse]).get(recipient)),true,'additional quota alone authorizes work');
  report({weekly_remaining_percent:10,additional_tokens_remaining:0});
  assert.equal(hasProductionQuota(checkProductionQuotas(owner,[muse]).get(recipient)),true,'free quota alone authorizes work');
  db.prepare("UPDATE relay_results SET created_at=?").run(new Date(Date.now()-PRODUCTION_QUOTA_MAX_AGE_MS-1000).toISOString());
  assert.equal(checkProductionQuotas(owner,[muse]).size,0,'stale positive report never authorizes work');
  const freshRequestCount=usages();
  checkProductionQuotas(owner,[muse]);
  assert.equal(usages(),freshRequestCount);
  report({weekly_remaining_percent:80});
  assert.equal(hasProductionQuota(checkProductionQuotas(owner,[muse]).get(recipient)),true);
  const used=insertMuseJobSync({ownerId:owner,recipient,action:'image',params:{prompt:'Prior work'}})!;
  db.prepare("UPDATE relay_messages SET status='done',completed_at=? WHERE id=?").run(new Date(Date.now()+10).toISOString(),used.id);
  assert.equal(checkProductionQuotas(owner,[muse]).size,0,'new work invalidates previous positive quota');
  report({unexpected:'invalid'});
  assert.equal(checkProductionQuotas(owner,[muse]).size,0,'malformed latest report cannot fall back to old positive report');
  report({weekly_remaining_percent:0,additional_tokens_remaining:0});
  const scene={plan:{videoPrompt:'Scene',durationSeconds:8},startFrame:{prompt:'Scene',selected:null},endFrame:{prompt:'End',selected:null},video:{}};
  db.prepare('UPDATE relay_tool_projects SET state_json=? WHERE id=?').run(JSON.stringify({storyboard:{topic:'Quota'},scenes:[scene]}),id);
  db.prepare("UPDATE relay_cinema_managers SET enabled=1,status='running' WHERE project_id=?").run(id);
  await runCinemaManager(cinemaManagerInfo(id)!);
  assert.equal(Object.keys(JSON.parse(cinemaManagerInfo(id)!.progress_json).jobs).length,0,'automatic production cannot dispatch exhausted agent');
  db.prepare("UPDATE relay_messages SET status='done',completed_at=? WHERE action='chat'").run(new Date().toISOString());
  report({weekly_remaining_percent:20});
  await runCinemaManager(cinemaManagerInfo(id)!);
  const jobs=JSON.parse(cinemaManagerInfo(id)!.progress_json).jobs;
  assert.ok(Object.values(jobs).some((j:any)=>j.recipient===recipient),'automatic production resumes only after positive quota');
  console.log('PASS: manual companion chat/conversion, manual+automatic quota gates, free/additional, stale/missing/invalid reports, usage deduplication and recheck after work');
}finally{
  db.prepare("UPDATE relay_cinema_managers SET status='paused'").run();
  stopCinemaManagers();
  // Drain asynchronous workspace writes before closing the isolated database.
  await new Promise(resolve=>setTimeout(resolve,30));
  db.close();await rm(dir,{recursive:true,force:true});
}
