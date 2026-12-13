#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScreen, fakeChrome, fakeClock, makeDocument, el, plain, settle, rejection, ApiError } from './helpers/panel-harness.mjs';
import { loadInto } from './helpers/shared-harness.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_SRC = process.env.CORE_SRC || join(repoRoot, 'extension/sidepanel/core');

const HOST = 'app.testomat.io';
const LOCK = 'Run is finished — results are read-only';

// Resolved by hand: several rows are about a second call while the first request is still on the wire.
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const rec = (id, over = {}) => ({ id, test_id: id * 100, test_title: `Test ${id}`, status: 'pending', ...over });

// index.html's shape, cut to the nodes the write path touches; `true` = hidden in markup.
const NODES = [
  ['p', 'test-status'], ['textarea', 'test-comment'],
  ['button', 'btn-passed'], ['button', 'btn-failed'], ['button', 'btn-skipped'],
  ['p', 'status-lock-reason', true],
  ['button', 'btn-screenshot-annotate'], ['p', 'screenshot-reason', true],
  ['button', 'btn-attach-file'], ['p', 'attach-file-reason', true],
  ['button', 'btn-screen-rec'], ['p', 'screen-rec-reason', true],
  ['ul', 'attachment-list', true], ['div', 'test-steps'],
  ['button', 'attachments-head'], ['div', 'attachments-body'],
  ['span', 'test-position'], ['button', 'btn-prev-test'], ['button', 'btn-next-test'],
  ['button', 'tab-test-desc'], ['button', 'tab-test-status'], ['button', 'tab-test-summary'],
  ['div', 'pane-test-desc'], ['div', 'pane-test-status', true], ['div', 'pane-test-summary', true],
];
const key = (id) => id.replace(/-(\w)/g, (_, c) => c.toUpperCase());

