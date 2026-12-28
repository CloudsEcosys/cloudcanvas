/**
 * Written by Richard Christopher, Copyright 2026 NeoTec, LLC
 *
 * The root: what `blit('#app')` does to its host. Two layers go inside it - the plane, carrying the camera
 * transform and every blit, and the screen-space overlay on top (existing layers are adopted) - and the frame
 * machinery lives on the host's state. The host is itself a blit (`app.blits` are the plane's direct blits); it
 * renders one blit as its world (`view`) and indexes its blits by id, parked ones included.
 */
import { Camera } from './camera.js';
import { CORE_CSS, CORE_STYLE_ID, OVERLAY_ATTR, PLANE_ATTR, injectStyle } from './css.js';
import { DEFAULT_HOST_RECT, createRoot, measureBlits, paintBlits, schedule } from './frame.js';
import { formatLayoutZoom, formatTransform3D } from './port.js';
import { BLIT_ATTR, MAX_DEPTH, ROOT_ATTR, isWithin, parentElementOf, rootOf, stateOf } from './state.js';
import { runTraits, stopTraits } from './use.js';

/** The existing direct child carrying `attribute`, or a fresh one appended. */
function adoptOrCreate(host, attribute) {
  const existing = host.querySelector(`:scope > [${attribute}]`);
  if (existing) return existing;
  const element = document.createElement('div');
  element.setAttribute(attribute, '');
  host.appendChild(element);
  return element;
}

/** Turn a host's state into a root - layers, camera, frame loop - kept as `state.root`. */
export function mountRoot(state) {
  const host = state.el;
  injectStyle(CORE_STYLE_ID, CORE_CSS);
  host.setAttribute(ROOT_ATTR, '');

  const plane = adoptOrCreate(host, PLANE_ATTR);
  const root = createRoot({ host, plane, overlay: adoptOrCreate(host, OVERLAY_ATTR), camera: new Camera() });
  const rect = host.getBoundingClientRect();
  root.hostRect = rect.width > 0 && rect.height > 0 ? rect : DEFAULT_HOST_RECT;
  root.demoted = new Set();
  // The root's own passes, registered before any hook: measure first, paint first, then the camera transform.
  root.hooks.read.add(() => {
    // What is measured while the plane is laid out below 1 (a blit added or changed) may hold text: check it again.
    if (root.measure.size && root.zoomed && root.zoomed < LAYOUT_ZOOM_FROM) root.recheck = true;
    measureBlits(root);
  });
  root.hooks.write.add((ctx) => { paintBlits(root); planePass(root, ctx); });
  // The tilt is about the host's centre: a resize re-reads the box next frame, as a camera move does.
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { root.applied = null; schedule(root); }).observe(host);

  state.root = root;
  return root;
}

/**
 * How long the camera stays still before the plane refocuses (ms). While it moves, the plane is one composited
 * layer (`will-change: transform`), so a pan or zoom stays cheap; once it rests, the hint goes and the plane redraws
 * at its scale, so text and lines are sharp at any zoom instead of a stretched bitmap.
 */
export const REFOCUS_MS = 150;

/**
 * A resting flat plane is laid out at its scale (CSS `zoom`) instead of scaled. Some engines never redraw a transformed
 * layer at a new scale: WebKitGTK drawing on the GPU shows an upscaled bitmap above 1 and an aliased, minified one
 * below it, at rest too (a live check on the GPU, 2026-11-24); a plane laid out with `zoom` paints at its real size
 * there and everywhere. Above `LAYOUT_ZOOM_FROM` that is always safe. Below it an engine may hold zoomed text at a
 * minimum size (WebKit: 9 px, its minimum logical font size, not exposed by WebKitGTK), which reflows it; so below it
 * the plane keeps the zoom only while none of its HTML text is held (`held`), checked at each rest and again whenever a
 * blit is measured or a view promoted under the zoom; else it stays scaled.
 */
