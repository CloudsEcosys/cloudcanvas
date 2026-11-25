/**
 * Written by Richard Christopher, Copyright 2026 NeoTec, LLC
 *
 * The core in a real browser: a root with nested blits gets real layout, the
 * placement the handles claim is where Chromium draws it, a declared size is
 * the measured size, the scope offset is the one the child is drawn at, the
 * camera moves the plane, a camera resting above 1 lays the plane out at its scale with every box, size and hit
 * where the moving plane had them and every blit's bounds measured again to match, and a settled root asks for no
 * frame.
 *
 * Run with `npm run test:browser`; fails without Playwright unless CLOUDCANVAS_BROWSER_OPTIONAL=1 (then skipped whole).
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYWRIGHT_MISSING,
  frames,
  loadChromium,
  openFixturePage,
  startStaticServer
} from './harness.js';

const CORE_FIXTURE = '/tests/browser/fixtures/core.html';

const chromium = await loadChromium();

if (!chromium) {
  console.warn(PLAYWRIGHT_MISSING);
  test('browser core suite', { skip: 'playwright is not installed' }, () => {});
} else {
  registerSuite(chromium);
}

function registerSuite(launcher) {
  const ctx = { server: null, browser: null };

  before(async () => {
    ctx.server = await startStaticServer();
    ctx.browser = await launcher.launch();
  });

  after(async () => {
    if (ctx.browser) await ctx.browser.close();
    if (ctx.server) await ctx.server.close();
  });

  const groups = [nestedLayout, moveAndView, restAboveOne, panAtZoom, restBelowOne, heldBelowOne, restCostBelowOne,
    restCostAboveOne];
  for (const register of groups) register(ctx);
}

/** Registers: nested blits are laid out where their bounds say, at their declared size. */
function nestedLayout(ctx) {
  test('core - nested blits are laid out where their bounds say, at their declared size', async () => {
    const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
    await frames(page, 200);

    const state = await page.evaluate(() => {
      const { card, kid, grandkid } = window.__core;
      const box = (b) => {
        const rect = b.el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
      };
      return {
        card: { bounds: card.bounds, box: box(card), size: card.size, parent: card.parent === window.__core.app },
        kid: { bounds: kid.bounds, box: box(kid), size: kid.size, inScope: kid.el.parentElement.hasAttribute('data-scope') },
        grandkid: { bounds: grandkid.bounds, box: box(grandkid), inKid: grandkid.el.parentElement === kid.el },
        title: card.el.querySelector('[data-slot="title"]').textContent,
        label: kid.el.querySelector('[data-slot="label"]').textContent,
        blits: window.__core.app.blits.length
      };
    });

    assert.equal(state.card.parent, true);
    assert.equal(state.blits, 1);
    assert.equal(state.title, 'Card');
    assert.equal(state.label, 'kid');
    assert.deepEqual(state.card.size, { w: 240, h: 160 });
    assert.deepEqual(state.card.box, { x: 100, y: 100, w: 240, h: 160 });
    assert.deepEqual(state.card.bounds, { x: 100, y: 100, w: 240, h: 160 });

    // The kid sits in the card's scope well, whose offset the read phase measured.
    assert.equal(state.kid.inScope, true);
    assert.deepEqual(state.kid.size, { w: 60, h: 20 });
    assert.ok(state.kid.bounds.y > 110, `the scope offset was not measured: ${JSON.stringify(state.kid.bounds)}`);
    assert.deepEqual(state.kid.box, { x: state.kid.bounds.x, y: state.kid.bounds.y, w: 60, h: 20 });

    assert.equal(state.grandkid.inKid, true);
    assert.deepEqual(state.grandkid.box, { x: state.kid.box.x + 5, y: state.kid.box.y + 5, w: 10, h: 10 });
    assert.deepEqual(state.grandkid.bounds, { x: state.kid.bounds.x + 5, y: state.kid.bounds.y + 5, w: 10, h: 10 });

    assert.deepEqual(errors, []);
    await page.close();
  });
}

