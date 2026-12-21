import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
function calls(source) {
  // Preserve offsets while excluding comments and string literals from the source grep.
  const code = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`/g,
    match => ' '.repeat(match.length));
  return [...code.matchAll(/\b(?:spawn|spawnSync|fork)\s*\(/g)].map(match => {
    const start = match.index + match[0].length;
    let depth = 0, end = start, argument = start;
    const args = [];
    for (; end < code.length; end++) {
      const c = code[end];
      if (c === ')' && depth === 0) { args.push(code.slice(argument, end)); break; }
      if (c === ',' && depth === 0) { args.push(code.slice(argument, end)); argument = end + 1; }
      if ('([{'.includes(c)) depth++;
      if (')]}'.includes(c)) depth--;
    }
    const options = (args[2] ?? args[1] ?? '').trim();
    let hidden = false;
    depth = 0;
    for (let i = 0; i < options.length; i++) {
      if (options[i] === '{' || options[i] === '[' || options[i] === '(') depth++;
      if (options[i] === '}' || options[i] === ']' || options[i] === ')') depth--;
      if (depth === 1 && /^windowsHide\s*:\s*true\b/.test(options.slice(i))) hidden = true;
    }
    return { line: source.slice(0, match.index).split('\n').length, hidden };
  });
}

test('every collector/dashboard spawn, spawnSync and fork explicitly hides its Windows child', () => {
  const files = ['collector', 'dashboard'].flatMap(directory => fs.readdirSync(path.join(root, directory), { recursive: true })
    .filter(file => /\.(?:mjs|cjs|js)$/.test(file)).map(file => path.join(root, directory, file)));
  let count = 0;
  for (const file of files) for (const call of calls(fs.readFileSync(file, 'utf8'))) {
    count++;
    assert.equal(call.hidden, true, `${path.relative(root, file)}:${call.line}: child launch needs windowsHide: true`);
  }
  assert.ok(count >= 2, 'source grep must find the collector re-launch and dashboard refresh');
});

test('child-launch grep handles multiline nested arguments and rejects comments, strings and nested flags', () => {
  const source = `
    require('node:child_process').spawnSync(node, [...flags.filter(f => f)], {
      stdio: 'inherit', windowsHide: true
    });
    spawn(node, ['windowsHide: true'], { stdio: 'ignore' });
    fork(file, [], { /* windowsHide: true */ });
    fork(file, { windowsHide: true });
    spawn(node, [], { nested: { windowsHide: true } });
    // spawn(node, [], {});
  `;
  assert.deepEqual(calls(source).map(call => call.hidden), [true, false, false, true, false]);
});
