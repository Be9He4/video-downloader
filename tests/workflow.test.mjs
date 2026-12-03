import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { EpisodeQueue, AnalysisIntent } from '../src/download-workflow.ts';
const fmt = {format_id:'18',resolution:'640x360',vcodec:'avc1'};
test('closing the dialog abandons a late result; a new click can still submit', async () => {
  const intent = new AnalysisIntent(); let count = 0;
  const click = async () => { const current = intent.begin(); await tick(); if (current()) count++; };
  const pending = click(); intent.cancel(); await pending; assert.equal(count,0);
  await click(); assert.equal(count,1);
});
test('mixed batch: every episode stays visible; retries resolve only that episode with a new task id', async () => {
  const queue = new EpisodeQueue(), rows = new Map(), calls = [], downloads = [];
  const write = (row, old) => { if (old) rows.delete(old); rows.set(row.id,row); };
  let active = 0, peak = 0, recover = false;
  const api = {
    async getVideoInfo(url, data, page) {
      assert.equal(data,null); assert.equal(page,undefined);
      calls.push(url); peak = Math.max(peak,++active); await tick(); active--;
      if (url === 'resolve' && !recover) return {success:false,error:'Episode unavailable'};
      return {success:true,data:{title:url,formats:url === 'empty' ? [] : [fmt]}};
    },
    async downloadVideo(info, _, id) {
      if (info.title === 'setup') throw new Error('Queue unavailable');
      if (info.title === 'reject') return {success:false,error:'Setup rejected'};
      downloads.push(info.title); write({id,title:info.title,status:'queued'});
      return {success:true,taskId:id};
    },
  };
  for (const title of ['ok','resolve','empty','setup','reject','ok2']) queue.submit({id:title,title,url:title},api,write);
  assert.equal(rows.size,6); assert.ok([...rows.values()].every(r=>r.status === 'resolving'));
  const finish = async () => { for (let n=0;n<10;n++) await tick(); };
  await finish(); assert.equal(peak,4);
  const byTitle = title => [...rows.values()].find(r => r.title === title);
  assert.equal(byTitle('empty').error,'No video formats found');
  assert.equal(byTitle('setup').error,'Queue unavailable'); assert.equal(byTitle('reject').error,'Setup rejected');
  const old = byTitle('resolve').id; assert.equal(byTitle('resolve').error,'Episode unavailable');
  assert.ok(queue.retry(old,api,write)); assert.equal(queue.retry(old,api,write),false);
  await finish(); assert.equal(byTitle('resolve').status,'error');
  recover=true; queue.retry(byTitle('resolve').id,api,write); await finish();
  assert.equal(rows.size,6); assert.equal(byTitle('resolve').status,'queued'); assert.ok(!rows.has(old));
  assert.deepEqual(downloads,['ok','ok2','resolve']); assert.equal(calls.filter(u => u==='resolve').length,3);
});