export const LAYOUT_ZOOM_FROM = 1;

/**
 * Rewrite the plane's transform on the frames the camera moved; once it rests, refocus it. A 3D
 * camera writes the host's perspective and the plane's `preserve-3d` (`root.wrote3d`); a flat one clears only what
 * it wrote, so an author's own perspective stays.
 */
function planePass(root, { camera, cameraMoved, hostRect }) {
  const { x, y, scale, is3d } = camera;
  const style = root.plane.style;
  let zoom = root.zoomed;
  if (cameraMoved) {
    if (is3d || root.wrote3d) {
      root.host.style.perspective = camera.perspective ? `${camera.perspective}px` : '';
      style.transformStyle = is3d ? 'preserve-3d' : '';
      root.wrote3d = is3d;
    }
    // A pan can keep the existing layout zoom. A tilt or scale change cannot.
    if (is3d || zoom !== scale) zoom = 0;
    style.willChange = 'transform';
    armRefocus(root);
  } else if (root.refocusDue) {
    root.refocusDue = false;
    style.willChange = '';
    if (!is3d && scale !== 1) zoom = scale;
  } else if (!root.recheck) return;

  // Only remeasure when the effective layout zoom actually changes.
  if (root.recheck || zoom !== root.zoomed) {
    root.recheck = false;
    if (zoom && zoom < LAYOUT_ZOOM_FROM && held(root, zoom)) zoom = 0;
    style.zoom = zoom || '';
    if (zoom !== root.zoomed) {
      root.zoomed = zoom;
      remeasure(root);
    }
  }
  style.transform = is3d
    ? `matrix3d(${Array.from(camera.view(hostRect), (n) => +n.toFixed(6)).join(',')})`
    : zoom ? formatLayoutZoom(x, y, scale, cameraMoved) : formatTransform3D(x, y, 0, scale);
}

/**
 * Whether laying the plane out at `scale` holds any of its HTML text at a minimum size (WebKit holds text zoomed under
 * 9 px at 9 px, unless its own size is under 9 px): for each visible font size in the view, compare one sample at
 * the zoom against its size without it, so a held group is found whichever box it sits in. Only style is computed,
 * no layout; it leaves the plane at that zoom. SVG text is never held.
 */
function held(root, scale) {
  const plane = root.plane;
  const sizes = new Map();
  plane.style.zoom = '';
  const fontSize = (el) => parseFloat(getComputedStyle(el).fontSize);
  const walker = document.createTreeWalker(root.view ?? plane, 4);     // NodeFilter.SHOW_TEXT
  for (let node; (node = walker.nextNode());) {
    const el = node.parentElement;
    // Hidden text can retain its old computed size when the plane zoom changes.
    if (el instanceof HTMLElement && node.data.trim()
      && (el.checkVisibility?.() ?? getComputedStyle(el).display !== 'none') && !el.closest('[hidden]')) {
      sizes.set(fontSize(el), el);
    }
  }
  plane.style.zoom = scale;
  for (const [size, el] of sizes) if (fontSize(el) > size + 0.01) return true;
  return false;
}

/**
 * Every blit on the root measured again next frame. Laid out at another size, text of `line-height: normal` takes
 * its line boxes from the font at that size, so a box can differ by a layout pixel either side of the switch.
 */
function remeasure(root) {
  for (const element of root.plane.querySelectorAll(`[${BLIT_ATTR}]`)) {
    const state = stateOf(element);
    if (state) root.measure.add(state);
  }
  schedule(root);
}

/** After `REFOCUS_MS` without a camera move, mark the plane due and ask for a frame; its write phase refocuses. */
function armRefocus(root) {
  if (typeof setTimeout !== 'function') return;
  clearTimeout(root.refocusTimer);
  root.refocusTimer = setTimeout(() => {
    root.refocusTimer = null;
    root.refocusDue = true;
    schedule(root);
  }, REFOCUS_MS);
}