/** Registers: resting above 1, the plane is laid out at its scale; boxes, sizes and hits stay put. */
function restAboveOne(ctx) {
  test('core - resting above 1, the plane is laid out at its scale; boxes, sizes and hits stay put', async () => {
    const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
    await frames(page, 200);
    for (const scale of [2.5, 4]) {
      const [moving, resting] = await page.evaluate(placeAndRest, { x: 30, y: -40, scale });
      assert.deepEqual([moving.zoom, resting.zoom], ['', String(scale)], `${scale}: zoomed at rest only`);
      assertNear(moving.boxes.card, resting.boxes.card, 0.5, `${scale} card`);
      // The kid sits in the card's scope, under text of `line-height: normal`: its line boxes come from the font's
      // metrics at the size laid out, so at rest it may move by up to one layout px (`scale` px on screen).
      for (const id of ['kid', 'grandkid']) {
        assertNear(moving.boxes[id], resting.boxes[id], scale + 0.5, `${scale} ${id}`);
      }
      assert.deepEqual(resting.sizes.slice(0, 3), moving.sizes.slice(0, 3), 'offset sizes are layout units in both');
      assert.ok(Math.abs(resting.sizes[3] - moving.sizes[3]) <= 1, 'the scope offset, within one layout px');
      assert.deepEqual([moving.hit, resting.hit], ['kid', 'kid'], 'a point mapped through the camera lands on the kid');
      // Measured again at rest, bounds match what is drawn, to the whole layout pixel `offset*` reads in.
      for (const id of ['card', 'kid', 'grandkid']) {
        const near = id === 'card' ? 0.5 : scale / 2 + 0.5;
        assertNear(resting.claimed[id], resting.boxes[id], near, `${scale} ${id}: claimed at rest, drawn`);
      }
    }
    // With an explicit line height, text lays out alike at every size: nothing moves at all.
    await page.evaluate(() => document.head.append(Object.assign(document.createElement('style'),
      { textContent: '[data-type="card"] :is(h3, p) { line-height: 1.45; }' })));
    const [moving, resting] = await page.evaluate(placeAndRest, { x: 12, y: 8, scale: 3 });
    for (const id of ['card', 'kid', 'grandkid']) assertNear(moving.boxes[id], resting.boxes[id], 0.5, `3 ${id}`);
    assert.deepEqual(resting.sizes, moving.sizes);
    assert.deepEqual(errors, []);
    await page.close();
  });
}

/** Registers: a pan at a resting zoom keeps the plane laid out at its scale; every box moves by the pan. */
function panAtZoom(ctx) {
  test('core - a pan at a resting zoom keeps the plane laid out at its scale; every box moves by the pan', async () => {
    const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
    await frames(page, 200);
    const [, resting] = await page.evaluate(placeAndRest, { x: 30, y: -40, scale: 4 });
    const panning = await page.evaluate(panBy, 40);
    assert.equal(panning.zoom, '4', 'still laid out at its scale while it pans');
    const [at, down, depth] = panning.transform.match(/^translate3d\((.*)\)$/)[1].split(',').map(parseFloat);
    assert.deepEqual([at, down, depth], [17.5, -10, 0], 'a pan moves it as one layer, in its own zoomed units');
    for (const id of ['card', 'kid', 'grandkid']) {
      const moved = resting.boxes[id].map((value, k) => (k === 0 ? value + 40 : value));
      assertNear(panning.boxes[id], moved, 0.5, `${id} panned`);
    }
    assert.deepEqual(errors, []);
    await page.close();
  });
}

