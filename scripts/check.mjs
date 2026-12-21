import fs from 'node:fs';
import path from 'node:path';

const extensions = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.svg']);
const forbidden = /<(?:select|datalist)\b|\bcreateElement\s*\(\s*(['"])(?:select|datalist)\1\s*\)/gi;
// The dashboard builds its DOM from text nodes only; HTML-string sinks would reopen injection through model names etc.
const htmlSink = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/g;
const scripts = new Set(['.js', '.mjs']);
let failed = false;
function scan(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) scan(file);
    else if (entry.isFile() && extensions.has(path.extname(file).toLowerCase())) {
      const contents = fs.readFileSync(file, 'utf8');
      for (const match of contents.matchAll(forbidden)) {
        const line = contents.slice(0, match.index).split('\n').length;
        console.error(`${file}:${line}: native dropdown forbidden`);
        failed = true;
      }
      if (scripts.has(path.extname(file).toLowerCase())) for (const match of contents.matchAll(htmlSink)) {
        const line = contents.slice(0, match.index).split('\n').length;
        console.error(`${file}:${line}: ${match[0]} forbidden; build DOM with textContent and createElement`);
        failed = true;
      }
    }
  }
}
scan(process.argv[2] ?? 'dashboard');
if (failed) process.exitCode = 1;
else console.log('OK: no native dropdowns or HTML-string sinks');
