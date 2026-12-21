import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir, node, root } from './helpers.mjs';

test('check fails on HTML-string sinks in scripts with file:line, and ignores them in other file types', t => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'public'));
  for (const [name, content, line] of [
    ['inner.js', 'const a = 1;\nel.innerHTML = value;', 2],
    ['outer.js', 'x.outerHTML = y;', 1],
    ['adjacent.mjs', '// fine\nel.insertAdjacentHTML("beforeend", html);', 2],
    ['spaced.js', 'el\n  .innerHTML\n  += x', 2]
  ]) {
    const file = path.join(dir, 'public', name);
    fs.writeFileSync(file, content);
    const result = node(['scripts/check.mjs', dir]);
    assert.equal(result.status, 1, name + ' ' + result.stderr);
    assert.ok(result.stderr.includes(`${file}:${line}:`), result.stderr);
    fs.unlinkSync(file);
  }
  fs.writeFileSync(path.join(dir, 'public', 'safe.js'), 'el.textContent = value; el.append(document.createElement("p"));');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'innerHTML');
  const result = node(['scripts/check.mjs', dir]);
  assert.equal(result.status, 0, result.stderr);
});

test('the real dashboard sources pass the check, including the HTML-string sink rule', () => {
  const result = node(['scripts/check.mjs', path.join(root, 'dashboard')]);
  assert.equal(result.status, 0, result.stderr);
  for (const file of fs.readdirSync(path.join(root, 'dashboard', 'public')).filter(name => name.endsWith('.js')))
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'dashboard', 'public', file), 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML/, file);
});
