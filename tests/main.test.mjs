import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { runInThisContext } from 'node:vm';
import { promisify } from 'node:util';

test('main IPC keeps DOM and media in their page generation; background episodes cannot borrow either', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),'all-down-main-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const ipc = {}, events = {}, net = {}, observed = [], progress = [];
  const app = Object.assign(new EventEmitter(),{
    getPath: () => root, commandLine:{appendSwitch(){}}, whenReady:async()=>{},
  });
  const electron = {
    app, nativeTheme:{}, ipcMain:{on:(key,fn)=>events[key]=fn, handle:(key,fn)=>ipc[key]=fn},
    session:{defaultSession:{cookies:{get: async q => { observed.push(q.url); return []; }},
      webRequest:Object.fromEntries(['onBeforeRequest','onResponseStarted','onCompleted','onErrorOccurred'].map(k=>[k, fn=>{ net[k]=fn; }]))}},
    BrowserWindow:class extends EventEmitter {
      webContents={send:(...args)=>progress.push(args)}; loadFile(){} loadURL(){}
    },
  };
  let rejection = 'Unsupported URL', finish;
  const fakeExec = ()=>{};
  fakeExec[promisify.custom] = async () => { throw Error(rejection); };
  const fakeSpawn = () => { const child = new EventEmitter(); child.stderr = new EventEmitter();
    finish = () => child.emit('close',0); return child; };
  const file = path.resolve('dist-electron/main.js'), load = createRequire(file);
  const entry = runInThisContext('(function(require,module,exports,__dirname){'+await readFile(file,'utf8')+'\n})');
  entry(name=> name==='electron' ? electron : name==='node:child_process' ? {execFile:fakeExec,spawn:fakeSpawn} : load(name),
    {exports:{}},{},path.dirname(file));
  await Promise.resolve();
  const a='https://videos.example/watch?p=1', b='https://videos.example/watch?p=2', media='https://cdn.example/episode-A.mp4';
  const view=Object.assign(new EventEmitter(),{id:9,getType:()=>'webview',mainFrame:{},setWindowOpenHandler(){}});
  app.emit('web-contents-created',{},view);
  function click(url) {
    events['trigger-download-menu']({sender:view,senderFrame:view.mainFrame},url);
    return progress.at(-1)[1];
  }
  const request={id:101,webContentsId:view.id,frame:{top:{url:a}},resourceType:'media',url:media};
  view.emit('did-navigate',{},a);
  net.onBeforeRequest(request,()=>{}); net.onResponseStarted(request);
  const pageA=click(a), resolve=ipc['get-video-info'];
  const current=await resolve({},a,null,pageA);
  assert.equal(current.data.formats[0].url,media);
  assert.deepEqual(await resolve({},b,null),{success:false,error:'Unsupported URL'});
  assert.deepEqual(observed,[a,b]);
  const before=observed.length;
  assert.equal((await resolve({},'not a URL',null)).success,false); assert.equal(observed.length,before);
  rejection='SSL: CERTIFICATE_VERIFY_FAILED';
  assert.match((await resolve({},a,{videos:[media]},pageA)).error,/TLS certificate/);
  rejection='Unsupported URL';
  view.emit('did-navigate-in-page',{},b,true);
  net.onResponseStarted(request); net.onCompleted(request);
  const pageB=click(b);
  assert.equal((await resolve({},b,null,pageB)).success,false);
  assert.equal((await resolve({},a,{videos:[media]},pageA)).success,false);
  view.emit('did-navigate',{},a);
  assert.equal((await resolve({},a,null,pageA)).success,false); // same URL, different document
  const cookieCalls=observed.length;
  const result=await ipc['download-video']({},current.data,'generic-video-0');
  assert.ok(result.taskId); finish();
  assert.equal(progress.at(-1)[1].status,'completed'); assert.equal(observed.length,cookieCalls);
  assert.deepEqual(await readdir(root),[]);
  view.emit('destroyed');
});
