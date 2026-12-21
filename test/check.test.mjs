import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir, node, root } from './helpers.mjs';

test('dashboard check accepts clean files, recurses, and reports file:line for forbidden controls', t => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'ok.html'), '<div class="selectable">Custom dropdown</div>');
  fs.writeFileSync(path.join(dir, 'ignored.txt'), '<select>');
  let result = node(['scripts/check.mjs', dir]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^OK:.*\r?\n$/);
  for (const [name, content, line] of [
    ['bad.html', '<div>\n<select>', 2],
    ['bad.js', "// comment\ndocument.createElement('datalist')", 2],
    ['bad.SVG', '<g>\n<SeLeCt>\n<DATALIST>', 2],
    ['bad.mjs', 'document.CREATEELEMENT( "SeLeCt" )', 1],
    ['bad.htm', '<DaTaLiSt>', 1],
    ['bad.css', '/* <select> */', 1],
    ['multiline.js', "document.createElement(\n'datalist'\n)", 1]
  ]) {
    const file = path.join(dir, 'nested', name);
    fs.writeFileSync(file, content);
    result = node(['scripts/check.mjs', dir]);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`${file}:${line}:`), result.stderr);
    fs.unlinkSync(file);
  }
});

test('widget compiler script and compile-only stub exist', () => {
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'build-widget.ps1')));
  assert.match(fs.readFileSync(path.join(root, 'widget', 'Program.cs'), 'utf8'), /static void Main\(\)/);
});
