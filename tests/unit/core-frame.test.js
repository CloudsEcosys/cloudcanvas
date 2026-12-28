/**
 * Written by Richard Christopher, Copyright 2026 NeoTec, LLC
 *
 * The core frame, observed at the DOM prototypes: reads before writes, an
 * idle root writes nothing and asks for no frame, ports run in the write
 * phase with their context, and `tick` hooks run in their phase.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { blit, type } from '../../core/index.js';
import { stateOf } from '../../core/state.js';
import { loopStep, runFrame, frameDelta, FRAME_MS, MAX_FRAME_DELTA_MS } from '../../core/frame.js';
import { LAYOUT_ZOOM_FROM, REFOCUS_MS } from '../../core/root.js';
import { installDomSpy } from '../helpers/dom-spy.js';
import { resetDocument } from '../helpers/dom.js';

const CARD_HTML = '<h3 data-slot="title"></h3><div data-scope></div>';

/**
 * A root with a nested scene, and a stubbed `requestAnimationFrame` so frames
 * run only when the test says so. The stub counts requests.
 */
function scene(t) {
  const requests = [];
  const realRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { requests.push(fn); return requests.length; };
  t.after(() => { globalThis.requestAnimationFrame = realRaf; resetDocument(); });

  const host = document.createElement('div');
  host.style.width = '1024px';
  host.style.height = '768px';
  document.body.appendChild(host);

  type('frame-card', { html: CARD_HTML, defaults: { w: 200, h: 100 } });
  const app = blit(host);
  const card = app.blit({ type: 'frame-card', x: 10, y: 10, fill: { title: 'Root' } });
  const kid = card.blit({ type: 'frame-card', x: 20, y: 20, fill: { title: 'Kid' } });
  return { app, card, kid, root: stateOf(host).root, requests };
}

/** Assert that no read follows the first write. */
function assertReadsBeforeWrites(entries) {
  const firstWrite = entries.findIndex((entry) => entry.kind === 'write');
  assert.ok(firstWrite >= 0, 'the frame wrote nothing');
  const lateReads = entries.slice(firstWrite).filter((entry) => entry.kind === 'read');
  assert.deepEqual(lateReads, [], 'a layout read happened after the first write');
}

test('frame - every layout read precedes the first write; the plane transform is last', (t) => {
  const { root, requests } = scene(t);
  assert.equal(requests.length, 1, 'building the scene asked for exactly one frame');

  const spy = installDomSpy();
  t.after(spy.restore);
  root.loop(16);

  const entries = spy.entries.slice();
  assert.equal(entries[0].kind, 'read');
  assert.equal(entries[0].name, 'getBoundingClientRect');
  assert.ok(entries.some((entry) => entry.kind === 'read' && entry.name === 'offsetWidth'));
  assert.ok(entries.some((entry) => entry.kind === 'read' && entry.name === 'offsetLeft'), 'the scope offset was not read');
  assertReadsBeforeWrites(entries);

  const writes = entries.filter((entry) => entry.kind === 'write').map((entry) => entry.name);
  assert.equal(writes[writes.length - 1], 'style.transform', 'the plane transform is the last write');
  assert.equal(root.plane.style.transform, 'translate3d(0.00px, 0.00px, 0.00px)');
});

test('frame - the plane composites while the camera moves, and refocuses once it rests', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root } = scene(t);
  root.loop(16);
  assert.equal(root.plane.style.willChange, 'transform', 'a moving camera keeps the plane one layer');
  t.mock.timers.tick(149);
  root.loop(32);
  assert.equal(root.plane.style.willChange, 'transform', 'not before it has rested');
  t.mock.timers.tick(1);
  root.loop(48);
  assert.equal(root.plane.style.willChange, '', 'at rest the hint goes, so the plane redraws sharp at its scale');
});

/** The plane's zoom, transform and layer hint, as written. */
const planeStyle = (root) => [root.plane.style.zoom, root.plane.style.transform, root.plane.style.willChange];