function load(opts = {}) {
  const o = {
    recordId: 7,
    records: null,        // default: one untested record, id 7
    runId: 'r1',
    runTitle: 'Checkout run',
    saving: false,
    jwt: true,            // capabilities.jwt
    jwtAvailable: true,   // TestomatAPI.jwtAvailable(): true | false | 'unknown'
    hasChrome: true,
    lock: '',             // RunLock.recordWriteLock()'s answer
    hidden: [],           // ids rowVisible() answers false for
    dropdown: true,       // a panel where TestMeta.initSubstatus already ran
    stepButtons: 0,       // `.step-state` circles inside #test-steps
    probe: null,          // run-view's runStateProbe
    comment: '',
    settings: { baseUrl: `https://${HOST}`, projectId: 'proj' },
    now: 1700000000000,
    ...opts,
  };

  const doc = makeDocument([]);
  const node = {};
  for (const [tag, id, hidden] of NODES) {
    const n = el(tag, { id });
    if (hidden) n.hidden = true;
    node[key(id)] = n;
    doc.body.append(n);
  }
  node.testComment.value = o.comment;
  for (let i = 0; i < o.stepButtons; i += 1) {
    node.testSteps.append(el('button', { className: 'btn icon size-xs step-state' }));
  }
  // The harness's fake session only reads, and every draft row is asserted on what the mirror wrote.
  const store = fakeChrome();

  const calls = {
    order: [],
    dropped: [],      // CommentDrafts.drop(recordId) — screens/test-drafts.js owns the rest
    toasts: [],
    lines: [],          // { id, text, tone }
    apiErrors: [],
    authLines: [],
    progressToasts: [],
    hideToasts: 0,
    beginWrites: 0,
    endWrites: 0,
    progress: 0,
    contextBars: 0,
    opened: [],         // openTestView(id) — the sandbox property, re-pointed below
    runViews: [],
    attachmentLists: 0,
    summary: [],        // TestSummary.render / .hide / .refresh
    metaPaints: [],     // TestMeta's four repaints, in order
    markers: 0,
    refreshUIs: 0,
    setStatus: [],
    setStep: [],
    meta: [],           // { id, entries }
    enqueued: [],
    removed: [],
    envMeta: [],        // every collectEnvMeta(settings)
    logUploads: [],
    probes: 0,          // awaitRunState()
    reads: [],          // ['testrun' | 'test', id]
  };

  // Reassignable after load(), so a later call can answer differently, or mid-call.
  const on = {
    setStatus: async (payload) => ({ id: payload.testrunId, status: payload.status }),
    setStep: async () => ({}),
    setTestrunMeta: async () => ({}),
    forcedError: () => null,
    // offline-queue.js's own rule, verbatim: only a network error or a rejected token queues.
    qualifies: (e) => !!e && (e.kind === 'network' || e.kind === 'auth'),
    enqueue: async () => {},
    remove: async () => false,
    collectEnvMeta: async () => [],
    evidenceLog: async () => '',
    awaitRunState: async () => {},
    getTestrun: async () => null,
    getTest: async () => null,
  };

  const state = {
    currentRecordId: o.recordId,
    records: o.records || [rec(7)],
    runId: o.runId,
    runTitle: o.runTitle,
    testrunDetail: null,
    settings: o.settings,
    saving: o.saving,
    stepTicks: {},
    currentSteps: [],
  };

  // The substatus control, reached by id: the Dropdown's public face, not its DOM.
  const control = { trigger: el('button', { id: 'substatus-select' }), disabled: false };

  const rowVisible = (r) => !o.hidden.includes(String(r?.id));

  const globals = {
    state,
    // The real helper: a landed write moves to Status, and showTestSection wires the bar's arrows.
    Roving: loadInto({ console }, [['shared/roving.js', 'Roving']]).value,
    capabilities: { jwt: o.jwt, readonly: false },
    hasChrome: o.hasChrome,
    $: (id) => doc.getElementById(id),
    show: (view) => { calls.order.push(`show:${view}`); },
    toast: (msg, tOpts) => { calls.toasts.push(tOpts ? { msg, ...tOpts } : { msg }); calls.order.push('toast'); },
    progressToast: (msg) => { calls.progressToasts.push(msg); calls.order.push('progressToast'); },
    hideToast: () => { calls.hideToasts += 1; calls.order.push('hideToast'); },
    setStatusLine: (id, text, tone) => { calls.lines.push({ id, text, tone }); calls.order.push('line'); },
    handleApiError: (e, id, eOpts) => {
      calls.apiErrors.push({ message: e?.message ?? String(e), id, opts: plain(eOpts) });
      calls.order.push('apiError');
    },
    isAuthError: (e) => e?.kind === 'auth',
    setAuthExpiredLine: (id) => { calls.authLines.push(id); calls.order.push('authLine'); },
    baseUrlHost: () => HOST,
    // core/state.js's own, stringified on both sides.
    recordFor: (id) => state.records.find((r) => String(r.id) === String(id)),
    // screens/run-lock.js gives one reason for every row; per-record scoping goes through the open run.
    RunLock: { recordWriteLock: () => o.lock },
    displayStatus: (r) => (r?.status && r.status !== 'pending' ? r.status : 'untested'),
    orderedRecords: () => state.records,
    rowVisible,
    visibleRecords: () => state.records.filter(rowVisible),
    pagerRecords: () => state.records.filter((r) => rowVisible(r) || String(r.id) === String(state.currentRecordId)),
    openRunView: (id, title) => { calls.runViews.push([id, title]); calls.order.push('runView'); },
    renderTestProgress: () => { calls.progress += 1; calls.order.push('progress'); },
    refreshContextBar: () => { calls.contextBars += 1; },
    syncBeginWrite: () => { calls.beginWrites += 1; calls.order.push('beginWrite'); },
    syncEndWrite: () => { calls.endWrites += 1; calls.order.push('endWrite'); },
    StatusIcons: {
      normStatus: (s) => (s === 'launching' ? 'running' : s || 'unknown'),
      svgIcon: (name, size) => el('span', { className: 'md-icon', dataset: { icon: name, size: String(size) } }),
      statusIcon: (s) => el('span', { className: 'md-icon', dataset: { icon: s } }),
    },
    renderAttachmentList: () => { calls.attachmentLists += 1; },
    collectEnvMeta: async (settings) => { calls.envMeta.push(plain(settings)); return on.collectEnvMeta(settings); },
    EvidenceUpload: {
      log: async (record) => { calls.logUploads.push(record?.id ?? null); return on.evidenceLog(record); },
    },
    // run-view.js's pair: the run's archived answer, which may still be in flight when a click lands.
    runStateProbe: o.probe,
    awaitRunState: async () => { calls.probes += 1; calls.order.push('probe'); return on.awaitRunState(); },
    // Writes data-tip like the real one, so a tip that lands on the wrong element shows.
    Tooltip: {
      set: (n, tip) => {
        if (n && n.dataset) { if (tip) n.dataset.tip = String(tip); else delete n.dataset.tip; }
        return n;
      },
      get: (n) => (n && n.dataset ? (n.dataset.tip || '') : ''),
    },
    Dropdown: {
      of: (id) => (id === 'substatus-select' && o.dropdown ? control : null),
      create: () => ({ el: el('div') }),
    },
    ImgHydrate: { release: () => {} },
    TestomatAPI: {
      jwtAvailable: () => o.jwtAvailable,
      setStatus: async (payload) => { calls.setStatus.push(plain(payload)); calls.order.push('setStatus'); return on.setStatus(payload); },
      setStep: async (id, body) => { calls.setStep.push({ id, body: plain(body) }); calls.order.push('setStep'); return on.setStep(id, body); },
      setTestrunMeta: async (id, entries) => { calls.meta.push({ id, entries: plain(entries) }); return on.setTestrunMeta(id, entries); },
      getTestrun: async (id) => { calls.reads.push(['testrun', id]); return on.getTestrun(id); },
      getTest: async (id) => { calls.reads.push(['test', id]); return on.getTest(id); },
    },
    // The write only owes the draft store a call, so the stub records that and nothing else.
    CommentDrafts: { drop: (id) => { calls.dropped.push(id); calls.order.push('dropDraft'); } },
    // The write path only asks the summary card to repaint, so the stub records the ask.
    TestSummary: {
      render: () => { calls.summary.push('render'); },
      hide: () => { calls.summary.push('hide'); },
      refresh: () => { calls.summary.push('refresh'); calls.order.push('refreshSummary'); },
      refreshSteps: () => { calls.summary.push('refreshSteps'); },
    },
    // A landed verdict only asks the meta pair to repaint and re-gate, so the stub records the ask.
    TestMeta: {
      renderSubstatus: () => { calls.metaPaints.push('substatus'); },
      renderSubstatusMark: () => { calls.metaPaints.push('mark'); },
      renderAssignee: () => { calls.metaPaints.push('assignee'); },
      applyAssigneeGate: (r) => { calls.metaPaints.push(`gate:${r?.status ?? ''}`); },
    },
    OfflineQueue: {
      forcedError: () => on.forcedError(),
      qualifies: (e) => on.qualifies(e),
      enqueue: async (entry) => { calls.enqueued.push(plain(entry)); calls.order.push('enqueue'); return on.enqueue(entry); },
      remove: async (id) => { calls.removed.push(id); calls.order.push('queueRemove'); return on.remove(id); },
      refreshUI: () => { calls.refreshUIs += 1; calls.order.push('refreshUI'); },
      updateTestMarker: () => { calls.markers += 1; },
    },
  };

  // The real write core: a fake one would let a queued row pass against something that never queued.
  globals.WriteCore = runInContext(
    `${readFileSync(join(CORE_SRC, 'write-status.js'), 'utf8')}\nWriteCore;`,
    createContext({ ...globals, console, URL, Date, TestomatAPI: { ...globals.TestomatAPI, ApiError } }),
    { filename: join(CORE_SRC, 'write-status.js') },
  );
  // The real test-gates.js: a landed verdict repaints the gates and a failed one reopens the fold.
  const gates = loadScreen('test-gates', { globals, document: doc, store, exported: 'TestGates' }).screen;
  globals.TestGates = gates;

  const clock = fakeClock();
  const h = loadScreen('test-view', {
    globals,
    document: doc,
    store,
    clock,
    now: o.now,
    // Lexical names are reachable only off the completion value; mutable ones need a getter.
    exported: '({ stepWriteChain: () => stepWriteChain })',
  });

  // openTestView is a declaration in this file, so the seam is the sandbox property it created.
  h.fn.openTestView = (id) => { calls.opened.push(id); calls.order.push('openTest'); };

  return {
    ...h,
    lex: h.screen,
    state, calls, on, node, doc, clock, store, control, gates,
    // A tri-state step as renderTriState builds it: the row, its control and the bookkeeping.
    step: (over = {}) => {
      const li = el('li');
      const ctrl = el('button', { className: 'btn icon size-xs step-state' });
      li.append(ctrl);
      node.testSteps.append(li);
      return { li, ctrl, title: 'Open the site', pos: 0, index: 0, kind: 'step', state: 'unset', ...over };
    },
    lastLine: () => calls.lines[calls.lines.length - 1] ?? null,
    writeState: () => node.testStatus.dataset.write,
  };
}

