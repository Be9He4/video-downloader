// Run with Electron. Exercise the built app against a loopback site in a disposable profile.
const { app, BrowserWindow, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'all-down-desktop-'));
app.setPath('userData', root);
const downloads = path.join(root, 'downloads');
fs.mkdirSync(downloads);
fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({downloadDirectory:downloads,autoDownloadHighestQuality:true}));
app.commandLine.appendSwitch('no-proxy-server');
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost');

const source = path.join(root,'sample.mp4');
execFileSync(require('ffmpeg-static'), ['-loglevel','error','-f','lavfi','-i','color=s=64x64:d=0.5','-c:v','mpeg4',source]);
const media = fs.readFileSync(source);
let recovered = false, holdMedia = false, delayAnalysis = false, releaseAnalysis;
const playlist = '<script>window.__INITIAL_STATE__={videoData:{pages:[{cid:1,part:"First episode",page:1},{cid:2,part:"Second episode",page:2}]}}</script>';
const video = '<video src="/sample.mp4"></video>';
const html = body => '<!doctype html><html><head><title>Offline sample</title></head><body>'+body+'</body></html>';
const server = http.createServer((req,res) => {
  if (req.url.startsWith('/sample.mp4')) {
    res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':media.length});
    if (holdMedia) { res.write(media.subarray(0,1)); return; }
    res.end(media); return;
  }
  res.setHeader('Content-Type','text/html');
  if (req.url === '/slow' && delayAnalysis) {
    releaseAnalysis=()=>res.end(html(video)); return;
  }
  let body = video;
  if (req.url === '/watch') body = playlist;
  if (req.url === '/watch?p=2' && !recovered) body = 'No media here yet.';
  res.end(html(body));
});

async function until(fn, description, timeout=20000) {
  const end=Date.now()+timeout;
  while (Date.now()<end) { const value=await fn(); if(value) return value; await delay(75); }
  throw Error('Timed out: '+description);
}

async function smoke() {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base = 'http://127.0.0.1:'+server.address().port;
  app.on('web-contents-created', (_,wc)=>wc.on('will-attach-webview', (_event,_prefs,params)=>{ params.src=base+'/home'; }));
  require('../dist-electron/main.js');
  await app.whenReady();
  const win=await until(()=>BrowserWindow.getAllWindows()[0],'window');
  const ui=js=>win.webContents.executeJavaScript(js);
  const guest=await until(()=>webContents.getAllWebContents().find(w=>w.getType()==='webview'),'webview');
  await until(()=>guest.getURL()===base+'/home' && !guest.isLoadingMainFrame(),'initial local page');
  const show = async route => {
    await guest.loadURL(base+route);
    await until(()=>guest.executeJavaScript('Boolean(document.getElementById("vd-floating-button"))'),'download button');
    delayAnalysis = route === '/slow';
    await guest.executeJavaScript('document.getElementById("vd-floating-button").click()');
  };
  const text=()=>ui('document.body.innerText');
  const click=async label=>{
    const found=await ui(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)} || b.getAttribute('aria-label')===${JSON.stringify(label)}); if(!b)return false;b.click();return true})()`);
    assert.ok(found,'expected button '+label);
  };

  await show('/slow');
  await until(()=>releaseAnalysis,'delayed yt-dlp request');
  await click('Close quality dialog');
  delayAnalysis=false; releaseAnalysis();
  await until(()=>!fs.readdirSync(root).some(n=>n.startsWith('site-cookies-')),'analysis complete');
  await delay(150);
  assert.deepEqual(fs.readdirSync(downloads),[]);
  assert.doesNotMatch(await text(),/Download Manager|Download Quality/);

  await show('/watch');
  await until(async()=>(await text()).includes('Download Selected (2)'),'episode selection');
  await click('Download Selected (2)');
  await until(async()=>{ const panel = await text(); return panel.includes('Play File') && panel.includes('Retry'); },'mixed result');
  assert.equal(await ui('document.querySelectorAll("[role=alert]").length'),1);
  assert.equal(fs.readFileSync(path.join(downloads,'First episode.mp4')).length,media.length);
  if(process.env.ALL_DOWN_SMOKE_SCREENSHOT) fs.writeFileSync(process.env.ALL_DOWN_SMOKE_SCREENSHOT,(await win.webContents.capturePage()).toPNG());

  recovered=true;
  holdMedia=true;
  await click('Retry');
  await until(async()=>(await text()).includes('✕'),'retried running task');
  await click('✕');
  await until(async()=>(await text()).toLowerCase().includes('cancelled'),'cancelled row');
  holdMedia=false;
  await click('Retry');
  await until(async()=>(await text()).split('Play File').length===3,'both completed');
  assert.deepEqual(fs.readdirSync(downloads).filter(f=>f.endsWith('.mp4')).sort(),['First episode.mp4','Second episode.mp4']);
  assert.equal(fs.readFileSync(path.join(downloads,'Second episode.mp4')).length,media.length);
  console.log('Desktop smoke passed: closed analysis, mixed batch, retry, cancel, retry, two completed files.');
}
smoke().then(()=>app.exit(0)).catch(err=>{console.error(err);app.exit(1);});
app.on('quit',()=>{ server.closeAllConnections(); server.close(); try {fs.rmSync(root,{recursive:true,force:true});} catch { /* Windows can keep the profile locked until exit. */ } });