test('frame - a flat camera resting above 1 is laid out at its scale; the next move scales one layer again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root } = scene(t);
  Object.assign(root.camera, { x: 40, y: -20, scale: 4 });
  root.loop(16);
  assert.deepEqual(planeStyle(root), ['', 'translate3d(40.00px, -20.00px, 0.00px) scale(4.0000)', 'transform'],
    'while it moves the plane is one scaled layer');
  t.mock.timers.tick(REFOCUS_MS);
  root.loop(32);
  assert.deepEqual(planeStyle(root), ['4', 'translate(10.0000px, -5.0000px)', ''],
    'at rest it is laid out at its scale, its translate in its own zoomed units');
  assert.equal(root.zoomed, 4);

  root.camera.scale = 3;
  root.loop(48);
  assert.deepEqual(planeStyle(root), ['', 'translate3d(40.00px, -20.00px, 0.00px) scale(3.0000)', 'transform'],
    'a zoom clears the zoom and scales one layer again');
  assert.equal(root.zoomed, 0);
});

test('frame - a pan of a plane laid out at its scale keeps the zoom, moves one layer, measures nothing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root } = scene(t);
  Object.assign(root.camera, { x: 40, y: -20, scale: 4 });
  root.loop(16);
  t.mock.timers.tick(REFOCUS_MS);
  root.loop(32);
  root.loop(48);                        // the re-measure after the switch
  const spy = installDomSpy();
  t.after(spy.restore);
  root.camera.x = 60;
  root.loop(64);
  assert.deepEqual(planeStyle(root), ['4', 'translate3d(15.0000px, -5.0000px, 0px)', 'transform'],
    'while it pans, the plane stays laid out at its scale, one layer');
  root.loop(80);
  assert.ok(!spy.entries.some((entry) => entry.name === 'offsetHeight'), 'a pan changes no layout: no re-measure');
  t.mock.timers.tick(REFOCUS_MS);
  root.loop(96);
  assert.deepEqual(planeStyle(root), ['4', 'translate(15.0000px, -5.0000px)', ''], 'at rest again, the 2D translate');
  root.loop(112);
  assert.ok(!spy.entries.some((entry) => entry.name === 'offsetHeight'), 'the same scale: nothing to measure again');
});

/**
 * WebKit's hold on zoomed text, as `getComputedStyle` reports it: text of 9 px or more, zoomed under 9 px, is held at
 * 9 px (its computed size, in its own units, 9 / zoom); text under 9 px never is. happy-dom holds nothing.
 */
function holdText(t, root) {
  const real = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (element) => {
    const size = parseFloat(element.style.fontSize) || 16;
    // A box outside layout can keep its unzoomed computed size in WebKit.
    const display = real(element).display;
    const hidden = element.closest('[hidden]') || display === 'none';
    const zoom = hidden ? 1 : Number(root.plane.style.zoom) || 1;
    return { display, fontSize: `${size >= 9 && size * zoom < 9 ? 9 / zoom : size}px` };
  };
  t.after(() => { globalThis.getComputedStyle = real; });
}

/** Rest the camera at `camera`: one moving frame, then the refocus. */
function rester(t, root) {
  let now = 16;
  return (camera) => {
    Object.assign(root.camera, camera);
    root.loop((now += 16));
    t.mock.timers.tick(REFOCUS_MS);
    root.loop((now += 16));
    return now;
  };
}

const scaled = (s) => ['', `translate3d(5.00px, 5.00px, 0.00px) scale(${s.toFixed(4)})`, ''];

test('frame - below LAYOUT_ZOOM_FROM a resting plane is laid out at its scale unless its text is held', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, card } = scene(t);
  const rest = rester(t, root);
  rest({ x: 5, y: 5, scale: 1 });
  assert.deepEqual(planeStyle(root), ['', 'translate3d(5.00px, 5.00px, 0.00px)', ''], 'at 1: nothing to lay out');
  rest({ scale: 0.3 });
  assert.deepEqual(planeStyle(root), ['0.3', 'translate(16.6667px, 16.6667px)', ''], 'nothing held: laid out');
  assert.equal(root.zoomed, 0.3);

  // The board QA found: two groups at 14 px, the first in a box of a declared size that never moves. Its computed
  // size shows the hold, whatever its box does.
  holdText(t, root);
  for (const el of card.el.querySelectorAll('[data-slot="title"]')) el.style.fontSize = '14px';
  rest({ scale: 0.45 });
  assert.deepEqual(planeStyle(root), scaled(0.45), 'held at 0.45: taken back at once, the plane stays scaled');
  assert.equal(root.zoomed, 0);

  rest({ scale: 4, perspective: 1000, rotateX: 20 });
  assert.equal(root.plane.style.zoom, '', 'a tilted plane is never zoomed');
  assert.match(root.plane.style.transform, /^matrix3d\(/);
});