test('57: the first click on an unset step writes passed at its web position', async () => {
  const h = load();
  const s = h.step({ pos: 3, title: 'Click Login' });
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.deepEqual(h.calls.setStep, [{ id: 7, body: { title: 'Click Login', status: 'passed', pos: 3 } }]);
  assert.equal(s.state, 'passed');
  assert.equal(s.ctrl.dataset.state, 'passed');
  assert.equal(s.saving, false);
});

test('58: the cycle wraps — skipped clears the step, written as null like the web runner', async () => {
  const h = load();
  const s = h.step({ state: 'skipped', pos: 2, title: 'Pay' });
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.deepEqual(h.calls.setStep, [{ id: 7, body: { title: 'Pay', status: null, pos: 2 } }]);
  assert.equal(s.state, 'unset');
  assert.equal(s.ctrl.dataset.state, 'unset');
  assert.equal(s.ctrl.children.length, 0); // the bare ring, no mark left in it
  for (const c of ['passed', 'failed', 'skipped']) assert.equal(s.li.classList.contains(c), false, c);
  // …and the step in between, so "wraps" is not just "always unset".
  const mid = load();
  const a = mid.step({ state: 'passed' });
  mid.fn.cycleStep(a, mid.state.records[0]);
  await mid.lex.stepWriteChain();
  assert.equal(mid.calls.setStep[0].body.status, 'failed');
});

