'use strict';
// The bundled `ollama serve` binds to OLLAMA_HOST. Steno probes and talks to
// 127.0.0.1:11434, so a value left by another Ollama install must not move
// the server (src/local_ollama.py does the same for the backend's clients).
// Runs main.js's own getOllamaEnv, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const fn = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'getOllamaEnv');

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`ollama serve listens on 127.0.0.1:11434 whatever OLLAMA_HOST says (${platform})`, () => {
    assert.ok(fn, 'getOllamaEnv must exist');
    const sandbox = {
      app: { isPackaged: false },
      path,
      __dirname,
      process: { platform, resourcesPath: '/r' },
      getBackendEnv: () => ({ OLLAMA_HOST: '0.0.0.0:9999', ollama_host: '0.0.0.0:9998', PATH: '/bin' }),
    };
    vm.runInNewContext(`${fn.getText(file)}\nresult = getOllamaEnv();`, sandbox);
    assert.equal(sandbox.result.OLLAMA_HOST, '127.0.0.1:11434');
    assert.deepEqual(Object.keys(sandbox.result).filter((k) => k.toUpperCase() === 'OLLAMA_HOST'), ['OLLAMA_HOST']);
  });
}

for (const [set, expected] of [[{}, '1'], [{ OLLAMA_NO_CLOUD: '0' }, '0']]) {
  test(`ollama serve does not use Ollama's cloud unless the user says so (${JSON.stringify(set)})`, () => {
    const sandbox = {
      app: { isPackaged: false },
      path,
      __dirname,
      process: { platform: 'linux', resourcesPath: '/r' },
      getBackendEnv: () => ({ ...set }),
    };
    vm.runInNewContext(`${fn.getText(file)}\nresult = getOllamaEnv();`, sandbox);
    assert.equal(sandbox.result.OLLAMA_NO_CLOUD, expected);
  });
}
