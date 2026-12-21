import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/lib/importedIds.ts'), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext},
}).outputText;
const {mergeImportedIds} = await import(`data:text/javascript,${encodeURIComponent(js)}`);

const providerIds = {imdb: 'tt0000001', tmdb: 11, anilist: 21, mal: 31};

test('conflicting imported title drops every stale provider ID', () => {
  assert.deepEqual(
    mergeImportedIds(providerIds, {service: 'tmdb', remoteId: '99'}, {tmdb: 99}, true),
    {tmdb: 99},
  );
});

test('matching imported title keeps provider IDs and adds imported ones', () => {
  assert.deepEqual(
    mergeImportedIds(providerIds, {service: 'anilist', remoteId: '500'}, {tmdb: 11}, false),
    {imdb: 'tt0000001', tmdb: 11, anilist: 500, mal: 31},
  );
});

test('conflicting anime import keeps only the imported anime IDs', () => {
  assert.deepEqual(
    mergeImportedIds(providerIds, {service: 'myanimelist', remoteId: '77', anilistId: 88}, {}, true),
    {anilist: 88, mal: 77},
  );
});