test('58a: a cleared step starts the cycle again at passed', async () => {
  const h = load();
  const s = h.step({ state: 'skipped' });
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.deepEqual(h.calls.setStep.map((c) => c.body.status), [null, 'passed']);
  assert.equal(s.state, 'passed');
});

test('58b: a rejected clear puts the skipped mark back', async () => {
  const h = load();
  h.on.setStep = async () => { throw new Error('boom'); };
  const s = h.step({ state: 'skipped' });
  s.li.classList.add('skipped'); // as renderTriState painted it
  h.fn.cycleStep(s, h.state.records[0]);
  assert.equal(s.state, 'unset'); // optimistic, before the chain settles
  await h.lex.stepWriteChain();
  assert.equal(s.state, 'skipped');
  assert.equal(s.ctrl.dataset.state, 'skipped');
  assert.equal(s.li.classList.contains('skipped'), true);
  assert.deepEqual(h.calls.toasts, [{ msg: 'Step not saved: boom', error: true }]);
});

test('58c: a stored step replaces its own `pos` in the cached detail and repaints Summary', async () => {
  const h = load();
  h.state.testrunDetail = { data: { attributes: { status: 'passed', steps: [
    { title: 'Open', status: 'passed', pos: 0 },
    { title: 'Pay', status: 'failed', pos: 2 },
    { title: 'Leave', status: 'passed', pos: 4 },
  ] } } };
  const s = h.step({ state: 'skipped', pos: 2, title: 'Pay' });
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  // The server's own order: the rewritten step drops out and lands last.
  assert.deepEqual(plain(h.state.testrunDetail.data.attributes.steps), [
    { title: 'Open', status: 'passed', pos: 0 },
    { title: 'Leave', status: 'passed', pos: 4 },
    { title: 'Pay', status: null, pos: 2 },
  ]);
  assert.deepEqual(h.calls.summary, ['refreshSteps']);
});

test('58d: a first write on a detail with no steps yet starts the list', async () => {
  const h = load();
  h.state.testrunDetail = { data: { attributes: { status: 'passed' } } };
  const s = h.step({ pos: 1, title: 'Open' });
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.deepEqual(plain(h.state.testrunDetail.data.attributes.steps), [{ title: 'Open', status: 'passed', pos: 1 }]);
  assert.deepEqual(h.calls.summary, ['refreshSteps']);
});

test('58e: a rejected write leaves the cached steps and Summary alone', async () => {
  const h = load();
  h.on.setStep = async () => { throw new Error('boom'); };
  const steps = [{ title: 'Pay', status: 'skipped', pos: 2 }];
  h.state.testrunDetail = { data: { attributes: { status: 'passed', steps } } };
  const s = h.step({ state: 'skipped', pos: 2, title: 'Pay' });
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.deepEqual(plain(h.state.testrunDetail.data.attributes.steps), [{ title: 'Pay', status: 'skipped', pos: 2 }]);
  assert.deepEqual(h.calls.summary, []);
});

test('58f: a write that lands after the tester moved to another test patches nothing', async () => {
  const h = load({ records: [rec(7), rec(8)] });
  const gate = deferred();
  h.on.setStep = async () => gate.promise;
  const s = h.step({ pos: 0, title: 'Open' });
  h.fn.cycleStep(s, h.state.records[0]);
  await settle();
  h.state.currentRecordId = 8; // test 8 is open now, with its own detail
  h.state.testrunDetail = { data: { attributes: { status: 'passed', steps: [] } } };
  gate.resolve({});
  await h.lex.stepWriteChain();
  assert.deepEqual(plain(h.state.testrunDetail.data.attributes.steps), []);
  assert.deepEqual(h.calls.summary, []);
});

test('58g: with no detail to patch the write still lands and Summary is not asked', async () => {
  const h = load();
  const s = h.step();
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.equal(h.calls.setStep.length, 1);
  assert.equal(h.state.testrunDetail, null);
  assert.deepEqual(h.calls.summary, []);
});

test('59: a step whose own write is still in flight refuses a second click', async () => {
  const h = load();
  const s = h.step({ saving: true });
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.deepEqual(h.calls.setStep, []);
  assert.equal(s.state, 'unset');
});

test('60: a locked result writes no step and does not move the ring', async () => {
  const h = load({ lock: LOCK });
  const s = h.step();
  h.fn.cycleStep(s, h.state.records[0]);
  await h.lex.stepWriteChain();
  assert.deepEqual(h.calls.setStep, []);
  assert.equal(s.state, 'unset');
  assert.equal(s.ctrl.dataset.state, undefined); // never repainted either
});

