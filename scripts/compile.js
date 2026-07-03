const bytenode = require('bytenode');
const fs = require('fs');
const path = require('path');

const distDir = path.join(__dirname, '..', 'dist-electron');

async function compileFile(filename) {
  const filePath = path.join(distDir, filename);
  const jscPath = filePath.replace('.js', '.jsc');
  
  if (!fs.existsSync(filePath)) {
    console.log(`[Bytenode] Skipping ${filename} (not found)`);
    return;
  }

  console.log(`[Bytenode] Compiling ${filename} -> ${filename.replace('.js', '.jsc')}`);
  
  // Read original source
  const originalSource = fs.readFileSync(filePath, 'utf-8');
  
  // Compile to V8 bytecode
  await bytenode.compileFile({
    filename: filePath,
    output: jscPath,
    compileAsModule: true
  });
  
  // Replace original .js with a thin loader stub
  const loaderStub = `'use strict';\nrequire('bytenode');\nrequire('./${filename.replace('.js', '.jsc')}');\n`;
  fs.writeFileSync(filePath, loaderStub, 'utf-8');
  
  console.log(`[Bytenode] Done: ${filename} (${fs.statSync(jscPath).size} bytes)`);
}

async function main() {
  console.log('[Bytenode] Starting V8 bytecode compilation...');
  console.log('[Bytenode] V8 version:', process.versions.v8);
  console.log('[Bytenode] Electron version:', process.versions.electron);
  
  // Only compile main.js — the core engine with all sensitive logic.
  // preload.js must stay as plain JS because it runs in Electron's
  // sandboxed renderer context where require('bytenode') fails.
  // inject.js also stays plain as it runs in the webview sandbox.
  await compileFile('main.js');
  
  
  console.log('[Bytenode] All compilations complete!');
  process.exit(0);
}

main().catch(err => {
  console.error('[Bytenode] Compilation failed:', err);
  process.exit(1);
});