/** Registers: below 1, the plane is laid out at its scale unless its text is held. */
function restBelowOne(ctx) {
  // Chromium holds no zoomed text at a minimum size, so HTML is laid out below 1 there too; WebKit does (9 px), which
  // `hold` stands in for here, through `getComputedStyle` as WebKit reports it.
  test('core - below 1, the plane is laid out at its scale unless its text is held', async (t) => {
    const cases = [[false, false, '0.3'], [true, false, '0.3'], [true, true, ''], [false, true, '0.3']];
    for (const [html, hold, kept] of cases) {
      const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
      await frames(page, 200);
      const result = await smallRest(page, { html, hold, count: 3, scale: 0.3 });
      const what = `${html ? 'html' : 'svg'}${hold ? ', held' : ''}`;
      assert.equal(result.zoom, kept, `${what}: the zoom at rest`);
      result.moving.forEach((box, k) => assertNear(box, result.resting[k], 1, `${what} blit ${k}`));
      t.diagnostic(`${what}: ${kept ? 'laid out' : 'refused'}, the rest pass took ${result.restMs} ms`);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
}

/** Registers: below 1 with text held: a board at 0.45, 8 + 14 px at 0.6, a card added under the zoom. */
function heldBelowOne(ctx) {
  test('core - below 1 with text held: a board at 0.45, 8 + 14 px at 0.6, a card added under the zoom', async () => {
    const cases = [[{ title: 14, body: 14 }, 0.45, ''], [{ title: 8, body: 14 }, 0.6, ''],
      [{ title: 8, body: 8 }, 0.5, '0.5']];
    for (const [fonts, scale, kept] of cases) {
      const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
      await frames(page, 200);
      const result = await smallRest(page, { html: true, hold: true, count: 3, scale, fonts });
      assert.equal(result.zoom, kept, `${fonts.title} + ${fonts.body} px at ${scale}`);
      if (kept) assert.equal(await page.evaluate(addLate), '', 'a 14 px card added under the zoom drops it');
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
}

/** Registers: the rest of 500 blits at 0.3, laid out and refused (reported, not asserted). */
function restCostBelowOne(ctx) {
  test('core - the rest of 500 blits at 0.3, laid out and refused (reported, not asserted)', async (t) => {
    for (const [html, hold] of [[false, false], [true, false], [true, true]]) {
      const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
      await frames(page, 200);
      const result = await smallRest(page, { html, hold, count: 500, scale: 0.3 });
      const what = `500 ${html ? 'HTML cards' : 'SVG blits'}${hold ? ', held' : ''}`;
      t.diagnostic(`${what} at 0.3: zoom "${result.zoom}", the rest pass took ${result.restMs} ms, `
        + `the longest frame gap ${result.longest} ms`);
      assert.equal(result.zoom, hold ? '' : '0.3');
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
}

/** Registers: the rest frame of 500 blits at scale 3 (reported, not asserted). */
function restCostAboveOne(ctx) {
  test('core - the rest frame of 500 blits at scale 3 (reported, not asserted)', async (t) => {
    const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
    await frames(page, 200);
    const longest = await page.evaluate(restCost, { count: 500, scale: 3 });
    t.diagnostic(`the longest frame gap around the rest of 500 blits at scale 3: ${longest} ms`);
    assert.ok(Number.isFinite(longest));
    assert.deepEqual(errors, []);
    await page.close();
  });
}

/** Registers: a move lands next frame, view() moves the plane, and a settled root idles. */
function moveAndView(ctx) {
  test('core - a move lands next frame, view() moves the plane, and a settled root idles', async () => {
    const { page, errors } = await openFixturePage(ctx.browser, ctx.server.url, CORE_FIXTURE);
    await frames(page, 200);

    await page.evaluate(() => { window.__core.card.set({ x: 300, fill: { title: 'Moved' } }); });
    await frames(page, 100);
    const moved = await page.evaluate(() => {
      const rect = window.__core.card.el.getBoundingClientRect();
      return { x: rect.x, title: window.__core.card.el.querySelector('[data-slot="title"]').textContent };
    });
    assert.deepEqual(moved, { x: 300, title: 'Moved' });

    const viewed = await page.evaluate(() => {
      const { app, kid, stateOf } = window.__core;
      const resolved = app.view(kid);
      const root = stateOf(app.el).root;
      return { resolved, planeBefore: root.plane.style.transform };
    });
    assert.equal(viewed.resolved.scale, 2.5);
    await frames(page, 100);

    const settled = await page.evaluate(() => {
      const { app, kid, stateOf } = window.__core;
      const root = stateOf(app.el).root;
      const kidRect = kid.el.getBoundingClientRect();
      const host = app.el.getBoundingClientRect();
      return {
        plane: root.plane.style.transform,
        rafId: root.rafId,
        dirty: root.dirty.size,
        measure: root.measure.size,
        // The framed blit is centred in the host.
        kidCentre: { x: kidRect.x + kidRect.width / 2 - host.x, y: kidRect.y + kidRect.height / 2 - host.y },
        hostCentre: { x: host.width / 2, y: host.height / 2 }
      };
    });
    assert.match(settled.plane, /scale\(2\.5(000)?\)/);
    assert.ok(Math.abs(settled.kidCentre.x - settled.hostCentre.x) < 1);
    assert.ok(Math.abs(settled.kidCentre.y - settled.hostCentre.y) < 1);
    assert.equal(settled.rafId, null, 'a settled root still had a frame requested');
    assert.equal(settled.dirty, 0);
    assert.equal(settled.measure, 0);

    assert.deepEqual(errors, []);
    await page.close();
  });
}

/** Each of a box's numbers within `tolerance` of the other's. */
function assertNear(one, two, tolerance, what) {
  one.forEach((value, k) => assert.ok(Math.abs(value - two[k]) <= tolerance, `${what}: ${one} moving, ${two} at rest`));
}

/** In the page: the camera to `x, y, scale`; the boxes, sizes, zoom and hit one frame after the move, then at rest. */
async function placeAndRest(camera) {
  const { schedule } = await import('/core/frame.js');
  const { app, stateOf } = window.__core;
  const root = stateOf(app.el).root;
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const read = () => {
    const ids = ['card', 'kid', 'grandkid'];
    const box = (id) => {
      const r = document.getElementById(id).getBoundingClientRect();
      return [r.x, r.y, r.width, r.height];
    };
    const el = (id) => document.getElementById(id);
    const host = app.el.getBoundingClientRect();
    const kid = window.__core.kid.bounds;
    const at = [host.left + root.camera.x + (kid.x + kid.w / 2) * root.camera.scale,
      host.top + root.camera.y + (kid.y + kid.h / 2) * root.camera.scale];
    const { x: cx, y: cy, scale: s } = root.camera;
    const claimed = (id) => {
      const b = window.__core[id].bounds;
      return [host.left + cx + b.x * s, host.top + cy + b.y * s, b.w * s, b.h * s];
    };
    return {
      zoom: root.plane.style.zoom,
      claimed: Object.fromEntries(ids.map((id) => [id, claimed(id)])),
      boxes: Object.fromEntries(ids.map((id) => [id, box(id)])),
      sizes: [...ids.map((id) => [el(id).offsetWidth, el(id).offsetHeight]),
        el('card').querySelector('[data-scope]').offsetTop],
      hit: document.elementFromPoint(...at)?.closest('[data-blit]')?.id ?? null
    };
  };
  Object.assign(root.camera, camera);
  schedule(root);
  await frame();
  await frame();
  const moving = read();
  await new Promise((resolve) => setTimeout(resolve, 400));
  return [moving, read()];
}

/** In the page: `count` more blits, a zoom to `scale`, and the longest gap between frames over its rest. */
async function restCost({ count, scale }) {
  const { schedule } = await import('/core/frame.js');
  const { app, stateOf } = window.__core;
  const root = stateOf(app.el).root;
  for (let k = 0; k < count; k += 1) {
    const at = { x: (k % 25) * 260, y: Math.floor(k / 25) * 180 };
    app.blit({ type: 'card', ...at, fill: { title: `Card ${k}`, body: 'A body.' } });
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  Object.assign(root.camera, { scale });
  schedule(root);
  let longest = 0;
  let last = performance.now();
  const end = last + 600;
  await new Promise((resolve) => {
    const tick = (now) => {
      longest = Math.max(longest, now - last);
      last = now;
      if (now < end) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  return Math.round(longest);
}

/** In the page: the camera panned by `dx` over five frames; the plane's zoom, transform and boxes mid-pan. */
async function panBy(dx) {
  const { schedule } = await import('/core/frame.js');
  const { app, stateOf } = window.__core;
  const root = stateOf(app.el).root;
  for (let step = 0; step < 5; step += 1) {
    root.camera.x += dx / 5;
    schedule(root);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  const box = (id) => {
    const r = document.getElementById(id).getBoundingClientRect();
    return [r.x, r.y, r.width, r.height];
  };
  return { zoom: root.plane.style.zoom, transform: root.plane.style.transform,
    boxes: Object.fromEntries(['card', 'kid', 'grandkid'].map((id) => [id, box(id)])) };
}


/** The three page steps of a rest at a small scale (`setUpSmall`, `moveSmall`, `timeRest`) on `page`. */
async function smallRest(page, { scale, ...setup }) {
  await page.evaluate(setUpSmall, setup);
  const moving = await page.evaluate(moveSmall, scale);
  return { moving, ...(await page.evaluate(timeRest)) };
}

/**
 * In the page: the fixture's card taken away, `count` blits of SVG (or `html` cards, their title and body at the
 * `fonts` given) in its place, kept as `window.__small`. `hold`: zoomed text held as WebKit holds it, as
 * `getComputedStyle` reports it (9 px or more zoomed under 9 px is held at 9 px; under 9 px never), which Chromium,
 * holding nothing, does not do by itself.
 */
async function setUpSmall({ html, hold, count, fonts = {} }) {
  const { app, stateOf } = window.__core;
  const root = stateOf(app.el).root;
  window.__core.card.remove();
  const css = `[data-type="card"] h3 { font-size: ${fonts.title ?? 14}px } `
    + `[data-type="card"] p { font-size: ${fonts.body ?? 12}px }`;
  document.head.append(Object.assign(document.createElement('style'), { textContent: css }));
  if (hold) {
    const real = window.getComputedStyle;
    window.getComputedStyle = (el, pseudo) => {
      const [style, zoom] = [real(el, pseudo), Number(root.plane.style.zoom) || 1];
      const size = parseFloat(style.fontSize);
      return size >= 9 && size * zoom < 9 ? { fontSize: `${9 / zoom}px` } : style;
    };
  }
  const svg = '<svg width="200" height="60"><rect width="200" height="60" fill="#1e293b"/>'
    + '<text x="8" y="34" font-size="14" fill="#e2e8f0">Phase 1 · Foundation</text></svg>';
  const blits = Array.from({ length: count }, (_, k) => {
    const at = { x: 20 + (k % 25) * 220, y: 20 + Math.floor(k / 25) * 90 };
    const b = app.blit(html ? { type: 'card', ...at, fill: { title: `Card ${k}`, body: 'A body.' } } : at);
    if (!html) b.el.innerHTML = svg;
    return b;
  });
  window.__small = { app, root, blits };
  await new Promise((resolve) => setTimeout(resolve, 300));
}

/** In the page: the camera to `scale`; the first three boxes two frames into the move. */
async function moveSmall(scale) {
  const { schedule } = await import('/core/frame.js');
  const { root, blits } = window.__small;
  Object.assign(root.camera, { x: 10, y: 10, scale });
  schedule(root);
  for (let k = 0; k < 2; k += 1) await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  return blits.slice(0, 3).map((b) => {
    const r = b.el.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height];
  });
}

/** In the page: the rest timed (the write passes' longest, the longest frame gap over 600 ms); the zoom and boxes. */
async function timeRest() {
  const { root, blits } = window.__small;
  let [restMs, longest, last] = [0, 0, performance.now()];
  const passes = Array.from(root.hooks.write);
  root.hooks.write.clear();
  for (const fn of passes) {
    root.hooks.write.add((ctx) => {
      const start = performance.now();
      fn(ctx);
      restMs = Math.max(restMs, performance.now() - start);
    });
  }
  const end = last + 600;
  await new Promise((resolve) => {
    const tick = (now) => {
      [longest, last] = [Math.max(longest, now - last), now];
      if (now < end) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  const resting = blits.slice(0, 3).map((b) => {
    const r = b.el.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height];
  });
  return { zoom: root.plane.style.zoom, resting, restMs: Math.round(restMs * 10) / 10, longest: Math.round(longest) };
}

/** In the page: under a zoom kept below 1, one more card whose 14 px title would be held; the zoom three frames on. */
async function addLate() {
  const { app, root } = window.__small;
  const late = app.blit({ type: 'card', x: 600, y: 20, fill: { title: 'Late', body: 'A body.' } });
  late.el.querySelector('h3').style.fontSize = '14px';
  for (let k = 0; k < 3; k += 1) await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  return root.plane.style.zoom;
}