test('61: a rejected step write rolls the ring back and says so', async () => {
  const h = load();
  h.on.setStep = async () => { throw new Error('boom'); };
  const s = h.step({ state: 'passed' });
  h.fn.cycleStep(s, h.state.records[0]);
  assert.equal(s.state, 'failed'); // optimistic, before the chain settles
  await h.lex.stepWriteChain();
  assert.equal(s.state, 'passed');
  assert.equal(s.ctrl.dataset.state, 'passed');
  assert.deepEqual(h.calls.toasts, [{ msg: 'Step not saved: boom', error: true }]);
  assert.equal(s.saving, false); // …and the row is clickable again
});

test('62: two steps write in sequence — the server\'s read-modify-write is never raced', async () => {
  const h = load();
  const first = deferred();
  h.on.setStep = async () => first.promise;
  const a = h.step({ pos: 0, title: 'one' });
  const b = h.step({ pos: 1, title: 'two', index: 1 });
  h.fn.cycleStep(a, h.state.records[0]);
  h.fn.cycleStep(b, h.state.records[0]);
  await settle();
  assert.deepEqual(h.calls.setStep.map((c) => c.body.title), ['one']);
  h.on.setStep = async () => ({});
  first.resolve({});
  await h.lex.stepWriteChain();
  assert.deepEqual(h.calls.setStep.map((c) => c.body.title), ['one', 'two']);
});

test('62b: …and a REJECTED first write still lets the second one through', async () => {
  const h = load();
  const first = deferred();
  h.on.setStep = async () => first.promise;
  const a = h.step({ pos: 0, title: 'one' });
  const b = h.step({ pos: 1, title: 'two', index: 1 });
  h.fn.cycleStep(a, h.state.records[0]);
  h.fn.cycleStep(b, h.state.records[0]);
  await settle();
  h.on.setStep = async () => ({});
  first.reject(new Error('offline'));
  await h.lex.stepWriteChain();
  assert.deepEqual(h.calls.setStep.map((c) => c.body.title), ['one', 'two']);
});

test('88: a click while a write is already running returns before anything is painted', async () => {
  const h = load({ saving: true });
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.progressToasts, []);
  assert.deepEqual(h.calls.setStatus, []);
  assert.equal(h.writeState(), undefined);
});

test('88b: a click landing while the archived answer is in flight waits, and blocks a second one', async () => {
  const h = load({ probe: {} });
  const held = deferred();
  h.on.awaitRunState = async () => held.promise;
  const first = h.fn.clickStatus('passed');
  await settle();
  const second = h.fn.clickStatus('failed'); // state.saving is claimed by the probe — refused
  await settle();
  assert.equal(h.calls.probes, 1); // the second click never even reached the probe
  assert.deepEqual(h.calls.progressToasts, []);
  held.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(h.calls.setStatus.map((c) => c.status), ['passed']);
});

test('88c: with no probe in flight the click never waits on the run state', async () => {
  const h = load({ probe: null });
  await h.fn.clickStatus('passed');
  assert.equal(h.calls.probes, 0);
  assert.deepEqual(h.calls.setStatus.map((c) => c.status), ['passed']);
});

test('89: a locked result says the reason on the line and writes nothing — the hotkey path too', async () => {
  const h = load({ lock: LOCK });
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.lines, [{ id: 'test-status', text: LOCK, tone: 'error' }]);
  assert.deepEqual(h.calls.setStatus, []);
  assert.deepEqual(h.calls.progressToasts, []);
  assert.equal(h.node.statusLockReason.textContent, LOCK); // updateTestActionsState ran with it
});

test('90: a click queued while offline says so, and the line is an OK one', async () => {
  const h = load();
  h.on.setStatus = async () => { throw new h.ApiError('network', 0, 'offline'); };
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.lastLine(),
    { id: 'test-status', text: 'passed — queued offline, will sync when back online', tone: 'ok' });
  assert.equal(h.writeState(), 'queued');
});

test('90b: a click queued on a REJECTED TOKEN sends the tester to Settings, not to wait', async () => {
  const h = load();
  h.on.setStatus = async () => { throw new h.ApiError('auth', 403, 'token rejected'); };
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.lastLine(), {
    id: 'test-status',
    text: 'passed — saved here, but the token was rejected; authorize again in Settings',
    tone: 'ok',
  });
  assert.equal(h.writeState(), 'queued');
});

