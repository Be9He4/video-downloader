const youtubedl = require('youtube-dl-exec');
youtubedl('https://www.youtube.com/watch?v=aqz-KE-bpKQ', {
  dumpSingleJson: true,
  ignoreConfig: true,
  noWarnings: true,
  preferFreeFormats: true,
  flatPlaylist: true,
  yesPlaylist: true,
  cookies: 'empty-cookies.txt'
}).then(output => {
  console.log('Success!', output.title);
}).catch(err => {
  console.error('Error:', err.message);
  process.exitCode = 1;
});
