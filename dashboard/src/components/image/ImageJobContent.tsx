import { useState } from "react";
import type { ImageJob } from "../../types";
import { cancelImageJob, retrySaveImageJob } from "../../lib/api";
import { useImageText } from "../../lib/imageAgents";
import { useLang } from "../../lib/i18n";
import { ResourceCards } from "../chat/MessageBubble";
import { ErrorMsg } from "../common/ui";
export function ImageJobContent({job,onReference,onRegenerate,onRefresh}:{job:ImageJob;onReference?:(path:string,agentId:string,replace:boolean)=>void;onRegenerate?:(job:ImageJob)=>void;onRefresh?:()=>void}) {
  const x=useImageText();const {t}=useLang();const [busy,setBusy]=useState(false);const [error,setError]=useState("");
  const paths=job.output_file_paths??job.outputs?.map(o=>o.file_path)??[];
  const pending=["queued","running","persisting"].includes(job.status);
  return <div className="image-job-content">
    <div className="image-job-status" role="status" aria-live="polite"><strong>{x(job.status)}</strong><span className="sub">{x(job.operation==="edit"?"edit":"generate")} · {job.model}</span></div>
    {pending&&<p className="sub image-running-note">{x("queuedOnly")}</p>}
    {job.status==="unknown"&&<p className="image-warning">{x("unknownHelp")}</p>}
    {job.error_message&&<p className="image-warning" role="alert">{job.error_message}</p>}
    <div className="image-output-grid">{paths.map((path,index)=><div className="image-output" key={path}><ResourceCards paths={[path]}/>{onReference&&<div className="image-inline"><button type="button" className="btn-ghost btn-sm" onClick={()=>onReference(path,job.agent_id,true)} aria-label={`${x("editThis")} ${index+1}`}>{x("editThis")}</button><button type="button" className="btn-quiet btn-sm" onClick={()=>onReference(path,job.agent_id,false)}>{x("useReference")}</button></div>}</div>)}</div>
    <details><summary>{x("details")}</summary><p className="image-prompt-detail">{job.prompt}</p><code>{JSON.stringify(job.options??{})}</code>{(job.reference_file_paths?.length??0)>0&&<><p className="sub">{x("refs")}</p><ResourceCards paths={job.reference_file_paths}/></>}</details>
    <div className="image-inline">{job.status==="queued"&&<button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={async()=>{setBusy(true);setError("");const err=await cancelImageJob(job.id);setBusy(false);if(err)setError(err);else onRefresh?.();}}>{t("common.cancel")}</button>}
      {job.status === "failed" && ["image_partial_output", "image_output_save_failed"].includes(job.error_code ?? "") && <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={async () => {setBusy(true); setError(""); const err = await retrySaveImageJob(job.id); setBusy(false); if (err) setError(err); else onRefresh?.();}}>{x("saveAgain")}</button>}
      {!pending&&job.status!=="cancelled"&&onRegenerate&&<button type="button" className="btn-ghost btn-sm" onClick={()=>{if(window.confirm(x("retryConfirm")))onRegenerate(job);}}>{x("regenerate")}</button>}
    </div><ErrorMsg text={error}/>
  </div>;
}
