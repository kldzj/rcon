import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// test-types/readme.ts compiles every TypeScript block of the README (yarn test:types). These tests check that it
// holds exactly those blocks, so that an edit to one of the two files can't leave the other behind.

const root = join(__dirname, '../..');

function read(file: string): string {
  return readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
}

/** An import statement, which may span lines, with the line break after it. */
const IMPORT = /^import [^;]*;$\n?/gm;

/**
 * The README's TypeScript blocks, in order: each one's section, its import statements, and the rest without its
 * leading blank lines.
 */
function readmeBlocks(): { section: string; imports: string[]; code: string }[] {
  const readme = read('README.md');
  return [...readme.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((match) => {
    const headings = [...readme.slice(0, match.index).matchAll(/^#+ (.*)$/gm)];
    const block = match[1]!.replace(/\n$/, '');
    const rest = block.replace(IMPORT, '').split('\n');
    while (rest[0] === '') rest.shift();
    return { section: headings.at(-1)?.[1] ?? '', imports: block.match(IMPORT) ?? [], code: rest.join('\n') };
  });
}

/** The blocks of test-types/readme.ts: the lines between `// #region README: …` and `// #endregion`, dedented. */
function compiledBlocks(): string[] {
  const pattern = /^( *)\/\/ #region README: .*\n([\s\S]*?)^ *\/\/ #endregion$/gm;
  return [...read('test-types/readme.ts').matchAll(pattern)].map(([, indent, block]) =>
    block!
      .replace(/\n$/, '')
      .split('\n')
      .map((line) => line.slice(indent!.length))
      .join('\n'),
  );
}

/** Each name a file's imports bring in, as `name from module`, with `type ` before a type-only import's. */
function importedNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const [, type, list, module] of source.matchAll(/^import (type )?\{([^}]*)\} from '([^']+)';$/gm)) {
    const withoutComments = list!.replace(/\/\/.*$/gm, '');
    for (const name of withoutComments.split(',').map((part) => part.trim())) {
      if (name !== '') names.add(`${type ?? ''}${name} from ${module}`);
    }
  }
  return names;
}

test('test-types/readme.ts holds every TypeScript block of the README, in order, as the README has it', () => {
  const expected = readmeBlocks();
  const compiled = compiledBlocks();
  assert.ok(expected.length > 0, 'the README has no TypeScript block');
  for (const [i, { section, code }] of expected.entries()) {
    assert.equal(compiled[i], code, `block ${i + 1} of the README, under "${section}"`);
  }
  assert.equal(compiled.length, expected.length, 'test-types/readme.ts has more blocks than the README');
});

test("test-types/readme.ts imports everything the README's blocks import, from the same module", () => {
  const imported = importedNames(read('test-types/readme.ts'));
  for (const { imports } of readmeBlocks()) {
    for (const name of importedNames(imports.join(''))) {
      assert.ok(imported.has(name), `test-types/readme.ts doesn't import ${name}`);
    }
  }
});
