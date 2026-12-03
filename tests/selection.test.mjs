import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import ytdl from 'youtube-dl-exec';
import { formatSelector, metadataArgs, downloadArgs, serializeCookies, cookieTarget, failureReason } from '../electron/download-policy.ts';

const run = promisify(execFile), bin = ytdl.constants.YOUTUBE_DL_PATH;
const url = 'https://example.invalid/watch';
const stream = (id, ext, vcodec, acodec) => ({ format_id: id, url: `https://example.invalid/${id}.${ext}`, ext, vcodec, acodec });
const video = stream('137','mp4','avc1','none'), muxed = stream('18','mp4','avc1','aac');
const opus = stream('251','webm','none','opus'), m4a = stream('140','m4a','none','aac');

test('bundled yt-dlp preserves the requested video across every audio fallback', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'all-down-formats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [streams, chosen, expected] of [
    [[video, opus], video, '137+251'], [[video, m4a, opus], video, '137+140'],
    [[muxed, opus], muxed, '18'], [[video], video, '137'], [[muxed, opus], video, null],
    [[muxed, opus], {...video,format_id:'mp4'}, null],
    [[{...video,format_id:'dash:137'}, opus], {...video,format_id:'dash:137'}, 'dash:137+251'],
  ]) {
    const file = path.join(dir,'info.json');
    await writeFile(file, JSON.stringify({ id:'example', title:'fixture', extractor:'test', extractor_key:'test', webpage_url:url, formats:streams }));
    const args = ['--ignore-config','--simulate','--load-info-json',file,'-f',formatSelector(chosen),'--print','%(format_id)s'];
    if (expected) assert.equal((await run(bin,args)).stdout.trim(),expected);
    else await assert.rejects(run(bin,args), /Requested format is not available/i);
  }
});

test('Netscape export preserves host, domain, path, expiry and Secure; invalid targets fail closed', () => {
  const base = { name:'sample', value:'fixture', secure:true, path:'/watch', expirationDate:2000000000.9 };
  const text = serializeCookies([{ ...base,domain:'example.test',hostOnly:true },
    { ...base,domain:'.example.test',hostOnly:false }], 'https://example.test/watch/1');
  assert.deepEqual(text.trimEnd().split('\n').slice(2),[
    'example.test\tFALSE\t/watch\tTRUE\t2000000000\tsample\tfixture',
    '.example.test\tTRUE\t/watch\tTRUE\t2000000000\tsample\tfixture',
  ]);
  assert.equal(cookieTarget('https://example.test:8443/watch/1?q=1'),'https://example.test:8443/watch/1?q=1');
  for (const value of ['unknown','file:///missing']) assert.throws(() => cookieTarget(value));
});

test('both production yt-dlp commands reject an untrusted local certificate', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'all-down-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = https.createServer({
    key:await readFile(new URL('./fixtures/localhost-test.key',import.meta.url)),
    cert:await readFile(new URL('./fixtures/localhost-test.pem',import.meta.url)),
  }, (_,res) => { res.end('unexpected HTTP request'); });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const target = `https://127.0.0.1:${server.address().port}/watch`, cookie = path.join(dir,'cookies.txt');
  await writeFile(cookie,serializeCookies([],target));
  for (const args of [metadataArgs(target,cookie), downloadArgs(target,cookie,'137',path.join(dir,'video.mp4'),dir)]) {
    await assert.rejects(run(bin, ['--proxy','','--retries','0',...args]), e =>
      failureReason(e).startsWith('TLS certificate verification failed.'));
  }
});

test('Bilibili DASH keeps the selected track and the highest-bandwidth audio; malformed data falls back', async () => {
  const { bilibiliInfo, ytInfo } = await import('../electron/metadata.ts');
  const json = JSON.stringify({data:{timelength:90500,dash:{
    video:[{id:80,codecs:'avc1',width:1920,height:1080,frameRate:'60000/1001',baseUrl:'https://example.test/video'}],
    audio:[{bandwidth:100,baseUrl:'https://example.test/a1'},{bandwidth:200,baseUrl:'https://example.test/a2'}],
  }}});
  const info = bilibiliInfo(json,url,'Sample_哔哩哔哩_bilibili',undefined,true);
  assert.equal(info.title,'Sample'); assert.equal(info.duration_string,'1:30'); assert.equal(info.isBilibiliLogin,true);
  assert.equal(info.formats[0].format_id,'bilibili-80-avc1'); assert.equal(info.formats[0].audioUrl,'https://example.test/a2');
  assert.equal(bilibiliInfo('{',url),undefined);
  assert.equal(ytInfo({_type:'playlist',entries:[{id:'p2',url:url+'?p=2'}]},url).episodes[0].url,url+'?p=2');
});
