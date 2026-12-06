import { useState } from "react";
import type { ImageAgentConfig } from "../../types";
import { useImageText } from "../../lib/imageAgents";
import type { ImageLabel } from "../../lib/imageAgents";

export function validateImageConfig(config:ImageAgentConfig):boolean {
  return (config.supports_generations || config.supports_edits) && config.max_input_images>=1 && config.max_input_images<=4 && config.max_input_bytes>0 && config.max_input_bytes<=10485760 && config.timeout_ms>=1000 && config.timeout_ms<=900000 && Object.entries(config.defaults).every(([k,v])=>config.supported_options[k]?.includes(v));
}
export function ImageAgentConfigFields({config,onChange}:{config:ImageAgentConfig;onChange:(v:ImageAgentConfig)=>void}) {
  const x=useImageText();
  const [advanced,setAdvanced]=useState(false);
  const set=(patch:Partial<ImageAgentConfig>)=>onChange({...config,...patch});
  return <div className="image-agent-config">
    <fieldset><legend>{x("capabilities")}</legend><div className="image-inline">
      <label className="image-check"><input type="checkbox" checked={config.supports_generations} onChange={e=>set({supports_generations:e.target.checked})}/>{x("generate")}</label>
      <label className="image-check"><input type="checkbox" checked={config.supports_edits} onChange={e=>set({supports_edits:e.target.checked})}/>{x("edit")}</label>
    </div></fieldset>
    <label>{x("defaults")}</label><div className="image-options-grid">
      {Object.entries(config.supported_options).map(([key,values])=><label key={key}>{x((key in {n:1,size:1,quality:1,output_format:1}?key:"options") as ImageLabel)}<select value={config.defaults[key]??""} onChange={e=>{const d={...config.defaults};if(!e.target.value)delete d[key];else d[key]=key==="n"||key==="output_compression"?Number(e.target.value):e.target.value;set({defaults:d});}}><option value="">{x("defaultValue")}</option>{values.map(v=><option key={v} value={v}>{v}</option>)}</select></label>)}
    </div>
    <button type="button" className="btn-ghost btn-sm" aria-expanded={advanced} onClick={()=>setAdvanced(!advanced)}>{x("advanced")} {advanced?"−":"+"}</button>
    {advanced&&<div className="image-options-grid">
      <label>{x("field")}<select value={config.multipart_image_field} onChange={e=>set({multipart_image_field:e.target.value as "image"|"image[]"})}><option>image[]</option><option>image</option></select></label>
      <label>{x("response")}<select value={config.response_format} onChange={e=>set({response_format:e.target.value as ImageAgentConfig["response_format"]})}><option>auto</option><option>b64_json</option><option>url</option></select></label>
      <label>{x("maxRefs")}<input type="number" min={1} max={4} value={config.max_input_images} onChange={e=>set({max_input_images:Number(e.target.value)})}/></label>
      <label>{x("maxBytes")}<input type="number" min={1} max={10} value={config.max_input_bytes/1048576} onChange={e=>set({max_input_bytes:Number(e.target.value)*1048576})}/></label>
      <label>{x("timeout")}<input type="number" min={1} max={900} value={config.timeout_ms/1000} onChange={e=>set({timeout_ms:Number(e.target.value)*1000})}/></label>
      {Object.entries(config.supported_options).map(([k,values])=><label key={k}>{k} · {x("supported")}<input defaultValue={values.join(", ")} onBlur={e=>{const vals=e.target.value.split(",").map(v=>v.trim()).filter(Boolean).map(v=>k==="n"||k==="output_compression"?Number(v):v);const defaults={...config.defaults};if(!vals.includes(defaults[k]))delete defaults[k];set({supported_options:{...config.supported_options,[k]:vals},defaults});}}/></label>)}
    </div>}
  </div>;
}