test('frame - below 1, text under 9 px is never held, but 14 px beside it is: the plane stays scaled', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, card, kid } = scene(t);
  const rest = rester(t, root);
  holdText(t, root);
  const title = (b) => b.el.querySelector('[data-slot="title"]');
  title(card).style.fontSize = '8px';
  title(kid).style.fontSize = '8px';
  rest({ x: 5, y: 5, scale: 0.5 });
  assert.deepEqual(planeStyle(root), ['0.5', 'translate(10.0000px, 10.0000px)', ''], '8 px alone: laid out');
  title(kid).style.fontSize = '14px';
  rest({ scale: 0.6 });
  assert.deepEqual(planeStyle(root), scaled(0.6), '8 and 14 px: the 14 px is held, so the plane stays scaled');
});

test('frame - demoted worlds and hidden slots cannot mask visible text of the same size', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, root, card } = scene(t);
  const world = app.blit({ type: 'frame-card', fill: { title: 'Visible' } });
  app.root = world;
  assert.ok(card.el.hidden);
  for (const title of root.plane.querySelectorAll('h3')) title.style.fontSize = '15px';
  const title = world.el.querySelector('h3');
  const hidden = title.cloneNode(true);
  hidden.style.display = 'none';
  title.before(hidden);
  const concealed = title.cloneNode(true);
  concealed.hidden = true;
  title.after(hidden.cloneNode(true), concealed);
  holdText(t, root);
  const rest = rester(t, root);
  rest({ x: 5, y: 5, scale: 0.445 });
  assert.deepEqual(planeStyle(root), scaled(0.445), 'the visible 15 px text would be held');
  rest({ scale: 0.6 });
  assert.equal(root.plane.style.zoom, '0.6', '15 px at 0.6 is not held');
  for (const slot of world.el.querySelectorAll('h3')) slot.checkVisibility = undefined;
  rest({ scale: 0.45 });
  assert.deepEqual(planeStyle(root), scaled(0.45), 'the visibility fallback also skips hidden samples');
});

test('frame - promoting a view at a settled zoom checks its text without a camera move or resize', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, root, card, kid } = scene(t);
  card.el.querySelector('h3').style.fontSize = '15px';
  kid.el.querySelector('h3').style.fontSize = '8px';
  app.root = kid;
  holdText(t, root);
  const now = rester(t, root)({ x: 5, y: 5, scale: 0.445 });
  root.loop(now + 16);
  assert.equal(root.plane.style.zoom, '0.445', 'only the 8 px view participates');
  app.root = card;
  assert.equal(root.measure.size, 0);
  root.loop(now + 32);
  assert.deepEqual(planeStyle(root), scaled(0.445), 'the newly promoted 15 px view drops layout zoom');
});

test('frame - a blit added under a zoom kept below 1 is checked again: held text drops the zoom', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, root, card, kid } = scene(t);
  const rest = rester(t, root);
  holdText(t, root);
  for (const b of [card, kid]) b.el.querySelector('[data-slot="title"]').style.fontSize = '8px';
  let now = rest({ x: 5, y: 5, scale: 0.5 });
  root.loop((now += 16));                // the re-measure after the switch: nothing held
  assert.equal(root.plane.style.zoom, '0.5');
  const late = app.blit({ type: 'frame-card', x: 300, y: 10, fill: { title: 'Late' } });
  late.el.querySelector('[data-slot="title"]').style.fontSize = '14px';
  root.loop((now += 16));
  assert.deepEqual(planeStyle(root), scaled(0.5), 'its 14 px text would be held: the plane is scaled again');
  assert.equal(root.zoomed, 0);
});

