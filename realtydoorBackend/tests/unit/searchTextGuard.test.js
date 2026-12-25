'use strict';

// Every case-insensitive Prisma search reaches MongoDB as a regular expression (lib/searchText.js). Break test 10 Dec 2026: "(" typed
// in the admin leads, listings and users search, and ?city=( on the public listings, were 500s. Any such search must pass the text
// through literal(), or use a variable that already did (listed here).
const fs = require('fs');
const path = require('path');

const ALREADY_LITERAL = [
  ['src/modules/projects/brokerInventory.js', 'contains: text'],
  ['src/modules/knowledge/knowledge.service.js', 'contains: term'],
  ['src/modules/properties/properties.service.js', 'contains: q'],
];

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? files(p) : p.endsWith('.js') ? [p] : [];
  });
}

test('no case-insensitive search uses raw text', () => {
  const root = path.join(__dirname, '../..');
  const bad = [];
  for (const f of files(path.join(root, 'src'))) {
    const rel = path.relative(root, f);
    if (rel === path.join('src', 'lib', 'searchText.js')) continue;
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (!line.includes("mode: 'insensitive'")) return;
      for (const m of line.matchAll(/\b(contains|equals|startsWith|endsWith): ([^,]+?), mode: 'insensitive'/g)) {
        if (m[2].startsWith('literal(')) continue;
        if (ALREADY_LITERAL.some(([file, frag]) => rel === file && m[0].includes(frag))) continue;
        bad.push(`${rel}:${i + 1} ${m[0]}`);
      }
    });
  }
  expect(bad).toEqual([]);
});
