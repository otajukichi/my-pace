import test from 'node:test';
import assert from 'node:assert/strict';
import {validateSyncStatus,syncPresentation,syncPhaseLabel} from '../lib/running-sync.js';
export const sample=()=>({schema:1,kind:'running-sync-status',updatedAt:Date.UTC(2026,10,18),status:'WATCHING',enabled:true,phase:'watch',sources:7,importedSources:4,pendingSources:3,nextRunAt:null,waitReason:null,lastSuccessfulUpdate:null,catalogHash:'a'.repeat(64),budget:{limitMinutes:90,usedMinutes:23.76,reserveMinutes:6,requestLimit:19800,requests:1302},errorCode:null});
test('status accepts summaries and rejects coordinates, arbitrary strings, missing fields and invalid numbers',()=>{
 const s=sample();assert.deepEqual(validateSyncStatus(s),s);
 for(const bad of [{...s,latitude:35},{...s,errorCode:'private@example.com'},{...s,sources:-1},{...s,budget:{...s.budget,token:'secret'}},{...s,nextRunAt:NaN}])assert.throws(()=>validateSyncStatus(bad));
 assert.equal(validateSyncStatus({schema:1,kind:'running-sync-status',available:false}),null);
});
test('budget wait shows a resume date and keeps records, but an overdue heartbeat never claims healthy sync',()=>{
 const s={...sample(),status:'BUDGET_WAIT',waitReason:'EXECUTION_BUDGET',nextRunAt:Date.UTC(2026,10,19)};
 let v=syncPresentation(s,{now:s.updatedAt+8*3600000});assert.equal(v.label,'上限回復待ち');assert.match(v.detail,/11\/19/);assert.match(v.detail,/自動再開予定/);assert.match(v.detail,/そのまま/);
 v=syncPresentation(s,{now:s.nextRunAt+16*60000});assert.match(v.label,/届いていません/);
 assert.match(syncPresentation(sample(),{now:s.updatedAt+16*60000}).label,/届いていません/);
});
test('ready, missing status, connection failure, refresh failure and stopped states remain distinct',()=>{
 const s=sample(),opts={now:s.updatedAt};
 assert.match(syncPresentation({...s,status:'READY',enabled:false},opts).label,/開始待ち/);
 assert.match(syncPresentation(null,opts).label,/未接続/);
 assert.match(syncPresentation(s,{...opts,error:'offline'}).label,/確認できません/);
 assert.match(syncPresentation(s,{...opts,refreshError:'failed'}).detail,/前回/);
 assert.match(syncPresentation({...s,status:'STOPPED',enabled:false},opts).label,/停止中/);
 assert.match(syncPresentation({...s,status:'OWNER_PRIVATE_REQUIRED',enabled:false,errorCode:'OWNER_PRIVATE_REQUIRED'},opts).label,/確認が必要/);
});
test('an unexpected stopped worker is not presented as budget waiting or a stale enabled monitor',()=>{
 const s={...sample(),status:'UNEXPECTED_ERROR',enabled:false,errorCode:'UNEXPECTED_ERROR',importedSources:7,pendingSources:0,budget:{...sample().budget,usedMinutes:79.3}};
 const view=syncPresentation(s,{now:s.updatedAt+3*86400000});
 assert.match(view.label,/エラーで停止/);assert.match(view.detail,/自動再開待ちではありません/);
 assert.match(view.detail,/7\/7件反映/);assert.match(view.detail,/そのまま利用/);
 assert.doesNotMatch(view.label,/上限回復待ち|届いていません/);
});

