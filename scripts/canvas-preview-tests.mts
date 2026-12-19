import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {canvasPreviewImages,canvasPreviewVideos,candidateIndexAfterDeletion,getPreviewNeighborLabel,previewImageGallery,previewVideoGallery,canvasFrameCandidatePreviews,canvasVideoCandidatePreviews,canvasAssetCandidatePreviews,canvasPreviewObjective,getPreviousFrameNodePreview,detectMediaOrientation,parseAspectRatioDimensions,computePreviewStageFrame,computeNodeCandidateProgress,filterDeletedMediaRefs} from '../dashboard/src/components/studio/canvasPreview.js';
import {shouldConfirmObjectiveRegen} from '../dashboard/src/components/studio/MediaObjective.js';
import {clearObjectiveCacheForTests,getCachedObjective,setCachedObjective,subscribeObjective} from '../dashboard/src/components/studio/mediaObjectiveStore.js';
const image=(file_path:string)=>({id:file_path,file_path});
const remaining=[image('before'),image('after'),image('last')] as any[];
assert.equal(candidateIndexAfterDeletion(remaining,1),1,'deleting the middle opens the following image');
assert.equal(candidateIndexAfterDeletion(remaining,3),2,'deleting the last opens the previous image');
assert.equal(candidateIndexAfterDeletion([image('')] as any[],0),-1,'ignore entries without images');
assert.equal(candidateIndexAfterDeletion([],0),-1,'close only after the final image is deleted');
const scenes:any[]=[
 {plan:{id:'S01'},startFrame:{selected:image('start1'),candidates:[image(''),image('candidate1')]},endFrame:{selected:null,candidates:[]},video:{file_path:null,candidates:[image('vid1_a'),image('vid1_b')]}},
 {plan:{id:'S02'},startFrame:{selected:image('start2'),candidates:[]},endFrame:{selected:image('end2'),candidates:[image('candidate2')]},video:{file_path:null,candidates:[]}},
 {plan:{id:'S03'},startFrame:{selected:null,candidates:[]},endFrame:{selected:null,candidates:[]},video:{file_path:'vid3_sel',candidates:[image('vid3_cand')]}},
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
assert.equal(getPreviousFrameNodePreview(items[2],scenes),null);
assert.equal(getPreviousFrameNodePreview(items[2],scenes,[{id:'e0',from:'end_1',to:'start_0'}]),null,'shot 1 start never shows a previous node');
assert.equal(getPreviousFrameNodePreview(items[0],scenes),null,'characters reference has no previous node');
assert.equal(getPreviousFrameNodePreview(items[1],scenes),null,'asset node has no previous node');
const prevForEnd0=getPreviousFrameNodePreview({file_path:'x',type:'image',title:'S01_END',nodeKey:'end_0'},scenes);
assert.deepEqual(prevForEnd0,{nodeKey:'start_0',nodeLabel:'S01_START',file_path:'start1',museName:undefined,isApproved:true});
const prevForStart1=getPreviousFrameNodePreview(items[4],scenes);
assert.deepEqual(prevForStart1,{nodeKey:'end_0',nodeLabel:'S01_END',file_path:null,museName:undefined,isApproved:false});
const customEdgeScenes:any[]=[
 {plan:{id:'S01'},startFrame:{selected:image('s1'),candidates:[]},endFrame:{selected:null,candidates:[image('e1_cand')]}},
 {plan:{id:'S02'},startFrame:{selected:image('s2'),candidates:[]},endFrame:{selected:image('e2'),candidates:[]}},
];
assert.equal(getPreviousFrameNodePreview({file_path:'s2',type:'image',title:'S02_START',nodeKey:'start_1'},customEdgeScenes)?.file_path,'e1_cand','falls back to candidate when previous node is unapproved');
assert.equal(getPreviousFrameNodePreview({file_path:'s2',type:'image',title:'S02_START',nodeKey:'start_1'},customEdgeScenes,[{id:'e1',from:'start_0',to:'start_1'}])?.nodeKey,'start_0','respects custom incoming edge');
assert.equal(getPreviousFrameNodePreview({file_path:'vid1_a',type:'video',title:'S01_VIDEO',nodeKey:'video_0'},scenes),null,'video preview ignores frame comparison');
const videoItems=canvasPreviewVideos(scenes);
assert.deepEqual(videoItems.map(x=>x.file_path),['vid1_a','vid1_b','vid3_sel','vid3_cand']);
const vidCandidates=canvasVideoCandidatePreviews(scenes);
assert.equal(vidCandidates.length,3);
const vidGallery=previewVideoGallery(videoItems,vidCandidates[0]!);
assert.equal(vidGallery.activeKey,'video_0');
assert.equal(vidGallery.imageIndex,0);
assert.equal(vidGallery.imageCount,2);
assert.equal(vidGallery.next?.file_path,'vid1_b','next video advances within same video node');
const vidLastInNode=previewVideoGallery(videoItems,vidGallery.next!);
assert.equal(vidLastInNode.next?.file_path,'vid3_sel','next video skips empty video node and enters next node');
assert.equal(vidLastInNode.next?.isCandidate,false);
assert.equal(previewVideoGallery(videoItems,vidLastInNode.next!).previous?.file_path,'vid1_b','previous video returns to last video of previous node');
assert.equal(vidGallery.previous?.file_path,'vid3_cand','back from first video wraps to final video');
assert.equal(vidGallery.nodes.map(n=>n.key).join(','),'video_0,video_2');
assert.equal(previewVideoGallery(videoItems,{file_path:'img',type:'image',title:'Image'}).items.length,0);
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

// Orientation detection & responsive stage sizing tests
assert.equal(detectMediaOrientation({ width: 1280, height: 720 }), "landscape");
assert.equal(detectMediaOrientation({ width: 720, height: 1280 }), "portrait");
assert.equal(detectMediaOrientation({ width: 1024, height: 1024 }), "square");
assert.equal(detectMediaOrientation({ width: 1050, height: 1000 }), "square");
assert.equal(detectMediaOrientation({ width: 400, height: 500 }), "portrait");
assert.equal(detectMediaOrientation(null), "landscape");
assert.deepEqual(parseAspectRatioDimensions("9:16"), { width: 9, height: 16 });
assert.deepEqual(parseAspectRatioDimensions("16:9"), { width: 16, height: 9 });
assert.equal(parseAspectRatioDimensions("invalid"), null);

const desktopPortrait = computePreviewStageFrame({
  naturalDims: { width: 720, height: 1280 },
  viewportWidth: 1440,
  viewportHeight: 900,
  hasObjective: true,
  hasPrevNodeOpen: false,
  hasSideArrows: true,
  navItemCount: 8,
});
assert.equal(desktopPortrait.orientation, "portrait");
assert.equal(desktopPortrait.sideBySideObjective, true);
assert.equal(desktopPortrait.arrowMode, "outside");
assert.ok(Math.abs(desktopPortrait.width / desktopPortrait.height - 9 / 16) < 0.02, "portrait ratio preserved");
assert.ok((desktopPortrait.dialogWidth ?? 0) < 900, "portrait dialog avoids excessive empty width");

const desktopLandscape = computePreviewStageFrame({
  naturalDims: { width: 1920, height: 1080 },
  viewportWidth: 1440,
  viewportHeight: 900,
  hasObjective: true,
  hasPrevNodeOpen: false,
  hasSideArrows: true,
  navItemCount: 8,
});
assert.equal(desktopLandscape.orientation, "landscape");
assert.equal(desktopLandscape.sideBySideObjective, false);
assert.ok(Math.abs(desktopLandscape.width / desktopLandscape.height - 16 / 9) < 0.02, "landscape ratio preserved");

const desktopSquare = computePreviewStageFrame({
  naturalDims: { width: 1024, height: 1024 },
  viewportWidth: 1440,
  viewportHeight: 900,
  hasObjective: true,
  hasPrevNodeOpen: false,
  hasSideArrows: false,
  navItemCount: 16,
});
assert.equal(desktopSquare.orientation, "square");
assert.equal(desktopSquare.sideBySideObjective, true);
assert.equal(desktopSquare.width, desktopSquare.height, "square dimensions match 1:1");

const mobilePortrait = computePreviewStageFrame({
  naturalDims: { width: 720, height: 1280 },
  viewportWidth: 375,
  viewportHeight: 812,
  hasObjective: true,
  hasPrevNodeOpen: false,
  hasSideArrows: true,
  navItemCount: 14,
});
assert.equal(mobilePortrait.orientation, "portrait");
assert.equal(mobilePortrait.sideBySideObjective, false);
assert.equal(mobilePortrait.arrowMode, "outside");
assert.equal(mobilePortrait.dialogWidth, null);
assert.ok(mobilePortrait.width + 68 <= 359, "mobile portrait stage + flanking arrows fit within 375px viewport");

const mobileLandscape = computePreviewStageFrame({
  naturalDims: { width: 1280, height: 720 },
  viewportWidth: 375,
  viewportHeight: 812,
  hasObjective: true,
  hasPrevNodeOpen: false,
  hasSideArrows: true,
  navItemCount: 14,
});
assert.equal(mobileLandscape.orientation, "landscape");
assert.equal(mobileLandscape.arrowMode, "overlay");
assert.ok(mobileLandscape.width <= 355 && mobileLandscape.width >= 320, "mobile landscape uses full inner width");

// Candidate progress during incremental delivery & deletion
assert.deepEqual(
  computeNodeCandidateProgress({ readyCount: 2, expectedTotal: 4, completedCount: 2 }),
  { ready: 2, total: 4, pending: 2 },
  "initial incremental progress 2/4 with 2 pending",
);
assert.deepEqual(
  computeNodeCandidateProgress({ readyCount: 1, expectedTotal: 4, completedCount: 2 }),
  { ready: 1, total: 3, pending: 2 },
  "deleting 1 candidate while 2 agents remain keeps pending=2 and adjusts total to 1/3",
);
assert.deepEqual(
  computeNodeCandidateProgress({ readyCount: 3, expectedTotal: 4, completedCount: 4 }),
  { ready: 3, total: 3, pending: 0 },
  "when all 4 agents complete after 1 deletion, progress settles at 3/3 with 0 pending",
);
assert.deepEqual(
  computeNodeCandidateProgress({ readyCount: 2, expectedTotal: 0 }),
  { ready: 2, total: 2, pending: 0 },
  "fallback when expectedTotal is omitted",
);

// Deleted candidate path/id filtering
const filteredRefs = filterDeletedMediaRefs(
  [
    { id: "c1", file_path: "/tmp/a.png", file_name: "a.png", mime_type: "image/png" },
    { id: "c2", file_path: "/tmp/b.png", file_name: "b.png", mime_type: "image/png" },
    { id: "c3", file_path: "/tmp/c.png", file_name: "c.png", mime_type: "image/png" },
  ],
  new Set(["c1"]),
  new Set(["/tmp/b.png"]),
);
assert.equal(filteredRefs.length, 1);
assert.equal(filteredRefs[0].id, "c3");

const dir=await mkdtemp(path.join(tmpdir(),'canvas-duration-'));
process.env.RELAY_DB_PATH=path.join(dir,'test.db');
try{
 const {validateParams}=await import('../server/src/relay/validation.js');
 for(const seconds of [4,5,10])assert.equal(validateParams('video',{prompt:'Test',duration_seconds:seconds}).params.duration_seconds,seconds);
 for(const seconds of [3,11,4.5])assert.throws(()=>validateParams('video',{prompt:'Test',duration_seconds:seconds}));
 assert.equal(validateParams('chat',{prompt:'Test',duration_seconds:4}).params.duration_seconds,4);

 // Ingredients non-wrapping gallery & neighbor labels
 const ingScenes:any[]=[
  {plan:{id:'S01'},startFrame:{selected:null,selectedImages:[],candidates:[image('s1_a'),image('s1_b')]},endFrame:{selected:null,candidates:[]},video:{file_path:null,candidates:[]}},
  {plan:{id:'S02'},startFrame:{selected:null,selectedImages:[],candidates:[image('s2_a')]},endFrame:{selected:null,candidates:[]},video:{file_path:null,candidates:[]}},
 ];
 const ingItems=canvasPreviewImages([],ingScenes,[],{isIngredients:true});
 assert.equal(ingItems.length,3);
 const ingFirst=previewImageGallery(ingItems,ingItems[0]!,{wrap:false});
 assert.equal(ingFirst.previous,undefined,'Ingredients first image has no previous (no wrap)');
 assert.equal(ingFirst.next?.file_path,'s1_b');
 assert.equal(getPreviewNeighborLabel(ingFirst.next!,ingItems[0]!),ingItems[1]!.title,'same node shows image name');
 const ingMid=previewImageGallery(ingItems,ingItems[1]!,{wrap:false});
 assert.equal(ingMid.previous?.file_path,'s1_a');
 assert.equal(ingMid.next?.file_path,'s2_a');
 assert.equal(getPreviewNeighborLabel(ingMid.next!,ingItems[1]!),'S02_IMAGES','different node shows full node name');
 const ingLast=previewImageGallery(ingItems,ingItems[2]!,{wrap:false});
 assert.equal(ingLast.next,undefined,'Ingredients last image has no next (no wrap)');
 const ingSingle=previewImageGallery([ingItems[0]!],ingItems[0]!,{wrap:false});
 assert.equal(ingSingle.previous,undefined);
 assert.equal(ingSingle.next,undefined);

 // 6000-char Vietnamese prompt validation
 const viUnit='á';
 assert.equal(validateParams('chat',{prompt:viUnit.repeat(5999)}).params.prompt.length,5999);
 assert.equal(validateParams('chat',{prompt:viUnit.repeat(6000)}).params.prompt.length,6000);
 assert.throws(()=>validateParams('chat',{prompt:viUnit.repeat(6001)}));
 assert.equal(shouldConfirmObjectiveRegen(false),false,'empty objective generates directly without confirmation');
 assert.equal(shouldConfirmObjectiveRegen(true),true,'populated objective requires confirmation before regenerating');

 // Two-way objective sync store: preview <-> branch node, scene & media isolation
 clearObjectiveCacheForTests();
 const branchImgEvents:string[]=[];
 const branchVidEvents:string[]=[];
 const previewOtherSceneEvents:string[]=[];
 const unsubImg=subscribeObjective('proj-1','["image","start","S01"]',(d)=>branchImgEvents.push(d));
 const unsubVid=subscribeObjective('proj-1','["video","video","S01"]',(d)=>branchVidEvents.push(d));
 const unsubOther=subscribeObjective('proj-1','["image","start","S02"]',(d)=>previewOtherSceneEvents.push(d));
 // Preview finishes Gen for S01 image while user switched preview to S02
 setCachedObjective('proj-1','["image","start","S01"]','Mục tiêu ảnh S01');
 assert.deepEqual(branchImgEvents,['Mục tiêu ảnh S01'],'preview Gen updates S01 image box immediately');
 assert.deepEqual(branchVidEvents,[],'S01 video box stays independent');
 assert.deepEqual(previewOtherSceneEvents,[],'switched S02 scene is not polluted');
 // Branch Regenerate updates preview cache
 setCachedObjective('proj-1','["video","video","S01"]','Mục tiêu video S01 v2');
 assert.deepEqual(branchVidEvents,['Mục tiêu video S01 v2']);
 assert.equal(getCachedObjective('proj-1','["video","video","S01"]'),'Mục tiêu video S01 v2');
 unsubImg();unsubVid();unsubOther();
 const {db}=await import('../server/src/db.js');db.close();
 console.log('PASS: incomplete shots, gallery wrap, candidate indices, video exclusion, and 4–10 second relay validation');
}finally{await rm(dir,{recursive:true,force:true});}