test('90c: a queued click does not touch the result summary card', async () => {
  const h = load();
  h.state.testrunDetail = { data: { attributes: { status: 'pending', message: '' } } };
  h.on.setStatus = async () => { throw new h.ApiError('network', 0, 'offline'); };
  await h.fn.clickStatus('passed');
  // The card patches the prefetched detail itself, so "not touched" is the ask never being made.
  assert.deepEqual(h.calls.summary, []);
  assert.equal(h.state.testrunDetail.data.attributes.status, 'pending');
});

test('91: a landed click says NOTHING on the line and moves the screen to Status', async () => {
  const h = load({ comment: '  note  ' });
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.lastLine(), { id: 'test-status', text: '', tone: '' });
  assert.equal(h.writeState(), 'saved');
  assert.equal(h.node.paneTestStatus.hidden, false);
  assert.equal(h.node.paneTestDesc.hidden, true);
  assert.equal(h.node.tabTestStatus.getAttribute('aria-selected'), 'true');
  assert.equal(h.calls.setStatus[0].message, 'note'); // the box is trimmed on the way out
  assert.equal(h.calls.hideToasts, 0);
  assert.equal(h.calls.markers, 1);
  // Without this, the queued-does-not-refresh row would pass against a screen that never refreshes.
  assert.deepEqual(h.calls.summary, ['refresh']);
  // The status changed, so the reply group is re-offered and the assignee gate re-applied.
  assert.deepEqual(h.calls.metaPaints, ['substatus', 'mark', 'gate:passed']);
});

test('92: FAILED reopens the attachments fold and still does not navigate', async () => {
  const h = load();
  h.gates.toggleAttachmentsDisclosure(); // the tester had folded it away
  assert.equal(h.node.attachmentsBody.hidden, true);
  await h.fn.clickStatus('failed');
  assert.equal(h.node.attachmentsBody.hidden, false);
  assert.equal(h.node.attachmentsHead.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(h.calls.opened, []);
  assert.deepEqual(h.calls.runViews, []);
});

test('92b: …every other verdict leaves the fold exactly as the tester left it', async () => {
  const h = load();
  h.gates.toggleAttachmentsDisclosure();
  await h.fn.clickStatus('passed');
  assert.equal(h.node.attachmentsBody.hidden, true);
});

test('93: a tester who paged away mid-write gets no line on the test they are now reading', async () => {
  const h = load();
  h.on.setStatus = async () => { h.state.currentRecordId = 8; return { id: 7, status: 'passed' }; };
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.lines, []);
  assert.equal(h.writeState(), 'saving'); // left where the write put it — this line is not theirs
  assert.equal(h.calls.hideToasts, 1);
});

test('93b: …and a FAILURE after paging away is a toast only, never an inline line', async () => {
  const h = load();
  h.on.setStatus = async () => { h.state.currentRecordId = 8; throw new h.ApiError('http', 500, 'nope'); };
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.lines, []);
  assert.deepEqual(h.calls.apiErrors, []);
  assert.deepEqual(h.calls.toasts, [{ msg: 'Status not saved: nope', error: true }]);
});

test('94: a failed click restores the row from the pre-write clone', async () => {
  const h = load({ records: [rec(7, { status: 'failed', message: 'the old note' })], comment: 'a new note' });
  h.on.setStatus = async () => { throw new h.ApiError('http', 500, 'nope'); };
  await h.fn.clickStatus('passed');
  assert.equal(h.state.records[0].status, 'failed');
  assert.equal(h.state.records[0].message, 'the old note');
  assert.equal(h.writeState(), 'error');
  assert.deepEqual(h.lastLine(), { id: 'test-status', text: '', tone: '' });
  assert.deepEqual(h.calls.apiErrors, [{ message: 'nope', id: 'test-status', opts: { inlineAuth: true } }]);
  assert.deepEqual(h.calls.toasts, [{ msg: 'Status not saved: nope', error: true }]);
  assert.equal(h.state.saving, false);
});

test('94b: an expired session stays put on the line and adds no toast on top of it', async () => {
  const h = load();
  h.on.setStatus = async () => { throw new h.ApiError('auth', 401, 'session expired'); };
  h.on.qualifies = () => false; // an auth error the queue refused, so it reaches the error branch
  await h.fn.clickStatus('passed');
  assert.equal(h.writeState(), 'error');
  assert.deepEqual(h.calls.apiErrors.map((a) => a.id), ['test-status']);
  assert.deepEqual(h.calls.toasts, []);
});

test('95: clearing the write state DELETES the attribute rather than emptying it', () => {
  const h = load();
  h.fn.setWriteState('saving');
  assert.equal(h.node.testStatus.dataset.write, 'saving');
  h.fn.setWriteState('');
  assert.equal('write' in h.node.testStatus.dataset, false);
  assert.equal(h.node.testStatus.getAttribute('data-write'), null);
});