test('timestamp failures explain the missing recording date without claiming quota recovery or automatic repair',()=>{
 const s={...sample(),enabled:false,status:'CSV_UTC_TIME_REQUIRED',errorCode:'CSV_UTC_TIME_REQUIRED'};
 let view=syncPresentation(s,{now:s.updatedAt+86400000});
 assert.match(view.label,/記録日時/);assert.match(view.detail,/ファイル名/);assert.match(view.detail,/更新前に再開しても同じ箇所/);
 assert.doesNotMatch(view.label,/上限回復待ち|届いていません/);
 view=syncPresentation({...s,status:'CSV_START_TIME_REQUIRED',errorCode:'CSV_START_TIME_REQUIRED'});
 assert.match(view.label,/開始日時を特定できません/);assert.match(view.detail,/自動取り込みを停止/);assert.match(view.detail,/表示済みの記録はそのまま/);
});

test('trigger retry and a stopped scheduler have distinct, truthful recovery instructions',()=>{
 const s={...sample(),status:'TRIGGER_RETRYABLE',errorCode:'TRIGGER_RETRYABLE'}, opts={now:s.updatedAt};
 assert.equal(validateSyncStatus(s),s);
 let view=syncPresentation(s,opts);
 assert.equal(view.tone,'waiting');assert.match(view.detail,/既存の約5分間隔/);
 view=syncPresentation({...s,nextRunAt:s.updatedAt+3600000},opts);
 assert.match(view.detail,/CSV処理は上限回復待ち/);
 view=syncPresentation({...s,status:'TRIGGER_ERROR',enabled:false},opts);
 assert.equal(view.tone,'warning');assert.match(view.detail,/startMyPaceRunningProduction/);
 assert.doesNotMatch(view.detail,/自動実行で再試行/);
 assert.match(syncPresentation(s,{now:s.updatedAt+16*60000}).label,/届いていません/);
});

test('optional import progress accepts old workers without inventing counts and rejects inconsistent or private data',()=>{
 const old=sample();assert.equal(validateSyncStatus(old),old);assert.equal(Object.hasOwn(old,'progress'),false);
 const missing={...old,progress:null};assert.equal(validateSyncStatus(missing),missing);
 const current={...old,progress:{normalizedSources:2,batchSources:3}};assert.equal(validateSyncStatus(current),current);
 // A completed inventory scan can find removed batch members before replanning.
 assert.doesNotThrow(()=>validateSyncStatus({...current,pendingSources:2}));
 for(const progress of [undefined,{},[],{normalizedSources:4,batchSources:3},{normalizedSources:-1,batchSources:3},
  {normalizedSources:1.5,batchSources:3},{normalizedSources:2,batchSources:NaN},{normalizedSources:2,batchSources:3,filename:'private.csv'}]){
   assert.throws(()=>validateSyncStatus({...old,progress}),/SYNC_STATUS_INVALID/);
 }
});

test('processing phases explain the remaining work even when all CSV conversion has completed',()=>{
 const s={...sample(),status:'PROCESSING',progress:{normalizedSources:3,batchSources:3}},opts={now:s.updatedAt};
 const stages={normalize:'CSVの読み取り・変換',objects:'地図・集計の作成',confirm:'反映前の確認',publish:'表示データへの反映'};
 for(const [phase,label]of Object.entries(stages)){
  const view=syncPresentation({...s,phase},opts);assert.equal(syncPhaseLabel({...s,phase}),label);
  assert.equal(view.label,label+'中');assert.equal(view.tone,'active');
  assert.match(view.detail,/反映待ち 3件/);assert.match(view.detail,/今回は3件/);
  assert.doesNotMatch(view.label,/完了|更新確認済み/);
 }
 const one={...s,phase:'objects',pendingSources:1,progress:{normalizedSources:1,batchSources:1}};
 assert.match(syncPresentation(one,opts).detail,/今回は1件/);
 const legacy={...sample(),status:'PROCESSING',phase:'watch'};
 assert.equal(syncPhaseLabel(legacy),null);assert.match(syncPresentation(legacy,opts).label,/準備中/);
 assert.doesNotMatch(syncPresentation(legacy,opts).detail,/今回は0件|変換済み 0件/);
});
