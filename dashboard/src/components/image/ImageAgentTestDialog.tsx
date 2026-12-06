import {useEffect,useState} from "react";
import type {ImageJob,OpenAIAgent} from "../../types";
import {fetchImageJob,testImageAgent} from "../../lib/api";
import {newUuid} from "../../lib/uuid";
import {useImageText} from "../../lib/imageAgents";
import {useLang} from "../../lib/i18n";
import {ErrorMsg,Modal} from "../common/ui";
import {ImageJobContent} from "./ImageJobContent";
export function ImageAgentTestDialog({agent,onClose}:{agent:OpenAIAgent;onClose:()=>void}) {
  const x=useImageText(),{t}=useLang();const [prompt,setPrompt]=useState("");const [job,setJob]=useState<ImageJob|null>(null);const [error,setError]=useState("");const [busy,setBusy]=useState(false);const [requestId]=useState(newUuid);
  useEffect(()=>{if(!job||!["queued","running","persisting"].includes(job.status))return;const timer=setInterval(()=>{void fetchImageJob(job.id).then(r=>{if(r.job)setJob(r.job);if(r.error)setError(r.error);});},2500);return()=>clearInterval(timer);},[job?.id,job?.status]);
  return <Modal open onClose={onClose} labelledBy="image-test-title"><h2 id="image-test-title">{x("test")} · {agent.name}</h2><p className="image-warning">{x("testWarning")}</p>{job?<ImageJobContent job={job}/>:<><label htmlFor="image-test-prompt">{x("testPrompt")}</label><textarea id="image-test-prompt" value={prompt} maxLength={16000} rows={3} onChange={e=>setPrompt(e.target.value)}/><button type="button" className="btn" disabled={busy||!prompt.trim()||!agent.image_config?.supports_generations} onClick={async()=>{setBusy(true);const result=await testImageAgent({agent_id:agent.id,client_request_id:requestId,prompt:prompt.trim(),options:{n:1}});setBusy(false);if(result.job)setJob(result.job);if(result.error)setError(result.error);}}>{busy?x("sending"):x("test")}</button></>}<ErrorMsg text={error}/><div className="actions"><button type="button" className="btn-ghost" onClick={onClose}>{t("common.close")}</button></div></Modal>;
}