test('104: the position counts within the VISIBLE set, with both arrows live in the middle', () => {
  const ids = [1, 2, 3, 4, 5, 6, 7];
  const h = load({ recordId: 3, records: ids.map((id) => rec(id)) });
  h.fn.paintTestNav();
  assert.equal(h.node.testPosition.textContent, '3 of 7');
  assert.equal(h.node.btnPrevTest.disabled, false);
  assert.equal(h.node.btnNextTest.disabled, false);
});

test('104b: the two edges disable one arrow each', () => {
  const ids = [1, 2, 3];
  const first = load({ recordId: 1, records: ids.map((id) => rec(id)) });
  first.fn.paintTestNav();
  assert.equal(first.node.testPosition.textContent, '1 of 3');
  assert.deepEqual([first.node.btnPrevTest.disabled, first.node.btnNextTest.disabled], [true, false]);

  const last = load({ recordId: 3, records: ids.map((id) => rec(id)) });
  last.fn.paintTestNav();
  assert.deepEqual([last.node.btnPrevTest.disabled, last.node.btnNextTest.disabled], [false, true]);
});

test('105: a filter that no longer matches the open test still counts it where it was', () => {
  const h = load({ recordId: 2, records: [1, 2, 3].map((id) => rec(id)), hidden: ['2'] });
  h.fn.paintTestNav();
  assert.equal(h.node.testPosition.textContent, '2 of 3');
  assert.deepEqual([h.node.btnPrevTest.disabled, h.node.btnNextTest.disabled], [false, false]);
});

test('105a: …and at the end of the list it is still the last one, not a dead pager', () => {
  const h = load({ recordId: 3, records: [1, 2, 3].map((id) => rec(id)), hidden: ['3'] });
  h.fn.paintTestNav();
  assert.equal(h.node.testPosition.textContent, '3 of 3');
  assert.deepEqual([h.node.btnPrevTest.disabled, h.node.btnNextTest.disabled], [false, true]);
});

test('106: Next test walks past the end and back to the first untested row', () => {
  const h = load({
    recordId: 3,
    records: [rec(1), rec(2, { status: 'passed' }), rec(3, { status: 'passed' })],
  });
  h.fn.nextTest();
  assert.deepEqual(h.calls.opened, [1]);
  assert.deepEqual(h.calls.toasts, []);
});

test('106b: …and forwards without wrapping when there is a later one', () => {
  const h = load({
    recordId: 1,
    records: [rec(1, { status: 'passed' }), rec(2, { status: 'passed' }), rec(3)],
  });
  h.fn.nextTest();
  assert.deepEqual(h.calls.opened, [3]);
});

test('107: the last untested test says so and stays where it is', () => {
  const h = load({ recordId: 1, records: [rec(1), rec(2, { status: 'passed' })] });
  h.fn.nextTest();
  assert.deepEqual(h.calls.opened, []);
  assert.deepEqual(h.calls.toasts, [{ msg: 'This is the last untested test' }]);
  assert.deepEqual(h.calls.runViews, []);
});

test('108: nothing left untested goes back to the run', () => {
  const h = load({
    recordId: 1,
    records: [rec(1, { status: 'passed' }), rec(2, { status: 'failed' })],
  });
  h.fn.nextTest();
  assert.deepEqual(h.calls.toasts, [{ msg: 'Run complete' }]);
  assert.deepEqual(h.calls.runViews, [['r1', 'Checkout run']]);
});

test('109: an untested row the filter hides is not a candidate', () => {
  const h = load({
    recordId: 1,
    records: [rec(1, { status: 'passed' }), rec(2)],
    hidden: ['2'],
  });
  h.fn.nextTest();
  assert.deepEqual(h.calls.opened, []);
  assert.deepEqual(h.calls.toasts, [{ msg: 'Run complete' }]);
  // …and the same row, visible, is opened.
  const shown = load({ recordId: 1, records: [rec(1, { status: 'passed' }), rec(2)] });
  shown.fn.nextTest();
  assert.deepEqual(shown.calls.opened, [2]);
});

// The web's toggle: a second click on the lit status puts the test back to pending.
function marked(over = {}) {
  const h = load({ records: [rec(7, { status: 'passed', message: 'ok', ...over })], comment: over.message ?? 'ok', ...over.load });
  h.calls.refreshed = [];
  h.fn.refreshDescription = (r) => { h.calls.refreshed.push(r.id); };
  return h;
}

test('110: a second click on the lit status resets the result to pending', async () => {
  const h = marked();
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.setStatus.map((c) => c.status), ['pending']);
  assert.deepEqual(h.calls.progressToasts, ['Resetting to Pending…']);
  assert.equal(h.state.records[0].status, 'pending');
  assert.equal(h.writeState(), 'saved');
  // A reset leaves the tester where they were, and re-reads the text the run had frozen.
  assert.notEqual(h.node.tabTestStatus.getAttribute('aria-selected'), 'true');
  assert.deepEqual(h.calls.refreshed, [7]);
});