test('frame - the rest frame writes the zoom, the translate last; one frame re-measures, then the root idles', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, requests } = scene(t);
  Object.assign(root.camera, { scale: 2.5 });
  root.loop(16);
  root.loop(32);
  t.mock.timers.tick(REFOCUS_MS);
  const spy = installDomSpy();
  t.after(spy.restore);
  root.loop(48);
  const writes = spy.entries.filter((entry) => entry.kind === 'write').map((entry) => entry.name);
  assert.ok(writes.includes('style.zoom') && writes.indexOf('style.zoom') < writes.lastIndexOf('style.transform'),
    JSON.stringify(writes));
  assert.equal(writes[writes.length - 1], 'style.transform', 'the plane transform is the last write');
  spy.entries.length = 0;
  root.loop(64);
  assert.ok(spy.entries.some((entry) => entry.kind === 'read' && entry.name === 'offsetHeight'),
    'the frame after re-measures every blit: laid out at its scale, a box can differ by a layout pixel');
  assert.deepEqual(spy.entries.filter((entry) => entry.kind === 'write'), [], 'a measuring frame only reads');
  spy.entries.length = 0;
  const asked = requests.length;
  for (let frame = 0; frame < 3; frame += 1) loopStep(root, 80 + frame * 16);
  assert.deepEqual(spy.entries, [], 'then a rested, zoomed plane touches nothing more');
  assert.equal(requests.length, asked, 'and asks for no frame');
});

test('frame - a settled root makes zero writes, zero reads, and requests no frame', (t) => {
  const { root, requests, card } = scene(t);
  root.loop(16);
  root.loop(32);
  // The first frame wrote sizes, so the second re-measured; both asked for another.
  const asked = requests.length;

  const spy = installDomSpy();
  t.after(spy.restore);
  for (let frame = 0; frame < 5; frame += 1) {
    loopStep(root, 48 + frame * 16);
    assert.deepEqual(spy.entries, [], `frame ${frame} touched the DOM`);
  }
  assert.equal(requests.length, asked, 'an idle root asked for a frame');
  assert.equal(root.rafId, null);
  assert.equal(root._lastTs, null, 'the clock is reset when the loop goes idle');

  // Waking: one set, one request, one frame with one transform write, idle again.
  card.set({ x: 15 });
  assert.equal(requests.length, asked + 1);
  spy.clear();
  loopStep(root, 200);
  assert.deepEqual(spy.writes().map((entry) => entry.name), ['style.transform']);
  assert.deepEqual(spy.reads(), []);
  assert.equal(requests.length, asked + 1, 'a frame with nothing left asked for another');
});

test('frame - fill and data writes land at once and queue one re-measure, no late reads', (t) => {
  const { root, card } = scene(t);
  root.loop(16);
  root.loop(32);
  const spy = installDomSpy();
  t.after(spy.restore);

  card.set({ fill: { title: 'Changed' }, tone: 'warm' });
  assert.deepEqual(spy.writes().map((entry) => entry.name), ['textContent', 'setAttribute']);

  spy.clear();
  runFrame(root, 1);
  assert.ok(spy.reads().every((entry) => entry.name.startsWith('offset')));
  assert.ok(spy.reads().length > 0, 'the content change queued no measurement');
  assert.deepEqual(spy.writes(), []);
  assertReadsBeforeWrites([...spy.reads(), { kind: 'write' }]);
});

