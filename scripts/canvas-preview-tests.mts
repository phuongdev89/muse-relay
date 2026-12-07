import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {canvasPreviewImages,candidateIndexAfterDeletion,previewImageGallery,canvasFrameCandidatePreviews,canvasAssetCandidatePreviews,canvasPreviewObjective} from '../dashboard/src/components/studio/canvasPreview.js';
const image=(file_path:string)=>({id:file_path,file_path});
const remaining=[image('before'),image('after'),image('last')] as any[];
assert.equal(candidateIndexAfterDeletion(remaining,1),1,'deleting the middle opens the following image');
assert.equal(candidateIndexAfterDeletion(remaining,3),2,'deleting the last opens the previous image');
assert.equal(candidateIndexAfterDeletion([image('')] as any[],0),-1,'ignore entries without images');
assert.equal(candidateIndexAfterDeletion([],0),-1,'close only after the final image is deleted');
const scenes:any[]=[
 {plan:{id:'S01'},startFrame:{selected:image('start1'),candidates:[image(''),image('candidate1')]},endFrame:{selected:null,candidates:[]}},
 {plan:{id:'S02'},startFrame:{selected:image('start2'),candidates:[]},endFrame:{selected:image('end2'),candidates:[image('candidate2')]}},
];
const items=canvasPreviewImages([image('reference')],scenes,[{nameVi:'Asset',selected:image('asset'),candidates:[]} as any]);
assert.deepEqual(items.map(x=>x.file_path),['reference','asset','start1','candidate1','start2','end2','candidate2']);
const gallery=previewImageGallery(items,items[2]!);
assert.equal(gallery.next?.file_path,'candidate1','advance within the active node first');
const lastInNode=previewImageGallery(items,gallery.next!);
assert.equal(lastInNode.imageIndex,1);
assert.equal(lastInNode.next?.file_path,'start2','skip the unfinished end node');
assert.equal(previewImageGallery(items,lastInNode.next!).previous?.file_path,'candidate1','back enters the previous node at its last image');
assert.equal(gallery.nodes.find(node=>node.key==='end_1')?.first.file_path,'end2','node selection starts at its first image');
const shared=canvasPreviewImages([image('start1')],scenes);
assert.equal(previewImageGallery(shared,{...shared[0]!,nodeKey:'start_0'}).activeKey,'start_0','resolve shared paths within the clicked node');
assert.equal(gallery.items[(0-1+gallery.items.length)%gallery.items.length]!.file_path,'candidate2','back wraps to final image');
assert.equal(previewImageGallery(items,{file_path:'video',type:'video',title:'Video'}).items.length,0);
const candidates=canvasFrameCandidatePreviews(scenes);
assert.equal(candidates.length,2);
assert.equal(candidates[0]!.candidateIndex,1,'skipping empty files preserves original approval/deletion index');
assert.equal(candidates[1]!.sceneIndex,1);
const fromCandidate=previewImageGallery(items,candidates[0]!);
assert.equal(fromCandidate.activeKey,'start_0');
assert.equal(fromCandidate.previous?.file_path,'start1','opening an unapproved image can go back to an approved image');
assert.equal(fromCandidate.next?.file_path,'start2');
assert.equal(fromCandidate.previous?.isCandidate,false);
assert.equal(previewImageGallery(items,fromCandidate.previous!).next?.isCandidate,true,'crossing into a candidate restores candidate actions');
assert.equal(gallery.nodes.find(node=>node.key==='end_1')?.first.isCandidate,false);
const assets=canvasAssetCandidatePreviews([{nameVi:'Asset',candidates:[image(''),image('asset-option')]} as any]);
assert.equal(assets[0]!.candidateIndex,1);
const current={file_path:'standalone',type:'image' as const,title:'Standalone'};
assert.equal(previewImageGallery([],current).items.length,1);
assert.equal(previewImageGallery(items,current).items.length,items.length+1);
const objectiveScenes = [{
  ...scenes[0],
  plan: {id: "S01", videoPrompt: "Original video"},
  startFrame: {...scenes[0].startFrame, prompt: "  Show the empty room  "},
  endFrame: {...scenes[0].endFrame, prompt: "Show the furnished room"},
  video: {customVideoPrompt: "Follow the character across the room"},
}, {
  ...scenes[1],
  startFrame: {...scenes[1].startFrame, prompt: "Show the outside"},
}];
const candidate = candidates[0]!;
const startObjective = canvasPreviewObjective(candidate, objectiveScenes);
assert.equal(startObjective.prompt, "Show the empty room");
assert.equal(canvasPreviewObjective({...candidate, nodeKey: "start_1"}, objectiveScenes.toReversed()).mediaKey, startObjective.mediaKey);
assert.equal(canvasPreviewObjective({...candidate, file_path: "another-candidate"}, objectiveScenes).mediaKey, startObjective.mediaKey);
assert.notEqual(canvasPreviewObjective({...candidate, nodeKey: "end_0"}, objectiveScenes).mediaKey, startObjective.mediaKey);
assert.equal(canvasPreviewObjective({file_path: "clip", type: "video", title: "Video", nodeKey: "video_0"}, objectiveScenes).prompt, "Follow the character across the room");
assert.equal(canvasPreviewObjective(assets[0]!, objectiveScenes, [{id: "asset", prompt: "Show the prop"} as any]).prompt, "Show the prop");
assert.equal(canvasPreviewObjective(items[0]!, objectiveScenes).prompt, "");
const dir=await mkdtemp(path.join(tmpdir(),'canvas-duration-'));
process.env.RELAY_DB_PATH=path.join(dir,'test.db');
try{
 const {validateParams}=await import('../server/src/relay/validation.js');
 for(const seconds of [4,5,10])assert.equal(validateParams('video',{prompt:'Test',duration_seconds:seconds}).params.duration_seconds,seconds);
 for(const seconds of [3,11,4.5])assert.throws(()=>validateParams('video',{prompt:'Test',duration_seconds:seconds}));
 assert.equal(validateParams('chat',{prompt:'Test',duration_seconds:4}).params.duration_seconds,4);
 const {db}=await import('../server/src/db.js');db.close();
 console.log('PASS: incomplete shots, gallery wrap, candidate indices, video exclusion, and 4–10 second relay validation');
}finally{await rm(dir,{recursive:true,force:true});}