/** Join the root the element sits under; a top-level element moves onto the plane. Its traits start here. */
export function attachBlit(state) {
  const root = rootOf(state);
  if (parentElementOf(state.el) === root.host && state.el.parentElement !== root.plane) root.plane.appendChild(state.el);
  root.dirty.add(state);
  root.measure.add(state);
  indexBlit(root, state.el);
  if (root.view) demoteOne(root, state.el);
  schedule(root);
  runTraits(state);
}

/** The root a blit belongs to, read through anchors, so a parked blit's is found too. */
export function heldRootOf(element) {
  let node = element;
  for (let depth = 0; node && !stateOf(node)?.root && depth < MAX_DEPTH; depth += 1) node = parentElementOf(node);
  return stateOf(node)?.root ?? null;
}

/** Take `element` and every blit inside it, parked ones included, out of the root's frame, traits and index. */
export function releaseBlits(root, element) {
  for (const each of [element, ...element.querySelectorAll(`[${BLIT_ATTR}]`)]) {
    const state = stateOf(each);
    root.demoted?.delete(each);
    unindexBlit(root, each);
    root.dirty.delete(state);
    root.measure.delete(state);
    if (state) stopTraits(state);
  }
  // A parked blit hangs behind an anchor comment: no comment inside, nothing parked inside.
  if (!element.ownerDocument.createTreeWalker(element, 128).nextNode()) return;   // NodeFilter.SHOW_COMMENT
  for (const indexed of root.ids.values()) {
    if (!indexed.isConnected && isWithin(element, indexed)) unindexBlit(root, indexed);
  }
}

/** Index blit `element` under `id` (its own by default), replacing any entry it had; no id, no entry. */
export function indexBlit(root, element, id = element.id) {
  unindexBlit(root, element);
  const state = stateOf(element);
  if (!id || !state) return;
  root.ids.set(String(id), element);
  state.id = String(id);
}

/** Drop `element`'s entry, if it still holds it (a stale `state.id` then matches nothing). */
export function unindexBlit(root, element) {
  const id = stateOf(element)?.id;
  if (id && root.ids.get(id) === element) root.ids.delete(id);
}

/** The blit element indexed under `id`, else a `[data-blit]` under the host carrying it, else null. */
export function findBlit(root, id) {
  const key = String(id);
  return root.ids.get(key) ?? root.host?.querySelector(`[${BLIT_ATTR}][id="${key.replace(/["\\]/g, '\\$&')}"]`) ?? null;
}

/** Promote `element` as the rendered world; null or the host is the whole root. @returns {boolean} changed */
export function setViewRoot(root, element) {
  const next = element && element !== root.host ? element : null;
  if (next === root.view) return false;
  root.view = next;
  if (root.zoomed && root.zoomed < LAYOUT_ZOOM_FROM) root.recheck = true;
  root.chain = next ? new Set() : null;
  for (let node = next, depth = 0; node && depth < MAX_DEPTH; depth += 1, node = parentElementOf(node)) root.chain.add(node);
  return true;
}

/** Whether the view root lets `element` take part: inside it, or on the branch above it. */
export function allows(root, element) {
  return !root.view || root.chain.has(element) || isWithin(root.view, element);
}

/** Show what the last promotion hid, then hide the top of every branch the view root does not allow. */
export function demoteOthers(root) {
  for (const element of root.demoted) element.hidden = false;
  root.demoted.clear();
  if (!root.view) return;
  for (const element of root.host.querySelectorAll(`[${BLIT_ATTR}]`)) demoteOne(root, element);
}

/** Hide a disallowed blit whose parent is allowed; one hidden by its author stays the author's. */
function demoteOne(root, element) {
  if (element.hidden || allows(root, element) || !allows(root, parentElementOf(element))) return;
  element.hidden = true;
  root.demoted.add(element);
}
