// Shared by the authenticated API and UI. Only operational summaries are allowed.
export function validateSyncStatus(value) {
  const fail = () => { throw Error('SYNC_STATUS_INVALID'); };
  const keys = ['schema','kind','updatedAt','status','enabled','phase','sources','importedSources','pendingSources','nextRunAt','waitReason','lastSuccessfulUpdate','catalogHash','budget','errorCode'];
  const record = (x, fields) => x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === fields.length && fields.every(k => Object.hasOwn(x,k));
  if (record(value,['schema','kind','available']) && value.schema === 1 && value.kind === 'running-sync-status' && value.available === false) return null;
  const hasProgress = value && Object.hasOwn(value,'progress');
  if (!record(value,hasProgress?[...keys,'progress']:keys) || value.schema !== 1 || value.kind !== 'running-sync-status') fail();
  const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 1e9;
  const time = x => x === null || Number.isSafeInteger(x) && x > 0 && x < 1e14;
  const code = x => x === null || typeof x === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(x);
  if (!time(value.updatedAt) || value.updatedAt === null || !time(value.nextRunAt) || !time(value.lastSuccessfulUpdate)
    || !code(value.status) || value.status === null || !code(value.errorCode) || !code(value.waitReason)
    || typeof value.enabled !== 'boolean' || !['sources','importedSources','pendingSources'].every(k=>count(value[k]))
    || !(value.phase === null || typeof value.phase === 'string' && /^[a-z]{1,32}$/.test(value.phase))
    || !(value.catalogHash === null || typeof value.catalogHash === 'string' && /^[a-f0-9]{64}$/.test(value.catalogHash))) fail();
  const b=value.budget;
  if (!record(b,['limitMinutes','usedMinutes','reserveMinutes','requestLimit','requests'])
    || !['limitMinutes','usedMinutes','reserveMinutes'].every(k=>Number.isFinite(b[k])&&b[k]>=0&&b[k]<=10000)
    || !count(b.requestLimit)||!count(b.requests)) fail();
  if(hasProgress&&value.progress!==null){
    const p=value.progress;
    if(!record(p,['normalizedSources','batchSources'])||!count(p.normalizedSources)||!count(p.batchSources)
      ||p.normalizedSources>value.pendingSources)fail();
  }
  return value;
}
export function syncTime(value) {
  return value ? new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(value) : 'まだありません';
}
export function syncPhaseLabel(value) {
  if(!value)return null;
  if(['SETTLING','INPUT_CHANGED_RETRY'].includes(value.status))return 'CSVの追加・変更の確認';
  return {normalize:'CSVの読み取り・変換',objects:'地図・集計の作成',confirm:'反映前の確認',publish:'表示データへの反映',scan:'CSV一覧の確認'}[value.phase]||null;
}
export function syncPresentation(value,{now=Date.now(),error='',refreshError='',refreshing=false}={}) {
  const keep='表示済みの記録はそのまま利用できます。';
  if(error)return {tone:'warning',label:'更新状況を確認できません',detail:'通信が戻ったら再確認します。'+keep};
  if(!value)return {tone:'neutral',label:'自動取り込みの状態は未接続',detail:'Apps Scriptの更新後、開始すると状態が届きます。'+keep};
  const s=value, progress=`CSV ${s.importedSources}/${s.sources}件反映・反映待ち ${s.pendingSources}件`;
  const delayed=s.enabled&&now>(['BUDGET_WAIT','TRIGGER_RETRYABLE'].includes(s.status)&&s.nextRunAt?s.nextRunAt:s.updatedAt)+15*60000;
  if(delayed)return {tone:'warning',label:'自動更新の状態が届いていません',detail:`最終通知 ${syncTime(s.updatedAt)}。Apps Scriptの実行履歴を確認してください。${keep}`};
  if(s.status==='BUDGET_WAIT')return {tone:'waiting',label:'上限回復待ち',detail:`${progress}。${s.waitReason==='REQUEST_BUDGET'?'通信回数':'実行時間'}の内部予算に達したため待機中。${syncTime(s.nextRunAt)}ごろ自動再開予定（日本時間）。${keep}`};
  if(refreshError)return {tone:'warning',label:'新しい表示データを読み込めません',detail:'前回読み込んだ記録を表示しています。再確認から読み込み直せます。'};
  if(refreshing)return {tone:'active',label:'表示データを更新中',detail:keep};
  if(s.status==='READY')return {tone:'neutral',label:'取り込み準備完了・開始待ち',detail:`${progress}。Apps Scriptで startMyPaceRunningProduction を実行すると取り込みを開始します。`};
  if(['STOPPED','ROLLED_BACK','ALREADY_STARTED'].includes(s.status)&&!s.enabled)return {tone:'neutral',label:s.status==='ROLLED_BACK'?'初期表示に戻しました':'自動取り込みを停止中',detail:keep};
  if(['WATCHING','UPDATED'].includes(s.status))return {tone:'ok',label:s.pendingSources?'取り込みを継続中':'更新確認済み',detail:`${progress}。新しいCSVを約5分ごとに確認します。`};
  if(['PROCESSING','PREPARING','SETTLING','INPUT_CHANGED_RETRY'].includes(s.status))return {tone:'active',label:s.status==='PREPARING'?'取り込みを準備中':syncPhaseLabel(s)?`${syncPhaseLabel(s)}中`:'取り込み・表示データを準備中',detail:`${progress}。${s.progress?.batchSources?`今回は${s.progress.batchSources}件をまとめて処理し`:'最大3件ずつまとめて処理し'}、そのまとまり全体の地図・集計が揃ってから反映します。${keep}`};
  if(['DRIVE_RETRYABLE','DRIVE_TRANSPORT_ERROR'].includes(s.status))return {tone:'waiting',label:'Googleへの接続を再試行待ち',detail:'次の自動実行で再試行します。'+keep};
  if(s.status==='TRIGGER_RETRYABLE'&&s.enabled)return {tone:'waiting',label:'自動監視の予約を再試行待ち',detail:`Googleの実行予約を確認・変更する処理でエラーが発生しました。既存の約5分間隔の自動実行で再試行します。${s.nextRunAt&&s.nextRunAt>now?`CSV処理は上限回復待ちのため、${syncTime(s.nextRunAt)}ごろまで待機します。`:''}${keep}`};
  if(s.status==='TRIGGER_ERROR')return {tone:'warning',label:'自動監視の予約を確認してください',detail:`実行予約を確認・変更できず、自動取り込みを停止しました。Apps Scriptのレポートを確認し、startMyPaceRunningProduction で再開してください。${keep}`};
  if(s.status==='CSV_UTC_TIME_REQUIRED')return {tone:'warning',label:'CSVの記録日時を読み取れません',detail:`${progress}。CSVの時刻形式に対応できず、自動取り込みが停止しています。経過秒で記録されたPhysics ToolboxのCSVは、ファイル名の日時を補う処理への更新が必要です。更新前に再開しても同じ箇所で止まります。${keep}`};
  if(s.status==='CSV_START_TIME_REQUIRED')return {tone:'warning',label:'CSVの開始日時を特定できません',detail:`${progress}。CSVの経過時間を日時に変換する手掛かりがなく、自動取り込みを停止しました。Physics ToolboxのマルチレコードCSVでは、元の multi_数字.csv という名前を保ってください。Driveへの保存日時で記録日を置き換えることはしません。${keep}`};
  if(['CSV_MIXED_TIME_FORMAT','CSV_RELATIVE_TIME_INVALID','CSV_TIME_ORIGIN_CHANGED'].includes(s.status))return {tone:'warning',label:'CSVの時刻データを確認してください',detail:`${progress}。時刻形式の混在、経過時間の異常、または変換途中の開始日時の変更を検出し、自動取り込みを停止しました（${s.status}）。${keep}`};
  if(s.status==='UNEXPECTED_ERROR'&&!s.enabled)return {tone:'warning',label:'自動取り込みがエラーで停止しています',detail:`${progress}。${syncTime(s.updatedAt)}に予期しないエラーで停止しました。自動再開待ちではありません。Apps Scriptのレポートで原因の確認が必要です（UNEXPECTED_ERROR）。${keep}`};
  return {tone:'warning',label:'取り込みの確認が必要です',detail:`Apps Scriptのレポートを確認してください（${s.errorCode||s.status}）。${keep}`};
}
