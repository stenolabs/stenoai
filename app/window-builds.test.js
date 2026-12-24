'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { createWindowBuilds } = require('./window-builds');
const { createToastScheduler } = require('./toast-scheduler');

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('an action runs at once when no window is being constructed', () => {
  const builds = createWindowBuilds();
  let runs = 0;
  builds.whenIdle(() => { runs += 1; });
  assert.equal(runs, 1);
});

test('build returns the window, and an action asked for meanwhile runs once afterwards', async () => {
  const builds = createWindowBuilds();
  let runs = 0;
  const action = () => { runs += 1; };
  const win = builds.build(() => {
    assert.equal(builds.busy, true);
    builds.whenIdle(action);
    builds.whenIdle(action);
    return 'window';
  });
  assert.equal(win, 'window');
  assert.equal(builds.busy, false);
  assert.equal(runs, 0);
  await settle();
  assert.equal(runs, 1);
});

test('a constructor that throws does not hold the app back', async () => {
  const builds = createWindowBuilds();
  let runs = 0;
  assert.throws(() => builds.build(() => {
    builds.whenIdle(() => { runs += 1; });
    throw new Error('no window');
  }), /no window/);
  assert.equal(builds.busy, false);
  await settle();
  assert.equal(runs, 1);
});

test('an action waits for the outer of two nested constructions', async () => {
  const builds = createWindowBuilds();
  let runs = 0;
  builds.build(() => {
    builds.build(() => builds.whenIdle(() => { runs += 1; }));
    assert.equal(builds.busy, true);
  });
  assert.equal(runs, 0);
  await settle();
  assert.equal(runs, 1);
});

test('an action that comes due inside the next constructor waits for that one too', (t) => {
  const due = [];
  t.mock.method(global, 'setImmediate', (fn) => due.push(fn));
  const builds = createWindowBuilds();
  let runs = 0;
  builds.build(() => builds.whenIdle(() => { runs += 1; }));
  builds.build(() => due.shift()()); // the nested loop fires the immediate
  assert.equal(runs, 0);
  due.shift()();
  assert.equal(runs, 1);
});

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

test('main.js constructs every window through windowBuilds', () => {
  let found = 0;
  const visit = (node) => {
    if (ts.isNewExpression(node) && node.expression.getText(file) === 'BrowserWindow') {
      found += 1;
      const call = node.parent.parent;
      assert.ok(ts.isArrowFunction(node.parent) && ts.isCallExpression(call)
        && call.expression.getText(file) === 'windowBuilds.build',
      `line ${file.getLineAndCharacterOfPosition(node.pos).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  assert.ok(found > 0);
});

function loadToasts() {
  const declaration = file.statements.find((node) => ts.isVariableStatement(node)
    && node.declarationList.declarations.some((d) => d.name.getText(file) === 'toastScheduler'));
  assert.ok(declaration, 'main.js declares toastScheduler');
  const sandbox = { createToastScheduler, isQuitting: false };
  vm.runInNewContext(`${declaration.getText(file)}\nthis.scheduler = toastScheduler;`, sandbox);
  const log = [];
  const toast = (name) => ({
    _present() { log.push(`present ${name}`); },
    emit: (event) => log.push(`${event} ${name}`),
  });
  return { sandbox, scheduler: sandbox.scheduler, log, toast };
}

test('no toast window opens once the app is closing its windows', () => {
  const { sandbox, scheduler, log, toast } = loadToasts();
  const first = toast('first');
  scheduler.show(first);
  scheduler.show(toast('queued'));
  sandbox.isQuitting = true;
  scheduler.show(toast('late'));
  scheduler.windowClosed(first);
  assert.deepEqual(log.sort(), ['close late', 'close queued', 'present first']);
  assert.equal(scheduler.active, null);
});

test('toasts work again after an update that failed to install', () => {
  const { sandbox, scheduler, log, toast } = loadToasts();
  sandbox.isQuitting = true;
  scheduler.show(toast('dropped'));
  sandbox.isQuitting = false;
  scheduler.show(toast('next'));
  assert.deepEqual(log, ['close dropped', 'present next']);
});