test('110a: a changed comment saves on the lit status instead of resetting it', async () => {
  const h = marked();
  h.node.testComment.value = 'ok, but slow';
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.setStatus.map((c) => [c.status, c.message]), [['passed', 'ok, but slow']]);
  assert.deepEqual(h.calls.refreshed, []);
});

test('110b: the hotkey path saves the lit status again and never resets it', async () => {
  const h = marked();
  await h.fn.clickStatus('passed', { key: true });
  assert.deepEqual(h.calls.setStatus.map((c) => c.status), ['passed']);
});

test('110c: another status still writes that status, and a pending test is marked as before', async () => {
  const h = marked();
  await h.fn.clickStatus('failed');
  assert.deepEqual(h.calls.setStatus.map((c) => c.status), ['failed']);
  const fresh = load();
  await fresh.fn.clickStatus('passed');
  assert.deepEqual(fresh.calls.setStatus.map((c) => c.status), ['passed']);
});

test('110d: an unset result writes no environment and uploads no log', async () => {
  const h = marked({ status: 'failed' });
  await h.fn.clickStatus('failed');
  assert.deepEqual(h.calls.setStatus.map((c) => c.status), ['pending']);
  assert.deepEqual(h.calls.envMeta, []);
  assert.deepEqual(h.calls.meta, []);
  assert.deepEqual(h.calls.logUploads, []);
});

test('110e: a reset queued offline says pending is queued and re-reads nothing', async () => {
  const h = marked();
  h.on.setStatus = async () => { throw Object.assign(new Error('offline'), { kind: 'network' }); };
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.enqueued.map((e) => e.status), ['pending']);
  assert.equal(h.lastLine().text, 'pending — queued offline, will sync when back online');
  assert.deepEqual(h.calls.refreshed, []);
});

test('110f: a locked result is not reset either', async () => {
  const h = marked({ load: { lock: LOCK } });
  await h.fn.clickStatus('passed');
  assert.deepEqual(h.calls.setStatus, []);
});

test('111: the lit button offers the reset; the lock reason outranks it', () => {
  const h = load({ records: [rec(7, { status: 'failed' })] });
  for (const [id, tip] of [['btnPassed', 'Passed (⌘⏎)'], ['btnFailed', 'Failed (⌘U)'], ['btnSkipped', 'Skipped (⌘I)']]) {
    delete h.node[id].dataset.baseTip;
    h.node[id].dataset.tip = tip;
  }
  h.gates.update();
  assert.deepEqual([h.node.btnPassed, h.node.btnFailed, h.node.btnSkipped].map((b) => b.dataset.tip),
    ['Passed (⌘⏎)', 'Reset to Pending', 'Skipped (⌘I)']);
  h.state.records[0].status = 'pending';
  h.gates.update();
  assert.equal(h.node.btnFailed.dataset.tip, 'Failed (⌘U)');
});

test('112: after a reset the latest test text is drawn, the run\'s frozen copy is not', async () => {
  const h = load({ records: [rec(7, { status: 'pending' })] });
  h.on.getTestrun = async () => ({ id: 7 }); // a pending testrun carries no frozen description
  h.on.getTest = async () => ({ description: 'Step one, as edited today' });
  const drawn = [];
  h.fn.applyExample = (d) => d;
  h.fn.renderSteps = (md, r) => { drawn.push([md, r.id]); };
  await h.fn.refreshDescription(h.state.records[0]);
  assert.deepEqual(h.calls.reads, [['testrun', 7], ['test', 700]]);
  assert.deepEqual(drawn, [['Step one, as edited today', 7]]);
});

test('112a: a tester who moved on, or marked it again meanwhile, keeps the screen they have', async () => {
  const h = load({ records: [rec(7, { status: 'pending' }), rec(8)] });
  h.on.getTest = async () => ({ description: 'new text' });
  const drawn = [];
  h.fn.applyExample = (d) => d;
  h.fn.renderSteps = (md) => { drawn.push(md); };
  const r = h.state.records[0];
  const moved = h.fn.refreshDescription(r);
  h.state.currentRecordId = 8;
  await moved;
  h.state.currentRecordId = 7;
  r.status = 'passed';
  await h.fn.refreshDescription(r);
  assert.deepEqual(drawn, []);
  r.status = 'pending';
  await h.fn.refreshDescription(r); // the same call on the screen it belongs to does draw
  assert.deepEqual(drawn, ['new text']);
});

test('111a: on a locked result the lit button keeps the lock reason, not the reset offer', () => {
  const h = load({ records: [rec(7, { status: 'failed' })], lock: LOCK });
  h.gates.update();
  assert.equal(h.node.btnFailed.dataset.tip, LOCK);
});