test('frame - a custom port runs in the write phase with {changed, first, camera}', (t) => {
  const { app, root } = scene(t);
  const calls = [];
  const port = (b, ctx) => calls.push({ b, changed: Array.from(ctx.changed), first: ctx.first, camera: ctx.camera });

  const drawn = app.blit({ port, x: 1, y: 2, tone: 'x' });
  // Built detached: the port already ran once, with no camera and everything changed.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].b, drawn);
  assert.equal(calls[0].first, true);
  assert.equal(calls[0].camera, null);
  assert.deepEqual(calls[0].changed.sort(), ['port', 'tone', 'x', 'y']);
  assert.equal(drawn.el.style.transform, '', 'the default port did not run alongside a custom one');

  drawn.set({ x: 3, tone: 'y', w: 40 });
  assert.equal(calls.length, 1, 'an attached blit waits for the frame');
  const spy = installDomSpy();
  t.after(spy.restore);
  runFrame(root, 1);

  assert.equal(calls.length, 2);
  assert.equal(calls[1].first, false);
  assert.equal(calls[1].camera, root.camera);
  assert.deepEqual(calls[1].changed.sort(), ['tone', 'w', 'x']);
  assert.ok(root.measure.has(stateOf(drawn.el)), 'a written size is re-read next frame');
  assert.deepEqual(spy.writes().filter((entry) => entry.target === 'div' && entry.name !== 'style.transform'), []);
});

test('frame - a port that throws is dropped for the default port; the frame and the next ones go on', (t) => {
  const { app, root } = scene(t);
  const broken = app.blit({ x: 1, y: 2 });
  const fine = app.blit({ x: 5, y: 6 });
  broken.set({ port: () => { throw new Error('not a port'); } });
  fine.set({ x: 7 });
  assert.doesNotThrow(() => runFrame(root, 1));
  assert.equal(broken.el.style.transform, 'translate3d(1.00px, 2.00px, 0.00px)', 'painted by the default port');
  assert.equal(fine.el.style.transform, 'translate3d(7.00px, 6.00px, 0.00px)', 'the rest of the frame ran');
  assert.equal(broken.spec.port, undefined, 'the broken port is gone');
  broken.set({ x: 3 });
  runFrame(root, 1);
  assert.equal(broken.el.style.transform, 'translate3d(3.00px, 2.00px, 0.00px)');
});

test('frame - a blit removed after it was queued, even mid write phase, is not painted', (t) => {
  const { app, root } = scene(t);
  const painted = [];
  let doomed = null;
  const remover = app.blit({ x: 1, port: () => { painted.push('remover'); if (doomed) doomed.remove(); } });
  doomed = app.blit({ x: 2, port: () => painted.push('doomed') });

  // Both queued, remover first: its port takes doomed out of the pass it is in.
  painted.length = 0;
  runFrame(root, 1);
  assert.deepEqual(painted, ['remover']);
  assert.equal(doomed.el.isConnected, false);

  // Removed behind the handle's back by a read hook: skipped as well.
  const loose = app.blit({ x: 3, port: () => painted.push('loose') });
  app.tick(() => loose.el.remove(), 'read');
  painted.length = 0;
  runFrame(root, 1);
  assert.deepEqual(painted, []);
  assert.equal(root.dirty.size, 0);
  assert.equal(remover.el.isConnected, true);
});

test('tick - hooks run in their phase, receive the frame context, and come off', (t) => {
  const { app, root, requests } = scene(t);
  root.loop(16);
  root.loop(32);
  const order = [];
  const asked = requests.length;

  const offRead = app.tick((ctx) => order.push(['read', ctx.dt, ctx.camera === root.camera, ctx.hostRect]), 'read');
  app.tick(() => order.push(['write']));
  assert.equal(requests.length, asked + 1, 'a new hook asks for a frame');
  assert.throws(() => app.tick(() => {}, 'paint'), /unknown phase "paint"/);
  assert.throws(() => app.tick('fn'), /expected a function/);

  runFrame(root, 0.5);
  assert.deepEqual(order, [['read', 0.5, true, root.hostRect], ['write']]);

  offRead();
  order.length = 0;
  runFrame(root, 1);
  assert.deepEqual(order, [['write']]);
});

test('clock - frameDelta is the rAF-timestamp delta in reference frames, capped, on any clock', () => {
  const clock = { _lastTs: null };
  assert.equal(frameDelta(clock, 100), 1);
  assert.equal(clock._lastTs, 100);
  assert.equal(frameDelta(clock, 100 + FRAME_MS), 1);
  assert.equal(frameDelta(clock, 90), 0);
  assert.equal(frameDelta(clock, 5000), MAX_FRAME_DELTA_MS / FRAME_MS);
  assert.equal(frameDelta(clock, NaN), 1);
  assert.equal(clock._lastTs, null);
});
