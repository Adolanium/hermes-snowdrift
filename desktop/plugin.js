/**
 * Snowdrift: it snows in Hermes Desktop. Flakes drift over a moonlit winter
 * night behind the window, settle into a drift on top of the message box, and
 * fall away when you brush through them or click them.
 *
 * One theme, light and dark, registered through the Desktop plugin SDK. Type
 * stays the app's own and the plugin makes no network requests.
 * A command in the palette turns the snow off and on and leaves the scene; the
 * choice is kept in the plugin's own storage.
 *
 * Two layers, both the plugin's own elements in <body>:
 *   - the sky behind the window: one opaque WebGL canvas with the scene (moon,
 *     snowy ridges, a few pines) and the falling snow, so it never crosses
 *     your text;
 *   - a thin layer in front that carries only the drift on the message box and
 *     the snow you knock off it.
 * The layers never take the pointer: the app underneath works as before. The one
 * press the theme keeps is on bare snow, where there is nothing to click or read.
 *
 * It is built to stay out of the app's way. A flake's path is a formula of
 * time that the GPU evaluates, and the sky is drawn by a worker, so falling
 * snow takes no time from the app's main thread. The drift is a height field
 * along the box's top edge: snow arrives at the rate the flakes cross it, snow
 * steeper than it can hold slides sideways, and snow you brush away falls in
 * front of the box. Its picture is cached, and it is worked on every frame
 * only while something is moving.
 *
 * The look leans on app markup in two ways, neither SDK API: the CSS clears the
 * app's surfaces (--portal-* / --ui-* tokens, data-slot names) so the scene
 * shows through, and the script finds the message box by
 * [data-slot="composer-surface"] (and the tray above it by
 * [data-slot="composer-status-stack"]). If a Desktop update renames one, that piece
 * falls back to the plain palette or the drift does not appear; nothing breaks.
 * Built against Hermes Desktop at hermes-agent 2e0157dd93 (2026-12-08).
 */

import { host, PALETTE_AREA, THEMES_AREA } from '@hermes/plugin-sdk'

const PLUGIN = { id: 'snowdrift', name: 'Snowdrift' }

const NAME = 'snowdrift'
const VERSION = '0.1.7'

// What the sky did, with seconds since the plugin loaded. The console of a
// packaged app is hard to reach, so the palette's "Copy sky report" hands this
// over instead. The first lines and the newest ones are kept.
const journal = []
const jot = text => {
  journal.push(`${(performance.now() / 1000).toFixed(1)}s ${text}`)

  if (journal.length > 90) {
    journal.splice(30, 1)
  }
}

// The theme itself, or an accent retint of it: picking an accent colour renames
// the active theme to `snowdrift-accent-<hex>`.
const T = `:root:is([data-hermes-theme="${NAME}"], [data-hermes-theme^="${NAME}-accent-"])`
const isSnowdrift = name => name === NAME || name.startsWith(`${NAME}-accent-`)

// What marks an empty chat: classic's intro, or the redesign's centred landing.
// The script looks for it a few times a second; the CSS never asks, because a
// :has() on the root would be re-checked on every change to the page.
const EMPTY_MARK = '[data-slot="aui_intro"], [data-chat-landing="true"]'

const COMPOSER = '[data-slot="composer-surface"]'

// The tray of subagents, to-dos and queued messages that opens on top of the
// message box. While it is open, its top edge is the ledge the snow lies on.
const DOCK = '[data-slot="composer-dock"]'
const TRAY = '[data-slot="composer-status-stack"] > div'

// What keeps its own press, also where snow lies over it.
const CONTROLS =
  'a, button, input, select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [draggable="true"], [role="button"], [role="menuitem"], [role="tab"], [role="menu"], [role="listbox"], [role="dialog"], [role="link"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"], [role="slider"], [role="separator"], [tabindex]:not([tabindex="-1"]), img, video, canvas, [data-slot="composer-drag-region"], [data-md-col-handle]'

// What is waiting for the next press while it is open. Not every menu takes the
// pointer from the page: the model picker leaves it as it is.
const OPEN = '[role="menu"][data-state="open"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [data-slot="composer-completion-drawer"]'

// The element whose top edge carries the drift of a message box, and where it is.
const ledgeOf = el => {
  const box = el.getBoundingClientRect()
  const tray = el.closest(DOCK)?.querySelector(TRAY)

  if (tray) {
    const rect = tray.getBoundingClientRect()

    // open, and sitting on the box (not mid-way through folding away)
    if (rect.height > 6 && rect.width > 120 && Math.abs(rect.bottom - box.top) < 14) {
      return { el: tray, rect }
    }
  }

  return { el, rect: box }
}

// The Webapp's UI scale is CSS zoom on <html> (documentElement.style.zoom):
// under it a measured box is in screen px while every CSS length and canvas
// pixel is in layout px, so a measurement is divided by this before use. The
// desktop app zooms natively and reports 1 here.
const pageScale = () => {
  const zoom = document.documentElement.currentCSSZoom

  if (Number.isFinite(zoom) && zoom > 0) {
    return zoom
  }

  const css = parseFloat(getComputedStyle(document.documentElement).zoom)

  return css > 0 ? css : 1
}

const layoutRect = (rect, scale) =>
  scale === 1
    ? rect
    : {
        left: rect.left / scale,
        top: rect.top / scale,
        right: rect.right / scale,
        bottom: rect.bottom / scale,
        width: rect.width / scale,
        height: rect.height / scale
      }

/* ── Settings ────────────────────────────────────────────────────────────── */

const SNOW = {
  area: 5200, // one flake per this many square px of window
  maxFlakes: 420,
  // Every frame the theme causes costs the app about the same, however little
  // of the window changes, so the budget is frames, not pixels.
  fps: 24, // frames a second for the falling snow; each flake is blurred along its path so this reads as smooth
  shutter: 0.5, // how much of a frame's travel a flake is smeared over
  lull: 40, // seconds without touching Hermes before the snowfall dies away and costs nothing; 0 = never
  lullAway: 4, // the same, once Hermes is no longer the front app
  skyScale: 1.5, // most device pixels per CSS px the sky is drawn at; it is soft, so a Retina display does not need 2
  fallMin: 20, // px/s, the farthest flakes
  fallMax: 92, // px/s, the nearest
  wind: 16, // px/s, how hard the slow gusts push
  landFrom: 0.34, // flakes nearer than this depth (0 far, 1 near) can settle

  col: 2, // px per column of the drift
  depth: 17, // px, a typical full drift; each column's own limit varies around it
  flake: 20, // px² of snow one settled flake adds
  slope: 1.05, // steepest the drift holds, rise over run
  brush: 13, // px, radius of the pointer as it passes through
  gravity: 1150, // px/s², for snow knocked loose
  maxLoose: 260 // falling clumps and powder alive at once
}

// Colours the canvases paint with. Everything else comes from the theme below.
const INK = {
  dark: {
    sky: ['#0b1224', '#080c18', '#05070d'],
    moon: '#eaf2ff',
    halo: '150, 185, 255',
    star: '214, 228, 255',
    ridges: [
      ['#1a2640', '#0e1526'],
      ['#22304f', '#0c1220'],
      ['#2b3c61', '#0a0e1a']
    ],
    rim: 'rgba(206, 226, 255, 0.34)',
    pine: '#070b15',
    pineSnow: 'rgba(214, 230, 255, 0.62)',
    flake: '255, 255, 255',
    driftTop: '#ffffff',
    driftBase: '#bcd0ec',
    driftGlow: 'rgba(170, 205, 255, 0.4)',
    driftEdge: 'rgba(255, 255, 255, 0.95)',
    driftLine: null,
    contact: 'rgba(40, 62, 100, 0.55)',
    loose: '244, 249, 255',
    looseLine: null
  },
  light: {
    sky: ['#aebfd4', '#c6d3e1', '#dfe7ef'],
    moon: '#ffffff',
    halo: '255, 255, 255',
    star: '255, 255, 255',
    ridges: [
      ['#e3eaf2', '#cbd7e4'],
      ['#edf2f7', '#c4d1e0'],
      ['#f7f9fc', '#bccbdc']
    ],
    rim: 'rgba(255, 255, 255, 0.9)',
    pine: '#5f7690', // misty, so sidebar labels stay readable over the trees
    pineSnow: 'rgba(255, 255, 255, 0.85)',
    flake: '255, 255, 255',
    driftTop: '#ffffff',
    driftBase: '#a9bed8',
    driftGlow: 'rgba(38, 66, 104, 0.4)',
    driftEdge: 'rgba(255, 255, 255, 1)',
    driftLine: 'rgba(84, 112, 150, 0.5)',
    contact: 'rgba(60, 88, 126, 0.55)',
    loose: '255, 255, 255',
    looseLine: 'rgba(84, 112, 150, 0.45)'
  }
}

/* ── Small maths ─────────────────────────────────────────────────────────── */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
const lerp = (a, b, t) => a + (b - a) * t
const rand = (lo, hi) => lo + Math.random() * (hi - lo)

// A repeatable random stream, so the ridges and trees are the same on every draw.
function seeded(seed) {
  let s = seed >>> 0

  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const hash1 = n => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453

  return s - Math.floor(s)
}

// Smooth 1D noise in [0, 1].
const noise1 = x => {
  const i = Math.floor(x)
  const f = x - i
  const u = f * f * (3 - 2 * f)

  return lerp(hash1(i), hash1(i + 1), u)
}

const fbm1 = x => (noise1(x) * 4 + noise1(x * 2.13 + 9.7) * 2 + noise1(x * 4.31 + 3.1)) / 7

/* ── The scene behind the window ─────────────────────────────────────────── */

const ridgeY = (x, w, h, k) => {
  const base = h * (0.82 + k * 0.062)
  const amp = h * (0.15 - k * 0.03)

  return base - amp * fbm1((x / Math.max(w, 900)) * (2.6 + k * 1.1) + k * 17.3)
}

function pine(g, x, y, size, ink, lit) {
  const tiers = 5

  g.fillStyle = ink.pine
  g.fillRect(x - size * 0.03, y - size * 0.1, size * 0.06, size * 0.14)

  for (let i = 0; i < tiers; i++) {
    const t = i / (tiers - 1)
    const top = y - size + t * size * 0.62
    const bottom = top + size * (0.26 + t * 0.06)
    const half = size * (0.07 + t * 0.2)

    // a bough: a triangle with a drooping, scalloped hem
    g.fillStyle = ink.pine
    g.beginPath()
    g.moveTo(x, top)
    g.lineTo(x + half, bottom)
    g.quadraticCurveTo(x + half * 0.5, bottom - size * 0.05, x, bottom - size * 0.015)
    g.quadraticCurveTo(x - half * 0.5, bottom - size * 0.05, x - half, bottom)
    g.closePath()
    g.fill()

    // snow lying along the side that faces the moon
    g.fillStyle = ink.pineSnow
    g.beginPath()
    g.moveTo(x, top)
    g.lineTo(x + lit * half, bottom)
    g.quadraticCurveTo(x + lit * half * 0.5, bottom - size * 0.075, x + lit * half * 0.12, top + size * 0.11)
    g.closePath()
    g.fill()
  }
}

function paintScene(g, w, h, dark, quiet) {
  const ink = dark ? INK.dark : INK.light
  const r = seeded(20261208)

  const sky = g.createLinearGradient(0, 0, 0, h)
  sky.addColorStop(0, ink.sky[0])
  sky.addColorStop(0.55, ink.sky[1])
  sky.addColorStop(1, ink.sky[2])
  g.fillStyle = sky
  g.fillRect(0, 0, w, h)

  const mx = w * 0.79
  const my = h * 0.2

  if (dark) {
    const count = Math.round((w * h) / 7000)

    for (let i = 0; i < count; i++) {
      const x = r() * w
      const y = r() * r() * h * 0.78
      const big = r() > 0.92

      g.fillStyle = `rgba(${ink.star}, ${(0.12 + r() * 0.5) * (big ? 1.25 : 1)})`
      g.beginPath()
      g.arc(x, y, big ? 1.1 : 0.45 + r() * 0.4, 0, 6.2832)
      g.fill()
    }
  }

  // the moon's light spreading through the snowy air, then the moon
  const halo = g.createRadialGradient(mx, my, 0, mx, my, Math.max(w, h) * 0.5)
  halo.addColorStop(0, `rgba(${ink.halo}, ${dark ? 0.22 : 0.7})`)
  halo.addColorStop(0.12, `rgba(${ink.halo}, ${dark ? 0.1 : 0.4})`)
  halo.addColorStop(0.45, `rgba(${ink.halo}, ${dark ? 0.035 : 0.15})`)
  halo.addColorStop(1, `rgba(${ink.halo}, 0)`)
  g.fillStyle = halo
  g.fillRect(0, 0, w, h)

  // the disc itself only on an empty chat: dimmed behind a page it is a grey dot
  if (dark && !quiet) {
    const disc = g.createRadialGradient(mx - 3, my - 3, 1, mx, my, 15)
    disc.addColorStop(0, '#ffffff')
    disc.addColorStop(0.85, ink.moon)
    disc.addColorStop(1, 'rgba(234, 242, 255, 0)')
    g.fillStyle = disc
    g.beginPath()
    g.arc(mx, my, 15, 0, 6.2832)
    g.fill()
  }

  // three snowy ridges, far to near, with trees standing on the nearer two
  for (let k = 0; k < 3; k++) {
    const top = ridgeY(0, w, h, k)
    const fill = g.createLinearGradient(0, top - h * 0.07, 0, h)
    fill.addColorStop(0, ink.ridges[k][0])
    fill.addColorStop(1, ink.ridges[k][1])

    if (k > 0) {
      const trees = Math.round((w / 1500) * (k === 1 ? 22 : 13)) + 2
      let at = r() * 0.1

      for (let i = 0; i < trees; i++) {
        // in loose stands, with gaps between them
        at += r() > 0.7 ? 0.07 + r() * 0.17 : 0.011 + r() * 0.016
        const x = (at % 1) * w
        const size = (k === 1 ? 30 : 52) * (0.6 + r() * 0.75)

        pine(g, x, ridgeY(x, w, h, k) + size * 0.06, size, ink, mx > x ? 1 : -1)
      }
    }

    g.beginPath()
    g.moveTo(0, h)

    for (let x = 0; x <= w + 4; x += 4) {
      g.lineTo(x, ridgeY(x, w, h, k))
    }

    g.lineTo(w, h)
    g.closePath()
    g.fillStyle = fill
    g.fill()

    g.beginPath()

    for (let x = 0; x <= w + 4; x += 4) {
      g.lineTo(x, ridgeY(x, w, h, k) + 0.5)
    }

    g.strokeStyle = ink.rim
    g.lineWidth = 1
    g.stroke()
  }
}

const SPREAD = 7 // columns a settling flake spreads over, each side
const GROW = 85 // s of snowfall before a new drift may lie along the whole box
const FINE = 4 // times as many landings while it grows, each of half the snow
const HEAP = SNOW.depth * 1.55 // px, the highest a pushed-up heap gets: about a full drift, so it stays clear of the words above

/* ── The drift on a message box ──────────────────────────────────────────── */

// Heights are kept per column, measured up from the box's top edge. At the
// rounded corners that edge curves down (`drop`), and snow cannot rest where it
// is steep (`hold` goes to 0).
//
// A new box is bare. Snow does not take everywhere at once: a few sheltered
// places hold it first (`order` 0 is the most sheltered, 1 the most open), and
// spread until they meet. `age` counts the snowfall a drift has had.
function makeDrift(el) {
  const seed = Math.random() * 1000

  return { el, seed, x: 0, y: 0, w: 0, n: 0, radius: 12, h: null, drop: null, limit: null, order: null, age: 0, stirred: 0, crumbs: [], soft: null, pass: null, glints: [], cache: null, dirty: true, any: false, awake: 40, owed: 0, load: 0, hand: 0, seen: null, drawn: 0 }
}

function shapeDrift(d, rect, radius) {
  const n = Math.max(2, Math.ceil(rect.width / SNOW.col))

  d.x = rect.left
  d.y = rect.top
  d.w = rect.width

  if (n === d.n && radius === d.radius) {
    return
  }

  const old = d.h
  const h = new Float32Array(n)
  const drop = new Float32Array(n)
  const limit = new Float32Array(n)
  const order = new Float32Array(n)

  for (let i = 0; i < n; i++) {
    const lx = (i + 0.5) * SNOW.col
    const edge = Math.min(lx, rect.width - lx)
    const inset = radius - edge

    drop[i] = inset > 0 ? radius - Math.sqrt(Math.max(0, radius * radius - inset * inset)) : 0
    const hold = clamp((edge - radius * 0.22) / (radius * 1.5), 0, 1)

    // Each stretch of the box holds a different depth, so the drift is lumpy.
    // The lumps are placed by share of the width, so they stay put on a resize.
    const along = (i / n) * 14
    limit[i] = SNOW.depth * (0.5 + 0.9 * fbm1(along + d.seed)) * hold
    order[i] = fbm1(along * 0.9 + d.seed + 80)
    // a resized box keeps its snow
    h[i] = old ? old[Math.min(d.n - 1, Math.floor((i / n) * d.n))] : 0
  }

  // by rank, so that every box fills at the same pace, however its noise fell
  const ranked = [...order.keys()].sort((a, b) => order[a] - order[b])

  ranked.forEach((i, place) => {
    order[i] = place / (n - 1)
  })

  d.n = n
  d.radius = radius
  d.h = h
  d.drop = drop
  d.limit = limit
  d.order = order
  d.glints = Array.from({ length: Math.round(rect.width / 26) }, () => ({
    at: Math.random(),
    deep: 0.15 + Math.random() * 0.6,
    rate: 0.6 + Math.random() * 1.6,
    phase: Math.random() * 6.2832
  }))
}

// How deep a column can get by now.
function holds(d, i) {
  if (d.age >= GROW) {
    return d.limit[i]
  }

  const t = clamp((0.04 + (d.age / GROW) * 1.56 - d.order[i]) / 0.6, 0, 1)

  return d.limit[i] * t * t * (3 - 2 * t)
}

// A drift that is simply there, for when nothing will fall to build one.
function lay(d) {
  for (let i = 0; i < d.n; i++) {
    d.h[i] = Math.max(d.h[i], d.limit[i] * (0.34 + 0.3 * fbm1((i / d.n) * 22.4 + d.seed + 40)))
  }

  d.age = GROW
  d.crumbs = []
}

// A flake lands: its snow spreads over a few columns. Fuller columns hold less,
// so a deep drift stops growing.
function settle(d, i, amount) {
  const room = 1 - d.h[i] / Math.max(holds(d, i), 0.001)

  if (room <= 0 || Math.random() > room * 1.6) {
    return false
  }

  // a soft mound about 14px across, not a spike
  const dh = amount / SNOW.col / (SPREAD * SPREAD)

  for (let k = 1 - SPREAD; k < SPREAD; k++) {
    const j = i + k

    if (j >= 0 && j < d.n) {
      const part = dh * (SPREAD - Math.abs(k))

      // while the drift is young its patches keep to their size
      d.h[j] += d.age < GROW ? clamp(holds(d, j) + 0.4 - d.h[j], 0, part) : part
    }
  }

  return true
}

// Snow on a box that is still filling up. A flake that finds no hold where it
// lands is carried along to where it does; now and then one stays where it is,
// on its own, until the snow around has covered it.
function gather(d, amount) {
  for (let tries = 0; tries < 6; tries++) {
    const i = Math.floor(Math.random() * d.n)

    if (holds(d, i) > 0.4 && settle(d, i, amount)) {
      return true
    }

    if (!tries && d.limit[i] > 0 && d.h[i] < 0.3 && d.crumbs.length < d.w / 28 && Math.random() < 0.2) {
      d.crumbs.push({ at: (i + Math.random()) / d.n, r: rand(0.7, 1.4) })

      return true
    }
  }

  return false
}

/* ── The sky: one opaque WebGL canvas ────────────────────────────────────── */

// A flake's path is a formula of time, not a simulation: it falls at its own
// speed, sways on its own sine, rides the wind, and takes a new column each
// time it wraps from the bottom back to the top. The vertex shader works that
// out for every flake, so a frame is two draw calls and no per-flake script.
const FLAKE_VERTEX = `
attribute vec4 aSeed; // start x and y (0..1), depth (0 far, 1 near), sway phase
attribute vec4 aLook; // radius px, fall px/s, sway reach px, sway rate
uniform vec2 uSize; // window, CSS px
uniform float uTime;
uniform float uWind; // px the wind has carried a flake so far
uniform float uDpr;
uniform float uGust; // px/s the wind is pushing right now
uniform float uSmear; // seconds of travel a flake is smeared over
varying float vAlpha;
varying vec2 vAlong; // unit direction of travel
varying float vHalf; // half the smear, as a share of the point
varying float vBlob; // the flake's own radius, as a share of the point

void main() {
  float span = uSize.y + 80.0;
  float wide = uSize.x + 120.0;
  float travel = aSeed.y * span + aLook.y * uTime;
  float lap = floor(travel / span);
  vec2 p = vec2(
    mod(fract(aSeed.x + lap * 0.6180339) * wide + uWind * (0.35 + aSeed.z) + sin(uTime * aLook.w + aSeed.w) * aLook.z, wide) - 60.0,
    travel - lap * span - 40.0
  );

  gl_Position = vec4(p.x / uSize.x * 2.0 - 1.0, 1.0 - p.y / uSize.y * 2.0, 0.0, 1.0);

  // The flake's velocity is the derivative of the same formula. Smearing it
  // along that for part of a frame is motion blur, which is what lets a low
  // frame rate look like continuous falling rather than steps.
  vec2 speed = vec2(uGust * (0.35 + aSeed.z) + cos(uTime * aLook.w + aSeed.w) * aLook.z * aLook.w, aLook.y);
  float blob = aLook.x * 2.4;
  float smear = length(speed) * uSmear * 0.5;
  float size = (blob + smear) * 2.0;

  gl_PointSize = size * uDpr;
  vAlong = speed / max(length(speed), 0.001);
  vHalf = smear / size;
  vBlob = blob / size;
  // the same snow spread over a longer mark is fainter
  vAlpha = mix(0.3, 0.95, aSeed.z) * blob / (blob + smear * 0.5);
}
`

const FLAKE_FRAGMENT = `
precision mediump float;
uniform float uFade;
varying float vAlpha;
varying vec2 vAlong;
varying float vHalf;
varying float vBlob;

void main() {
  // distance to the short line the flake travelled, in flake radii
  vec2 q = gl_PointCoord - 0.5;
  float d = length(q - vAlong * clamp(dot(q, vAlong), -vHalf, vHalf)) / vBlob;
  float a = d < 0.35 ? mix(1.0, 0.85, d / 0.35) : d < 0.7 ? mix(0.85, 0.22, (d - 0.35) / 0.35) : mix(0.22, 0.0, min((d - 0.7) / 0.3, 1.0));
  a *= vAlpha * uFade;
  gl_FragColor = vec4(a, a, a, a);
}
`

const SCENE_VERTEX = `
attribute vec2 aPos;
varying vec2 vUv;

void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

const SCENE_FRAGMENT = `
precision mediump float;
uniform sampler2D uScene;
uniform vec3 uGround;
uniform float uDim;
varying vec2 vUv;

void main() {
  gl_FragColor = vec4(mix(uGround, texture2D(uScene, vUv).rgb, uDim), 1.0);
}
`

// How far the wind has carried a flake by time t (the integral of the gusts) is
// worked out inside skyCore, which must stand alone: it is also run as the
// whole source of a worker.

// Draws the sky on the canvas it is given and keeps its own clock. It uses
// nothing from this file but `cfg`, because its text is shipped to a worker.
function skyCore(canvas, cfg, tell) {
  // Opaque, so the compositor has nothing to blend it with.
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' })

  if (!gl) {
    return null
  }

  let scene = null
  let flakes = null
  let texture = null
  let quad = null
  let points = null
  let count = 0
  let lost = gl.isContextLost()
  let picture = null
  let seeds = null
  let w = 1
  let h = 1
  let dpr = 1
  let ground = [0, 0, 0]
  let sceneTarget = 1
  let fallTarget = 1
  let sceneDim = -1
  let fallDim = -1
  let asleep = false // stopped itself after a lull, and may start itself again
  let fadeOver = 0.3 // seconds the snowfall takes to thicken or thin
  let clock = Math.random() * 600
  let fps = cfg.fps
  let timer = 0
  let last = 0

  const program = (vertex, fragment, attributes, uniforms) => {
    const made = gl.createProgram()

    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type)
      gl.shaderSource(shader, source)
      gl.compileShader(shader)

      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.warn('[snowdrift] shader:', gl.getShaderInfoLog(shader))
        return null
      }

      gl.attachShader(made, shader)
    }

    attributes.forEach((name, i) => gl.bindAttribLocation(made, i, name))
    gl.linkProgram(made)

    if (!gl.getProgramParameter(made, gl.LINK_STATUS)) {
      console.warn('[snowdrift] program:', gl.getProgramInfoLog(made))
      return null
    }

    return { made, at: Object.fromEntries(uniforms.map(name => [name, gl.getUniformLocation(made, name)])) }
  }

  const upload = () => {
    if (lost) {
      return
    }

    if (seeds) {
      gl.bindBuffer(gl.ARRAY_BUFFER, points)
      gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW)
    }

    if (picture) {
      gl.bindTexture(gl.TEXTURE_2D, texture)

      if (picture.data) {
        // plain pixels, top row first
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, picture.width, picture.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(picture.data.buffer))
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, picture)
      }

      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    }
  }

  const build = () => {
    scene = program(cfg.sceneVertex, cfg.sceneFragment, ['aPos'], ['uScene', 'uGround', 'uDim'])
    flakes = program(cfg.flakeVertex, cfg.flakeFragment, ['aSeed', 'aLook'], ['uSize', 'uTime', 'uWind', 'uDpr', 'uFade', 'uGust', 'uSmear'])
    quad = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    points = gl.createBuffer()
    texture = gl.createTexture()
    gl.enableVertexAttribArray(0)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    upload()
  }

  // `bare` is the scene alone at full strength, for reading back.
  const draw = (bare = false) => {
    if (lost || !scene || !flakes) {
      return
    }

    gl.viewport(0, 0, canvas.width, canvas.height)

    gl.disable(gl.BLEND)
    gl.useProgram(scene.made)
    gl.bindBuffer(gl.ARRAY_BUFFER, quad)
    gl.disableVertexAttribArray(1)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.uniform1i(scene.at.uScene, 0)
    gl.uniform3fv(scene.at.uGround, ground)
    gl.uniform1f(scene.at.uDim, picture ? (bare ? 1 : sceneDim) : 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    if (!count || bare) {
      return
    }

    gl.enable(gl.BLEND)
    gl.useProgram(flakes.made)
    gl.bindBuffer(gl.ARRAY_BUFFER, points)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16)
    gl.uniform2f(flakes.at.uSize, w, h)
    // wrapped so the shader's floats stay exact; the snow reshuffles once an hour
    gl.uniform1f(flakes.at.uTime, clock % 4096)
    // how far the wind has carried a flake so far: the integral of the gusts
    gl.uniform1f(flakes.at.uWind, cfg.wind * (-Math.cos(clock * 0.13) / 0.13 - (0.6 * Math.cos(clock * 0.047 + 1.3)) / 0.047 - (0.25 * Math.cos(clock * 0.71)) / 0.71))
    gl.uniform1f(flakes.at.uGust, cfg.wind * (Math.sin(clock * 0.13) + 0.6 * Math.sin(clock * 0.047 + 1.3) + 0.25 * Math.sin(clock * 0.71)))
    gl.uniform1f(flakes.at.uSmear, cfg.shutter / fps)
    gl.uniform1f(flakes.at.uDpr, dpr)
    gl.uniform1f(flakes.at.uFade, fallDim)
    gl.drawArrays(gl.POINTS, 0, count)
  }

  const settle = () => {
    sceneDim = sceneTarget
    fallDim = fallTarget
  }

  // Whether the frame just drawn holds a picture: the scene has many colours
  // in it, bare ground has one. An upload that raised no error proves less.
  const varied = () => {
    const px = new Uint8Array(4)
    let low = 765
    let high = 0

    for (let i = 0; i < 36; i++) {
      gl.readPixels(Math.floor((((i % 6) + 0.5) / 6) * canvas.width), Math.floor(((Math.floor(i / 6) + 0.5) / 6) * canvas.height), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
      low = Math.min(low, px[0] + px[1] + px[2])
      high = Math.max(high, px[0] + px[1] + px[2])
    }

    return high - low
  }

  // Woken on the display's own beat so frames are evenly spaced, but it draws
  // only as often as asked: a wake-up that draws nothing costs next to nothing.
  const tick = () => {
    timer = requestAnimationFrame(tick)

    const now = performance.now()

    if (now - last < 1000 / fps - 3) {
      return
    }

    const dt = Math.min(0.1, (now - last) / 1000)

    last = now
    clock += dt

    if (sceneDim < 0) {
      settle()
    }

    sceneDim += (sceneTarget - sceneDim) * (1 - Math.exp(-dt / 0.3))
    fallDim += (fallTarget - fallDim) * (1 - Math.exp(-dt / fadeOver))

    // The snowfall has died away and the scene has settled: one last frame,
    // then no more until something changes.
    if (fallTarget === 0 && fallDim < 0.004 && Math.abs(sceneTarget - sceneDim) < 0.004) {
      fallDim = 0
      sceneDim = sceneTarget
      draw()
      stop()
      return
    }

    draw()
  }

  const stop = () => {
    cancelAnimationFrame(timer)
    timer = 0
    asleep = true
  }

  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault()
    lost = true
  })
  canvas.addEventListener('webglcontextrestored', () => {
    lost = false
    build()
    draw()
  })
  build()

  return {
    seed(data) {
      seeds = data
      count = data.length / 8
      upload()
    },
    // `turn` names the repaint this picture came from. The page is told whether
    // it reached the texture, and paints the scene again if it hears nothing.
    show(bitmap, turn) {
      picture?.close?.()
      picture = bitmap
      gl.getError() // clear whatever was pending, so the next reading is the upload's
      upload()

      const ok = !lost && gl.getError() === gl.NO_ERROR
      let spread = 0

      // drawn here and now: a frame that is due may be a long time coming in
      // a window that is not being shown
      if (sceneDim < 0) {
        settle()
      }

      if (ok) {
        draw(true)
        spread = varied()
      }

      draw()

      tell({ shown: turn, ok, spread })
    },
    size(width, height, ratio) {
      w = width
      h = height
      dpr = ratio
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    },
    set(next) {
      ground = next.ground ?? ground
      sceneTarget = next.sceneDim ?? sceneTarget
      fallTarget = next.fallDim ?? fallTarget
      fadeOver = next.over ?? fadeOver

      // asleep after a lull: wake for a change, or just redraw if still nothing falls
      if (!timer && asleep) {
        if (fallTarget > 0) {
          asleep = false
          last = performance.now() - 1000 / fps
          tick()
        } else {
          sceneDim = sceneTarget
          draw()
        }
      }
    },
    rate(next) {
      fps = next
    },
    start() {
      asleep = false

      if (!timer) {
        last = performance.now() - 1000 / fps
        tick()
      }
    },
    // One still frame, for reduced motion or a hidden window.
    hold() {
      stop()
      asleep = false
      settle()
      draw()
    },
    destroy() {
      stop()
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}

// The sky runs in a worker that owns the canvas, so a frame of snow never
// waits on the app's main thread and never takes time from it. Where a worker
// cannot be started, the same code runs here instead.
function createSky(layer, heard) {
  const cfg = {
    fps: SNOW.fps,
    shutter: SNOW.shutter,
    wind: SNOW.wind,
    sceneVertex: SCENE_VERTEX,
    sceneFragment: SCENE_FRAGMENT,
    flakeVertex: FLAKE_VERTEX,
    flakeFragment: FLAKE_FRAGMENT
  }

  // The worker says whether it could start drawing: a browser that is still
  // bringing its GPU up can refuse it a WebGL context, and it would otherwise
  // sit there ignoring every message with nothing on screen and nothing logged.
  const source = `${skyCore.toString()}
    let core = null
    onmessage = event => {
      const { type, args } = event.data
      if (type !== 'init') return void core?.[type](...args)
      try { core = skyCore(args[0], args[1], message => postMessage(message)) }
      catch (error) { console.warn('[snowdrift] sky:', error) }
      postMessage({ ready: core !== null })
    }`

  let canvas = null
  let worker = null
  let local = null
  let url = ''
  let width = 0
  let height = 0
  let tries = 0
  let starts = 0
  let dead = 0 // times in a row that no sky could be started at all
  let round = 0
  let wait = 0
  let gone = false
  let up = false // drawing, as far as anyone can tell
  let peek = null

  // A canvas that was handed to a worker cannot be drawn on again, so every
  // attempt gets a new one.
  const mount = () => {
    canvas?.remove()
    canvas = document.createElement('canvas')
    canvas.dataset.snowdriftSky = ''
    canvas.style.cssText = `position:absolute;left:0;top:0;width:${width}px;height:${height}px;`
    layer.append(canvas)
  }

  const begin = () => {
    const mine = ++round

    starts++
    mount()

    try {
      url ||= URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      const offscreen = canvas.transferControlToOffscreen()
      worker = new Worker(url)
      worker.onmessage = event => mine === round && hear(event.data)
      worker.onerror = event => mine === round && fail(`worker error: ${event?.message ?? 'unknown'}`)
      worker.postMessage({ type: 'init', args: [offscreen, cfg] }, [offscreen])
      wait = setTimeout(() => mine === round && fail('no word from the worker in 4 s'), 4000)
      jot(`sky ${starts}: worker started${document.hidden ? ', window hidden' : ''}`)
    } catch (error) {
      tries = Infinity // workers are not to be had here at all
      fail(`no worker: ${error}`)
    }
  }

  const hear = message => {
    if (!('ready' in message)) {
      return heard(message)
    }

    clearTimeout(wait)

    if (!message.ready) {
      return fail('the worker got no WebGL context')
    }

    up = true
    dead = 0
    jot(`sky ${starts}: worker drawing`)

    if (starts > 1) {
      heard({ reborn: true })
    }
  }

  // The sky could not start. A new worker a moment later usually can; failing
  // that it is drawn on the page itself, and without WebGL not at all.
  const fail = why => {
    clearTimeout(wait)
    round++
    up = false
    worker?.terminate()
    worker = null

    if (gone) {
      return
    }

    jot(`sky ${starts}: ${why}`)

    if (++tries <= 3) {
      wait = setTimeout(begin, 500 * tries)

      return
    }

    mount()

    try {
      local = skyCore(canvas, cfg, heard)
    } catch (error) {
      jot(`sky on the page: ${error}`)
      local = null
    }

    if (local) {
      up = true
      dead = 0
      jot('sky on the page: drawing')
      // not from inside the stage's own setup, which may be what called this
      wait = setTimeout(() => heard({ reborn: true }))

      return
    }

    // No WebGL anywhere just now. An app that is still bringing its GPU up
    // says the same as a machine that has none, so ask again later, a few
    // times and further and further apart, before settling for a plain sky.
    if (++dead === 1) {
      console.warn('[snowdrift] WebGL is not available, so the sky stays plain for now')
    }

    if (dead <= 8) {
      jot(`no WebGL, try ${dead}; asking again in ${5 * 2 ** (dead - 1)} s`)
      tries = 0
      wait = setTimeout(begin, 5000 * 2 ** (dead - 1))
    }
  }

  const call = (type, args = [], transfer = []) => {
    if (worker) {
      worker.postMessage({ type, args }, transfer)
    } else {
      local?.[type](...args)
    }
  }

  begin()

  return {
    call,
    up: () => up,
    size(w, h, dpr) {
      width = w
      height = h
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`
      call('size', [w, h, dpr])
    },
    // The flakes, as numbers the shader turns into paths. Returns how many land
    // on each px of a ledge per second, so the drift can grow at the true rate
    // without tracking any one flake.
    seed(w, h) {
      const count = Math.min(SNOW.maxFlakes, Math.round((w * h) / SNOW.area))
      const data = new Float32Array(count * 8)
      let landing = 0

      for (let i = 0; i < count; i++) {
        const z = Math.pow(Math.random(), 1.35) // more far flakes than near ones
        const fall = lerp(SNOW.fallMin, SNOW.fallMax, z) * rand(0.85, 1.15)
        const rate = rand(0.5, 1.5)

        data.set([Math.random(), Math.random(), z, rand(0, 6.2832), lerp(0.7, 2.7, z * z) * rand(0.85, 1.2), fall, (rand(6, 20) * (0.4 + z)) / rate, rate], i * 8)

        if (z > SNOW.landFrom) {
          landing += fall
        }
      }

      call('seed', [data], [data.buffer])

      return landing / ((h + 80) * (w + 120))
    },
    // Flipped here because WebGL ignores its own flip flag for bitmaps. `plain`
    // sends the pixels themselves instead: slower, but it leans on nothing that
    // can be late or missing just after the app starts. `note` hears how far
    // the hand-off got.
    show(source, turn, wanted, plain, note) {
      if (plain) {
        try {
          const { data, width, height } = source.getContext('2d').getImageData(0, 0, source.width, source.height)

          note('sent')
          call('show', [{ data, width, height }, turn], [data.buffer])
        } catch (error) {
          console.warn('[snowdrift] the scene could not be read:', error)
        }

        return Promise.resolve()
      }

      note('waiting for its bitmap')

      return createImageBitmap(source, { imageOrientation: 'flipY' }).then(
        bitmap => {
          if (!wanted()) {
            return bitmap.close()
          }

          note('sent')
          call('show', [bitmap, turn], [bitmap])
        },
        error => console.warn('[snowdrift] the scene could not be drawn:', error)
      )
    },
    // A new sky in place of this one, for when it will not show the scene.
    again() {
      if (local || gone) {
        return
      }

      clearTimeout(wait)
      round++
      up = false
      worker?.terminate()
      worker = null
      tries++
      begin()
    },
    // The last resort: the sky drawn on the page itself, where nothing is
    // handed to a worker and the canvas is shown like any other.
    home() {
      if (local || gone) {
        return
      }

      tries = Infinity
      fail('given up on the worker')
    },
    mode: () => (local ? 'on the page' : worker ? (up ? 'worker' : 'worker, starting') : 'none'),
    // What the page itself can see of the sky: a canvas drawn by a worker
    // still hands the page its last frame. The answer is how far apart its
    // darker and lighter parts are, leaving out the extremes at both ends so
    // that flakes over bare ground still read as one colour. Null where it
    // cannot be told (a sky on the page keeps no frame to read).
    look() {
      if (!worker || !up) {
        return null
      }

      try {
        peek ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
        peek.canvas.width = 48
        peek.canvas.height = 32
        peek.drawImage(canvas, 0, 0, 48, 32)

        const { data } = peek.getImageData(0, 0, 48, 32)
        const sums = []

        for (let i = 0; i < data.length; i += 4) {
          sums.push(data[i] + data[i + 1] + data[i + 2])
        }

        sums.sort((a, b) => a - b)

        return sums[Math.floor(sums.length * 0.9)] - sums[Math.floor(sums.length * 0.1)]
      } catch {
        return null
      }
    },
    destroy() {
      gone = true
      clearTimeout(wait)
      call('destroy')
      worker?.terminate()

      if (url) {
        URL.revokeObjectURL(url)
      }
    }
  }
}

/* ── The stage: sky behind, drift in front ───────────────────────────────── */

// Room around a drift in its cached picture: for the glow at the sides, and
// for the deepest snow plus its glow above the box.
// The darker and lighter parts of a frame that holds the scene are well apart
// (r + g + b, 0 to 765): 21 at the least, for the night dimmed behind a chat.
// Bare ground is one colour, and reads 0.
const FLAT = 8

const PAD = 28
const RISE = Math.ceil(SNOW.depth * 1.9) + 26
const FOOT = 6
const REACH = 260 // room at the sides of a drift for snow knocked sideways

function createStage(snow) {
  const root = document.documentElement
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')

  // Behind everything: z-index -1 in the root stacking context paints above
  // <html>'s background and below all app content, whose surfaces the CSS below
  // turns clear. The layer carries its own ground colour, so nothing shows
  // through it even where Window Glass clears <html> and <body>.
  const back = document.createElement('div')
  back.setAttribute('aria-hidden', 'true')
  back.dataset.snowdriftStage = ''
  back.style.cssText = 'position:fixed;inset:0;z-index:-1;pointer-events:none;overflow:hidden;background-color:var(--ui-bg-chrome);'

  // In front of the page but under the app's menus and dialogs.
  const front = document.createElement('canvas')
  front.setAttribute('aria-hidden', 'true')
  front.dataset.snowdriftFront = ''
  front.style.cssText = 'position:fixed;left:0;top:0;z-index:45;pointer-events:none;'

  const fg = front.getContext('2d')

  if (!fg) {
    return { refresh() {}, snow() {}, destroy() {} }
  }

  document.body.prepend(back)
  document.body.append(front)

  let painted = 0 // counts the scene's repaints, so a slow one never replaces a newer one
  let landed = 0 // the last repaint the sky said it is showing
  let landedAt = 0
  let checked = 0 // the last repaint the page looked for on the sky's canvas itself
  let doubts = 0 // times the page saw bare ground where the sky said the scene was
  let shownAt = 0 // when the window last came into view
  let askedAt = 0
  let retries = 0
  let reached = '' // how far the newest scene got on its way to the sky
  // null without WebGL: flat ground, and the drift still works
  const sky = createSky(back, message => {
    // a new sky took the place of one that could not start: it knows nothing yet
    if (message?.reborn) {
      resize()
      play()

      return
    }

    if (message?.shown !== painted) {
      return
    }

    // The sky's word is what it read back from its own frame, not that the
    // upload raised no error: bare ground reads as one colour.
    if (message.ok && message.spread >= FLAT) {
      jot(`scene ${painted}: in the sky's frame (spread ${message.spread})`)
      landed = painted
      landedAt = performance.now()
      retries = 0
    } else {
      jot(`scene ${painted}: not in the sky's frame (${message.ok ? `spread ${message.spread}` : 'upload failed'})`)
      console.warn('[snowdrift] the sky could not take the scene')
    }
  })

  let W = 0
  let H = 0
  let dpr = 1
  let scale = 1 // the page's CSS zoom at the last resize
  let dark = root.classList.contains('dark')
  let ink = dark ? INK.dark : INK.light
  let ground = [0, 0, 0]
  let flux = 0 // flakes landing per px of ledge per second
  let loose = [] // snow knocked off a drift: clumps that fall, powder that hangs
  const drifts = new Map() // message box element -> its drift
  // a box that changes size (a draft growing a line) is followed at once
  const sizes = new ResizeObserver(() => (running ? wake() : idle && rest()))
  let shown = []
  let landing = false
  let fall = 1 // how thick the snowfall is: thinner behind text
  let raf = 0
  let idle = 0
  let last = 0
  let busyUntil = 0
  let running = false
  let clock = Math.random() * 600
  let frontDirty = true
  let wide = true // the last front paint reached past the drifts
  let bands = []
  const box = { x: 0, y: 0, w: 0, h: 0 } // where the front layer sits, CSS px
  let focused = document.hasFocus()
  let skyDpr = 1
  let enabled = snow // false with the snow turned off: the scene alone, nothing falls or settles
  let snowing = enabled // false in a lull: nothing falls and nothing is drawn
  let seen = performance.now() // the last sign of someone using Hermes
  let paintedAt = 0
  const pointer = { x: -999, y: -999, vx: 0, vy: 0, t: 0, down: false, seen: false, way: 1 } // way: the side it pushes to
  const trail = [] // where it was in the last tenth of a second
  let ball = null // the snowball, in the hand or in the air

  // The page's own frames are spent on the drift only while something is
  // moving: snow being brushed, sliding or falling, or the box itself. The
  // rest of the time a slow timer keeps it.
  const wake = () => {
    busyUntil = performance.now() + 450

    if (running && !raf) {
      last = performance.now()
      raf = requestAnimationFrame(frame)
    }
  }

  // The snowfall is for someone who is there. After a while with no pointer,
  // key or wheel in Hermes it dies away, and from then on the theme draws no
  // frames at all; the first sign of the user brings it back. This is what
  // keeps an unattended or background window from costing anything.
  const present = () => {
    seen = performance.now()

    if (!snowing && running && enabled) {
      snowing = true
      tellSky()
    }
  }

  const checkPresence = now => {
    const quiet = (now - seen) / 1000
    const want = enabled && (SNOW.lull <= 0 || quiet < (focused ? SNOW.lull : SNOW.lullAway))

    if (want !== snowing) {
      snowing = want
      tellSky()
    }
  }

  // Snow changed. A flake settling only needs a repaint; a disturbance needs
  // the drift worked on every frame until it comes to rest.
  const touch = (d, disturbed) => {
    d.dirty = true
    frontDirty = true

    if (disturbed) {
      d.awake = 40
      d.stirred = clock
      wake()
    } else {
      d.awake = Math.max(d.awake, 2)
    }
  }

  // The theme's ground colour as numbers, whatever notation the browser reports it in.
  const readGround = () => {
    const probe = document.createElement('i')
    probe.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;color:var(--ui-bg-chrome)'
    document.body.append(probe)
    const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    pixel.canvas.width = pixel.canvas.height = 1
    pixel.fillStyle = getComputedStyle(probe).color
    pixel.fillRect(0, 0, 1, 1)
    probe.remove()
    const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data

    return [r / 255, g / 255, b / 255]
  }

  // The scene is painted into a picture, handed to the sky as a texture, and
  // the picture is then let go: it is only needed again on a resize or a change
  // of mode.
  const repaintScene = (plain = false) => {
    if (!sky) {
      return
    }

    // its own picture each time: two repaints close together (a resize as the
    // chat loads) must not share one canvas while the first is still being read
    const turn = ++painted
    askedAt = performance.now()
    jot(`scene ${turn}: painting ${Math.round(W * skyDpr)}x${Math.round(H * skyDpr)} as ${plain ? 'pixels' : 'a bitmap'}`)
    const picture = document.createElement('canvas')
    const scene = picture.getContext('2d', { willReadFrequently: plain })

    reached = 'not painted'

    if (!scene) {
      return
    }

    picture.width = Math.max(1, Math.round(W * skyDpr))
    picture.height = Math.max(1, Math.round(H * skyDpr))
    scene.setTransform(skyDpr, 0, 0, skyDpr, 0, 0)
    paintScene(scene, W, H, dark, !landing)
    sky
      .show(picture, turn, () => turn === painted, plain, where => {
        jot(`scene ${turn}: ${where}`)
        turn === painted && (reached = where)
      })
      .then(() => {
        picture.width = picture.height = 0
      })
  }

  // The night is at full strength only on an empty chat. Behind text it dims
  // and the snowfall thins, so neither competes with the words.
  const tellSky = () => {
    fall = !snowing ? 0 : landing ? 1 : 0.6
    // it thins out slowly and comes back quickly
    sky?.call('set', [{ ground, sceneDim: landing ? 1 : dark ? 0.28 : 0.3, fallDim: fall, over: snowing ? 0.5 : 2.5 }])
  }

  /* Loose snow */

  const shed = (x, y, amount, vx, vy) => {
    const clumps = Math.min(26, Math.ceil(amount / 7))

    for (let i = 0; i < clumps && loose.length < SNOW.maxLoose; i++) {
      loose.push({
        x: x + rand(-3, 3),
        y: y + rand(-2, 2),
        vx: vx * 0.22 + rand(-34, 34),
        vy: vy * 0.12 + rand(-70, 20),
        r: 0.8 + 2.7 * Math.pow(Math.random(), 2.4), // mostly crumbs, a few lumps
        age: 0,
        life: rand(2.2, 3.4),
        drag: 0.5,
        heavy: 1
      })
    }

    const powder = Math.min(18, Math.ceil(amount / 4))

    for (let i = 0; i < powder && loose.length < SNOW.maxLoose; i++) {
      loose.push({
        x: x + rand(-5, 5),
        y: y + rand(-4, 2),
        vx: vx * 0.3 + rand(-55, 55),
        vy: vy * 0.18 + rand(-80, 5),
        r: rand(0.5, 1.2),
        age: 0,
        life: rand(0.5, 1.2),
        drag: 4.2,
        heavy: 0.16
      })
    }
  }

  /* Touching the drift */

  // What a slow hand has taken runs out ahead of it over a few frames, not in
  // lumps. It lies as a hill, highest just in front of the hand, and reaches as
  // far as it must to hold the snow. What the box has no room for falls.
  const plough = (d, dt) => {
    const amount = d.load < 1 ? d.load : d.load * (1 - Math.exp(-dt / 0.045))
    const way = pointer.way
    const first = Math.round((d.hand + way * SNOW.brush - d.x) / SNOW.col)

    // how much more column k ahead of the hand may take, in a hill this long
    const space = (k, reach) => {
      const j = first + way * k

      if (j < 0 || j >= d.n) {
        return 0
      }

      const limit = d.limit[j]
      const top = (HEAP * 0.5 + limit * 0.55) * Math.min(1, limit / 12) // the lumps of the drift show in its back
      const rest = Math.min(d.h[j], limit)
      const far = k / reach

      return Math.max(0, lerp(top, rest, far * far) * Math.min(1, (k + 1) / 16) - d.h[j])
    }

    const roomIn = reach => {
      let room = 0

      for (let k = 0; k < reach; k++) {
        room += space(k, reach) * SNOW.col
      }

      return room
    }

    let reach = 20
    let room = roomIn(reach)

    while (room < amount && reach < d.n * 2) {
      reach *= 1.2
      room = roomIn(reach)
    }

    const share = Math.min(1, amount / Math.max(room, 0.001))

    for (let k = 0; k < reach; k++) {
      const more = space(k, reach) * share

      if (more > 0) {
        d.h[first + way * k] += more
      }
    }

    d.load -= amount
    crumble(d.hand + way * SNOW.brush, d.y - SNOW.depth, amount - room * share)
    touch(d, true)
  }

  // a crumb now and then from a slow push, not one for every move
  const crumble = (x, y, free) => {
    if (free > 3 || Math.random() < free / 3) {
      shed(x, y, free, pointer.vx, pointer.vy)
    }
  }

  // Snow put down around x, as a soft mound. Returns what found no room there:
  // past the ends of the box, or on a heap that is as high as it gets.
  const heap = (d, x, amount) => {
    const at = Math.floor((x - d.x) / SNOW.col)
    const dh = amount / SNOW.col / (SPREAD * SPREAD)
    let over = 0

    for (let k = 1 - SPREAD; k < SPREAD; k++) {
      const j = at + k
      const part = dh * (SPREAD - Math.abs(k))
      const lump = fbm1(j * 0.11 + d.seed)
      // lumpy like the drift itself, or a long push would leave a flat top, and
      // always with some room over a full one
      const most = Math.max(HEAP * (0.6 + 0.4 * lump), Math.min(d.limit[j] + 7, HEAP * (0.86 + 0.14 * lump)))
      const kept = j >= 0 && j < d.n ? clamp(most - d.h[j], 0, part) : 0

      if (kept > 0) {
        d.h[j] += kept
      }

      over += (part - kept) * SNOW.col
    }

    return over
  }

  // The same with room made for more: it spreads to both sides of x.
  const heapAround = (d, x, amount) => {
    let over = heap(d, x, amount)

    for (let k = 1; k < 5 && over > 0.1; k++) {
      over = heap(d, x - k * SPREAD * SNOW.col, over / 2) + heap(d, x + k * SPREAD * SNOW.col, over / 2)
    }

    return over
  }

  // The pointer is a ball passing through: it clears the snow it overlaps and
  // what was resting above that. `force` 0..1 is how much of that it takes.
  // Returns how much that was, and how high it lay.
  const carve = (d, x, y, force, radius) => {
    const from = Math.max(0, Math.floor((x - radius - d.x) / SNOW.col))
    const to = Math.min(d.n - 1, Math.ceil((x + radius - d.x) / SNOW.col))
    let taken = 0
    let sum = 0

    for (let i = from; i <= to; i++) {
      const dx = d.x + (i + 0.5) * SNOW.col - x
      const reach = Math.sqrt(Math.max(0, radius * radius - dx * dx))
      const base = d.y + d.drop[i]
      const keep = clamp(base - (y + reach), 0, d.h[i])
      const cut = (d.h[i] - keep) * force

      if (cut > 0.02 && y - reach < base) {
        d.h[i] -= cut
        taken += cut * SNOW.col
        sum += (base - d.h[i] - cut / 2) * cut
      }
    }

    const left = d.crumbs.filter(c => Math.hypot(d.x + c.at * d.w - x, d.y - y) > radius)

    if (left.length < d.crumbs.length) {
      d.crumbs = left
      touch(d, false)
    }

    return { taken, from: sum / (taken / SNOW.col) }
  }

  // `push` 0..1 is how much of what the pointer takes is heaped up ahead of it;
  // the rest comes loose.
  const brushAt = (x, y, force, radius, push = 0) => {
    for (const d of shown) {
      if (x < d.x - radius || x > d.x + d.w + radius || y > d.y + 8 || y < d.y - SNOW.depth * 1.8 - radius) {
        continue
      }

      const { taken, from } = carve(d, x, y, force, radius)

      if (taken > 0) {
        d.load += taken * push
        d.hand = x
        crumble(x, from, taken * (1 - push))
        touch(d, true)
      }
    }
  }

  // A knock: snow shakes loose here and there along the whole drift.
  const jolt = (d, strength) => {
    for (let i = 2; i < d.n - 2; i += 3) {
      if (d.h[i] > 1.2 && Math.random() < strength * 0.5) {
        const cut = d.h[i] * rand(0.15, 0.45) * strength
        let taken = 0

        for (let k = -2; k <= 2; k++) {
          const part = Math.min(d.h[i + k], cut * (1 - Math.abs(k) / 3))
          d.h[i + k] -= part
          taken += part * SNOW.col
        }

        shed(d.x + i * SNOW.col, d.y + d.drop[i] - d.h[i], taken, 0, 0)
      }
    }

    touch(d, true)
  }

  const driftUnder = target => {
    const surface = target instanceof Element ? target.closest(DOCK + ', [data-slot="composer-root"], ' + COMPOSER) : null

    return surface ? shown.find(d => surface.contains(d.el) || d.el.contains(surface)) : null
  }

  // Whether a press here is meant for the app: on a control, or on a letter that
  // might be selected. A chat can scroll right up behind the drift.
  const spokenFor = event => {
    const { target, clientX: x, clientY: y } = event

    if (!(target instanceof Element) || target.closest(CONTROLS)) {
      return true
    }

    // with a menu open the next press closes it, wherever it falls
    if (getComputedStyle(document.body).pointerEvents === 'none' || document.querySelector(OPEN)) {
      return true
    }

    const caret = document.caretRangeFromPoint?.(x, y)
    const text = caret?.startContainer

    if (text?.nodeType !== Node.TEXT_NODE) {
      return false
    }

    // the caret snaps to the nearest letter, however far off that is
    caret.setStart(text, Math.max(0, caret.startOffset - 1))
    caret.setEnd(text, Math.min(text.length, caret.startOffset + 2))

    return [...caret.getClientRects()].some(r => x > r.left - 3 && x < r.right + 3 && y > r.top - 2 && y < r.bottom + 2)
  }

  // Press into the snow and hold: what the hand closes on is a snowball. False
  // if there was no snow there, or too little to hold together.
  const grab = (x, y, id) => {
    for (const d of shown) {
      const i = Math.floor((x - d.x) / SNOW.col)
      let deep = 0

      // the hand is wider than the pointer: snow just beside it will do
      for (let j = Math.max(0, i - 5); j <= Math.min(d.n - 1, i + 5); j++) {
        deep = Math.max(deep, d.h[j])
      }

      if (deep <= 2 || i < 0 || i >= d.n || y < d.y + d.drop[i] - deep - 6 || y > d.y + d.drop[i]) {
        continue
      }

      const { taken, from } = carve(d, x, y, 1, SNOW.brush * 1.5)

      touch(d, true)

      if (taken < 60) {
        shed(x, from, taken, 0, 120)

        return false
      }

      // one that is still flying comes apart
      if (ball) {
        shed(ball.x, ball.y, ball.snow, ball.vx, ball.vy)
      }

      // as big as the snow that is in it
      ball = { x, y, vx: 0, vy: 0, r: Math.min(11, Math.sqrt(taken / Math.PI)), snow: taken, seed: Math.random() * 1000, id, held: true, since: performance.now(), fromX: x, fromY: y }

      return true
    }

    return false
  }

  // Let go: it flies on the way the hand was going. A plain click never made a
  // ball of it, so that still just knocks a chunk off.
  const release = event => {
    if (!ball?.held || (event && event.pointerId !== ball.id)) {
      return
    }

    const now = performance.now()

    if (event && now - ball.since < 200 && Math.hypot(pointer.x - ball.fromX, pointer.y - ball.fromY) < 6) {
      shed(ball.x, ball.y, ball.snow, 0, 120)
      ball = null
    } else {
      const thrown = event && now - pointer.t < 90 ? 0.7 : 0

      ball.held = false
      ball.vx = clamp(pointer.vx * thrown, -900, 900)
      ball.vy = clamp(pointer.vy * thrown, -750, 750)
    }

    wake()
  }

  // Whether a point is close enough to any drift to disturb it.
  const nearDrift = (x, y) => shown.some(d => x > d.x - 40 && x < d.x + d.w + 40 && y > d.y - RISE && y < d.y + 30)

  // Only the drift answers the pointer. The falling snow ignores it, so a
  // pointer move costs nothing unless a drift is on screen.
  const onMove = event => {
    present()

    if (!shown.length) {
      pointer.seen = false
      return
    }

    const now = performance.now()
    const dt = Math.max(1, now - pointer.t) / 1000
    const fromX = pointer.x
    const fromY = pointer.y
    // pointer events are in screen px too, like a measured box
    const scale = pageScale()
    const x = event.clientX / scale
    const y = event.clientY / scale

    pointer.down = (event.buttons & 1) === 1

    if (!pointer.seen || dt >= 0.12) {
      trail.length = 0
    }

    trail.push({ x, y, t: now })

    while (trail.length > 2 && now - trail[0].t > 100) {
      trail.shift()
    }

    // A slow hand sends whole pixels at uneven moments, and now and then one
    // back. From one event to the next that is no speed at all; over a tenth of
    // a second it is, and only a clear move the other way turns the push round.
    const since = Math.max(0.04, (now - trail[0].t) / 1000)

    pointer.vx = (x - trail[0].x) / since
    pointer.vy = (y - trail[0].y) / since

    if (pointer.vx * pointer.way < -14) {
      pointer.way = -pointer.way
    }

    pointer.x = x
    pointer.y = y

    pointer.t = now

    // a hand with a snowball in it brushes nothing off
    if (ball?.held) {
      if (!pointer.down) {
        release() // the button came up where nobody saw it
      }

      return
    }

    // with motion reduced the drift is a still picture: nothing falls from it
    if (!pointer.seen || dt >= 0.12 || !running) {
      pointer.seen = true
      return
    }

    if (!nearDrift(pointer.x, pointer.y) && !nearDrift(fromX, fromY)) {
      return
    }

    // A slow pass pushes the snow along in front of it, as far as it goes
    // sideways; a quick swipe or a held button knocks it off.
    const speed = Math.hypot(pointer.vx, pointer.vy)
    const across = Math.abs(pointer.vx) / Math.max(speed, 1)
    const slow = clamp((700 - speed) / 500, 0, 1)
    // coming down slowly is reaching into the snow, not brushing it off
    const force = pointer.down ? 1 : clamp(speed / 520, 0.12, 0.92) * lerp(1, across, slow)
    const push = pointer.down ? 0 : Math.min(slow, 0.97) * across
    const span = Math.hypot(pointer.x - fromX, pointer.y - fromY)
    const steps = Math.min(24, Math.max(1, Math.ceil(span / 5)))

    for (let s = 1; s <= steps; s++) {
      brushAt(lerp(fromX, pointer.x, s / steps), lerp(fromY, pointer.y, s / steps), force, SNOW.brush, push)
    }
  }

  const onDown = event => {
    present()

    if (event.button !== 0 || !running) {
      return
    }

    pointer.down = true
    pointer.vx *= 0.3
    pointer.vy = Math.max(pointer.vy, 120)
    const scale = pageScale()
    const x = event.clientX / scale
    const y = event.clientY / scale

    // a finger on the glass is scrolling, and Control opens a menu on a Mac
    if (event.pointerType !== 'touch' && !event.ctrlKey && nearDrift(x, y) && !spokenFor(event) && grab(x, y, event.pointerId)) {
      pointer.x = x
      pointer.y = y
      event.preventDefault() // or the drag would select the chat

      return
    }

    brushAt(x, y, 1, SNOW.brush * 1.5)

    // a click on the box itself knocks a little loose
    const d = driftUnder(event.target)

    if (d) {
      jolt(d, 0.22)
    }
  }

  const onUp = event => {
    pointer.down = false
    release(event)
  }

  const onCancel = () => {
    pointer.down = false
    release()
  }

  // Sending a message thumps the box.
  const onKey = event => {
    present()

    if (running && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      const d = driftUnder(event.target)

      if (d) {
        jolt(d, 0.5)
      }
    }
  }

  /* Finding the message boxes */

  const look = () => {
    const covered = root.hasAttribute('data-route-covered')
    const wasLanding = landing
    const before = shown.length
    const scale = pageScale()

    landing = !covered && document.querySelector(EMPTY_MARK) !== null
    shown = []

    if (landing !== wasLanding) {
      repaintScene()
      tellSky()
    }

    for (const el of document.querySelectorAll(COMPOSER)) {
      const rect = el.getBoundingClientRect()
      const lr = layoutRect(rect, scale)

      if (!enabled || covered || lr.width < 120 || lr.height < 20 || lr.bottom < 0 || lr.top > H) {
        continue
      }

      // on screen and not under another page or a dialog
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)

      if (!top || !(el.contains(top) || top.contains(el))) {
        continue
      }

      let d = drifts.get(el)

      if (!d) {
        d = makeDrift(el)
        d.radius = -1
        drifts.set(el, d)
        sizes.observe(el)
        // the tray opening or closing resizes the dock, not the box
        d.dock = el.closest(DOCK)
        d.dock && sizes.observe(d.dock)
      }

      const ledge = ledgeOf(el)
      const ledgeRect = layoutRect(ledge.rect, scale)

      if (d.radius < 0 || ledgeRect.width !== d.w || ledge.el !== d.on) {
        d.on = ledge.el
        shapeDrift(d, ledgeRect, parseFloat(getComputedStyle(ledge.el).borderTopLeftRadius) || 0)
        touch(d, true)
      }

      // with motion reduced it is there from the start
      if (d.age < GROW && motion.matches) {
        lay(d)
        touch(d, true)
      }

      shown.push(d)
    }

    for (const el of drifts.keys()) {
      if (!el.isConnected) {
        sizes.unobserve(el)
        drifts.get(el).dock && sizes.unobserve(drifts.get(el).dock)
        drifts.delete(el)
      }
    }

    if (shown.length !== before) {
      frontDirty = true
    }
  }

  // The boxes move (a growing draft, a layout change), and the drift with them.
  // False while the box is folded away.
  const follow = (d, scale) => {
    const ledge = ledgeOf(d.el)
    const rect = layoutRect(ledge.rect, scale)

    // Folded away under another page the box measures nothing. Its snow waits
    // for it: shaped to that, the drift would come back as two columns wide.
    if (rect.width < 120) {
      return false
    }

    if (rect.left !== d.x || rect.top !== d.y || rect.width !== d.w || ledge.el !== d.on) {
      const reshape = rect.width !== d.w || ledge.el !== d.on

      d.on = ledge.el
      shapeDrift(d, rect, reshape ? parseFloat(getComputedStyle(ledge.el).borderTopLeftRadius) || 0 : d.radius)
      frontDirty = true
      wake()

      if (reshape) {
        touch(d, true)
      }
    }

    return true
  }

  // A snowball in the air. Where it meets a drift it bursts, and most of its
  // snow stays there; past the box it falls out of the window.
  const fly = dt => {
    const wasY = ball.y

    ball.vy += SNOW.gravity * dt
    ball.x += ball.vx * dt
    ball.y += ball.vy * dt

    for (const d of shown) {
      const i = Math.floor((ball.x - d.x) / SNOW.col)

      if (i < 0 || i >= d.n) {
        continue
      }

      const base = d.y + d.drop[i]
      const crest = base - d.h[i]

      if (ball.vy > 0 && wasY < base && ball.y + ball.r > crest) {
        const { x, vx, vy, snow } = ball
        const burst = clamp(Math.hypot(vx, vy) / 2400, 0.08, 0.4)

        ball = null
        shed(x, crest - 2, snow * burst + heapAround(d, x, snow * (1 - burst)), vx, -vy)
        touch(d, true)

        return
      }
    }

    if (ball.y - ball.r > H || ball.x + ball.r < 0 || ball.x - ball.r > W) {
      ball = null
      frontDirty = true
    }
  }

  /* One step of time */

  const step = dt => {
    clock += dt

    const most = SNOW.slope * SNOW.col
    const scale = pageScale()

    for (const d of shown) {
      // every frame, for as long as its box keeps moving
      if (!follow(d, scale)) {
        continue
      }

      // Snow arrives at the rate the flakes cross this ledge. Which flake it
      // was does not matter: it lands at a random spot along the box.
      // A box that is still filling up also catches the snow too fine to see
      // falling, so it is full about as soon as if it had not started bare.
      const young = d.age < GROW

      d.owed += flux * d.w * dt * fall * (young ? FINE : 1)
      d.age += dt * fall

      while (d.owed >= 1) {
        d.owed -= 1

        const amount = SNOW.flake * (0.5 + rand(SNOW.landFrom, 1))

        if (young ? gather(d, amount / 2) : settle(d, Math.floor(Math.random() * d.n), amount)) {
          touch(d, false)
        }
      }

      // A drift that has come to rest costs nothing until it is disturbed.
      if (d.awake <= 0) {
        continue
      }

      if (d.load > 0) {
        plough(d, dt)
      }

      const h = d.h
      let moved = false

      // Snow steeper than it can hold slides to the lower side.
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < d.n - 1; i++) {
          const a = h[i] - d.drop[i]
          const b = h[i + 1] - d.drop[i + 1]
          const over = Math.abs(a - b) - most

          if (over > 0.01) {
            const shift = Math.min(over * 0.32, a > b ? h[i] : h[i + 1])

            if (a > b) {
              h[i] -= shift
              h[i + 1] += shift
            } else {
              h[i + 1] -= shift
              h[i] += shift
            }

            moved ||= shift > 0.004
          }
        }
      }

      // fresh snow cannot hold a sharp point: a crest sinks into its shoulders
      for (let i = 2; i < d.n - 2; i++) {
        const peak = h[i] - (h[i - 2] + h[i + 2]) / 2 - 0.5

        if (peak > 0) {
          h[i] -= peak * 0.2
          h[i - 1] += peak * 0.1
          h[i + 1] += peak * 0.1
          moved ||= peak > 0.02
        }
      }

      // Past either end it has nothing to rest on and falls.
      for (let i = 0; i < d.n; i++) {
        if (d.limit[i] === 0 && h[i] > 0.05) {
          const spill = Math.min(h[i], 0.4 + h[i] * 0.2)
          h[i] -= spill
          moved = true

          if (Math.random() < spill * 0.5) {
            shed(d.x + (i + 0.5) * SNOW.col, d.y + d.drop[i], spill * 6, i < d.n / 2 ? -40 : 40, 0)
          }
        }
      }

      d.awake--

      if (moved) {
        d.dirty = true
        frontDirty = true

        // sliding snow keeps the drift awake; a flake bedding in does not, and
        // on a growing drift, where many land, that takes a limit
        if (d.awake > 2 && clock - d.stirred < 1.5) {
          d.awake = 40
        }
      }
    }

    if (ball?.held) {
      const pull = 1 - Math.exp(-dt / 0.03)

      ball.x += (pointer.x - ball.x) * pull
      ball.y += (pointer.y - ball.y) * pull
    } else if (ball) {
      fly(dt)
    }

    if (loose.length) {
      const wind = SNOW.wind * (Math.sin(clock * 0.13) + 0.6 * Math.sin(clock * 0.047 + 1.3) + 0.25 * Math.sin(clock * 0.71))

      for (let i = loose.length - 1; i >= 0; i--) {
        const p = loose[i]

        p.age += dt
        p.vy += SNOW.gravity * p.heavy * dt
        p.vx += (wind * 0.5 - p.vx) * p.drag * dt
        p.vy -= p.vy * p.drag * 0.4 * dt
        p.x += p.vx * dt
        p.y += p.vy * dt

        if (p.age > p.life || p.y > H + 10) {
          loose[i] = loose[loose.length - 1]
          loose.pop()
        }
      }
    }
  }

  /* Painting */

  // The drift's picture, kept until its snow changes. Drawn in the box's own
  // coordinates: (0, 0) is the box's top left corner.
  const renderDrift = d => {
    const { h, drop, n } = d
    const width = Math.ceil(d.w) + PAD * 2

    if (!d.cache) {
      d.cache = document.createElement('canvas')
    }

    const pw = Math.round(width * dpr)
    const ph = Math.round((RISE + FOOT) * dpr)

    if (d.cache.width !== pw || d.cache.height !== ph) {
      d.cache.width = pw
      d.cache.height = ph
    }

    const g = d.cache.getContext('2d')

    g.setTransform(dpr, 0, 0, dpr, PAD * dpr, RISE * dpr)
    g.clearRect(-PAD, -RISE, width, RISE + FOOT)
    d.dirty = false
    d.any = false

    // the outline is the heights rounded off, so the drift reads as soft snow
    if (!d.soft || d.soft.length !== n) {
      d.soft = new Float32Array(n)
      d.pass = new Float32Array(n)
    }

    const soft = d.soft

    soft.set(h)

    for (let pass = 0; pass < 3; pass++) {
      d.pass.set(soft)

      for (let i = 0; i < n; i++) {
        soft[i] = (d.pass[Math.max(0, i - 2)] + d.pass[Math.max(0, i - 1)] * 2 + d.pass[i] * 2 + d.pass[Math.min(n - 1, i + 1)] * 2 + d.pass[Math.min(n - 1, i + 2)]) / 8
      }
    }

    // The edge in front of a slow hand is cut and slides back many times a second.
    // What is drawn follows it a moment behind, and so does not tremble.
    const now = performance.now()
    const near = d.seen?.length === n ? 1 - Math.exp((d.drawn - now) / 50) : 1
    let behind = false

    if (near === 1) {
      d.seen = new Float32Array(n)
    }

    for (let i = 0; i < n; i++) {
      const full = Math.min(soft[i], h[i] + 1.5) * (d.limit[i] > 0 || h[i] > 0.05 ? 1 : 0)

      d.seen[i] += (full - d.seen[i]) * near
      behind ||= Math.abs(full - d.seen[i]) > 0.15
      soft[i] = d.seen[i]
      d.any ||= soft[i] > 0.3
    }

    d.drawn = now

    if (behind) {
      d.dirty = true
      frontDirty = true
    }

    if (d.any) {
      paintBody(d, g)
    }

    // the flakes lying on their own, until the snow around has covered them
    d.crumbs = d.crumbs.filter(c => soft[Math.floor(c.at * n)] < c.r * 1.5)

    for (const c of d.crumbs) {
      g.fillStyle = `rgba(${ink.loose}, 0.9)`
      g.beginPath()
      g.arc(c.at * n * SNOW.col, drop[Math.floor(c.at * n)] - c.r * 0.6, c.r, 0, 6.2832)
      g.fill()

      if (ink.looseLine) {
        g.strokeStyle = ink.looseLine
        g.lineWidth = 0.6
        g.stroke()
      }
    }

    d.any ||= d.crumbs.length > 0
  }

  const paintBody = (d, g) => {
    const { drop, n, soft } = d

    g.beginPath()

    // along the top of the snow, left to right
    for (let i = 0; i < n; i++) {
      g.lineTo((i + 0.5) * SNOW.col, drop[i] - soft[i])
    }

    // and back along the box's edge, sitting just onto it where there is snow
    for (let i = n - 1; i >= 0; i--) {
      g.lineTo((i + 0.5) * SNOW.col, drop[i] + Math.min(1.2, soft[i] * 0.6))
    }

    g.closePath()

    const body = g.createLinearGradient(0, -SNOW.depth * 1.1, 0, 2)
    body.addColorStop(0, ink.driftTop)
    body.addColorStop(0.55, ink.driftTop)
    body.addColorStop(1, ink.driftBase)

    g.save()
    g.shadowColor = ink.driftGlow
    g.shadowBlur = 12 * dpr
    g.fillStyle = body
    g.fill()
    g.restore()

    // on a pale day white snow needs a thin outline to stand off the sky
    if (ink.driftLine) {
      g.strokeStyle = ink.driftLine
      g.lineWidth = 1
      g.stroke()
    }

    // shade where the snow meets the box, and a bright crest on top
    g.save()
    g.clip()
    g.strokeStyle = ink.contact
    g.lineWidth = 2.4
    g.beginPath()

    for (let i = 0; i < n; i++) {
      g.lineTo((i + 0.5) * SNOW.col, drop[i] + 1.4)
    }

    g.stroke()
    g.strokeStyle = ink.driftEdge
    g.lineWidth = 1.5
    g.beginPath()

    for (let i = 0; i < n; i++) {
      g.lineTo((i + 0.5) * SNOW.col, drop[i] - soft[i] + 0.6)
    }

    g.stroke()
    g.restore()

    // Where the snow thins out it fades away, glow and outline with it, or bare
    // box would carry a line and every patch would end in a step.
    const at = i => Math.round((PAD + i * SNOW.col) * dpr) / dpr - PAD

    g.save()
    g.globalCompositeOperation = 'destination-out'

    for (let i = 0; i < n; i++) {
      const gone = 1 - clamp(soft[i] / 2.4, 0, 1)

      if (gone > 0) {
        const from = i ? at(i) : -PAD
        const to = i < n - 1 ? at(i + 1) : Math.ceil(d.w) + PAD

        g.globalAlpha = gone * gone
        g.fillRect(from, -RISE, to - from, RISE + FOOT)
      }
    }

    g.restore()

    // A few crystals catching the light. They are part of the picture, so they
    // cost nothing between repaints; which ones are lit changes about once a
    // second, so the drift twinkles as new snow lands on it.
    for (const s of d.glints) {
      const i = Math.min(n - 1, Math.floor(s.at * n))
      const lit = (hash1(Math.floor(clock * s.rate * 0.7 + s.phase) * 7.31 + s.at * 91.7) - 0.55) / 0.45

      if (soft[i] > 3 && lit > 0) {
        const x = (i + 0.5) * SNOW.col
        const y = drop[i] - soft[i] * (1 - s.deep * 0.7)

        g.fillStyle = dark ? `rgba(190, 222, 255, ${lit * 0.9})` : `rgba(120, 160, 210, ${lit * 0.7})`
        g.fillRect(x - 0.6, y - 0.6, 1.2, 1.2)
        g.fillStyle = dark ? `rgba(190, 222, 255, ${lit * 0.28})` : `rgba(120, 160, 210, ${lit * 0.22})`
        g.fillRect(x - 2, y - 0.3, 4, 0.6)
        g.fillRect(x - 0.3, y - 2, 0.6, 4)
      }
    }
  }

  // The front layer is only as big as it needs to be: from just above the
  // drifts to the bottom of the window, with room at the sides for snow that
  // is knocked sideways. A full-window layer would hold several times the
  // memory for pixels that are never drawn. Sizes move in steps of 64px so the
  // layer is not rebuilt for every small move of the box.
  const fit = () => {
    if (!shown.length) {
      if (box.w) {
        box.w = box.h = 0
        front.width = front.height = 0
        front.style.display = 'none'
      }

      return false
    }

    let x0 = Infinity
    let x1 = -Infinity
    let y0 = Infinity

    for (const d of shown) {
      x0 = Math.min(x0, d.x - REACH)
      x1 = Math.max(x1, d.x + d.w + REACH)
      y0 = Math.min(y0, d.y - RISE - 4)
    }

    // a snowball goes wherever the hand does
    if (ball) {
      x0 = y0 = 0
      x1 = W
    }

    x0 = Math.max(0, Math.floor(x0 / 64) * 64)
    x1 = Math.min(W, Math.ceil(x1 / 64) * 64)
    y0 = Math.max(0, Math.floor(y0 / 64) * 64)

    const covers = box.w > 0 && x0 >= box.x && x1 <= box.x + box.w && y0 >= box.y
    const roomy = (box.whole && !ball) || box.w * box.h > (x1 - x0) * (H - y0) * 1.7

    // while snow is in the air the layer only grows, so nothing is cut off
    if (covers && (!roomy || loose.length || ball)) {
      return true
    }

    box.whole = ball !== null
    box.x = x0
    box.y = y0
    box.w = x1 - x0
    box.h = H - y0
    front.width = Math.round(box.w * dpr)
    front.height = Math.round(box.h * dpr)
    front.style.display = ''
    front.style.left = `${box.x}px`
    front.style.top = `${box.y}px`
    front.style.width = `${box.w}px`
    front.style.height = `${box.h}px`
    // drawing stays in window coordinates
    fg.setTransform(dpr, 0, 0, dpr, -box.x * dpr, -box.y * dpr)
    wide = true
    bands = []

    return true
  }

  const paintBall = () => {
    const { x, y, r, seed } = ball
    const body = fg.createLinearGradient(0, y - r, 0, y + r)

    // the drift's own colours, white for the most part and shaded underneath
    body.addColorStop(0, ink.driftTop)
    body.addColorStop(0.55, ink.driftTop)
    body.addColorStop(1, ink.driftBase)

    fg.save()
    fg.shadowColor = ink.driftGlow
    fg.shadowBlur = 6 * dpr
    fg.fillStyle = body
    fg.beginPath()

    // pressed together by hand, so not quite round
    for (let k = 0; k < 28; k++) {
      const a = (k / 28) * 6.2832
      const out = r * (0.89 + 0.11 * (noise1(seed + 1.6 * Math.cos(a)) + noise1(seed + 40 + 1.6 * Math.sin(a))))

      fg.lineTo(x + Math.cos(a) * out, y + Math.sin(a) * out)
    }

    fg.closePath()
    fg.fill()
    fg.restore()

    if (ink.driftLine) {
      fg.strokeStyle = ink.driftLine
      fg.lineWidth = 1
      fg.stroke()
    }
  }

  const paintFront = () => {
    if (!fit()) {
      loose.length = 0
      ball = null
      wide = false // nothing on the layer, so nothing left to wipe
      return
    }

    // Wipe only what the last paint touched: the whole layer if loose snow was
    // flying, else just the strips the drifts sat in.
    if (wide) {
      fg.clearRect(0, 0, W, H)
    } else {
      for (const [x, y, w, h] of bands) {
        fg.clearRect(x, y, w, h)
      }
    }

    bands = []

    for (const d of shown) {
      if (d.dirty || !d.cache) {
        renderDrift(d)
      }

      const x = Math.round(d.x * dpr) / dpr - PAD
      const y = Math.round(d.y * dpr) / dpr - RISE

      if (d.any) {
        fg.drawImage(d.cache, x, y, d.cache.width / dpr, d.cache.height / dpr)
      }

      bands.push([x - 1, y - 1, d.cache.width / dpr + 2, RISE + FOOT + 2])
    }

    wide = loose.length > 0 || ball !== null

    if (ball) {
      paintBall()
    }

    for (const p of loose) {
      const left = 1 - p.age / p.life
      const alpha = p.heavy === 1 ? Math.min(1, left * 2.5) * (0.62 + 0.11 * p.r) : left * 0.5

      fg.fillStyle = `rgba(${ink.loose}, ${alpha})`
      fg.beginPath()
      fg.arc(p.x, p.y, p.r, 0, 6.2832)
      fg.fill()

      if (ink.looseLine && p.heavy === 1) {
        fg.strokeStyle = ink.looseLine
        fg.lineWidth = 0.6
        fg.stroke()
      }
    }
  }

  // Busy: every frame, while snow or the box is moving.
  const frame = now => {
    const dt = clamp((now - last) / 1000, 0, 0.05)

    last = now
    step(dt)

    // a frame with nothing new on it is not painted, so it costs no redraw
    if (frontDirty || loose.length || wide) {
      frontDirty = false
      paintedAt = now
      paintFront()
    }

    const moving = loose.length > 0 || ball !== null || wide || now < busyUntil || shown.some(d => d.awake > 2)

    raf = moving && running ? requestAnimationFrame(frame) : 0
  }

  // At rest: a few times a second, to notice the user and the box, and to let
  // new snow settle. The drift is repainted at most twice a second here, and
  // not at all in a lull, because every repaint is a frame the app must draw.
  const rest = () => {
    const now = performance.now()

    // the UI scale changes without a resize event
    if (pageScale() !== scale) {
      resize()
    }

    // The sky has not said it is showing the newest scene (seen on some
    // launches, and when the theme is switched on in a running app). Send it
    // again, as plain pixels every third time; the third try starts a new
    // sky, and the fifth, some 20 s in, moves the sky onto the page, where
    // nothing is handed over. After that it is sent less and less often:
    // whatever held it up may take a while to pass.
    if (sky?.up() && landed !== painted && retries < 14 && now - askedAt > Math.min(30000, 1500 * 1.5 ** retries)) {
      if (!retries) {
        console.warn(`[snowdrift] the scene has not reached the sky (${reached}); sending it again`)
      }

      retries++
      jot(`scene ${painted}: not landed (${reached}), retry ${retries}`)

      if (retries === 3) {
        askedAt = now
        sky.again()
      } else if (retries === 5) {
        askedAt = now
        sky.home()
      } else {
        repaintScene(retries % 3 === 1)
      }
    } else if (sky?.up() && landed === painted && checked !== painted && now - landedAt > 1500 && now - shownAt > 1500) {
      // The sky says the scene is in its frames. Look at what its canvas
      // really holds, once per scene: if that is bare ground, the frames are
      // not arriving, and a new sky is what has been seen to cure it. If the
      // new one fares no better, the sky moves onto the page for good.
      const spread = sky.look()

      checked = painted
      jot(`scene ${painted}: the page sees ${spread === null ? 'nothing it can read' : `spread ${spread}`}`)

      if (spread !== null && spread < FLAT && doubts < 2) {
        doubts++
        console.warn(`[snowdrift] the sky says it shows the scene, but its canvas is bare; ${doubts === 1 ? 'starting a new sky' : 'drawing the sky on the page'}`)
        askedAt = now
        doubts === 1 ? sky.again() : sky.home()
      }
    }

    const wasLanding = landing

    look()

    // With motion reduced nothing moves by itself, but the picture still has to
    // be the right one: the drift goes where its box goes, and the scene dims
    // when a chat opens. It is painted again only when one of them changed.
    if (!running) {
      if (landing !== wasLanding) {
        sky?.call('hold')
      }

      const scale = pageScale()

      for (const d of shown) {
        follow(d, scale)
      }

      if (frontDirty) {
        frontDirty = false
        paintFront()
      }

      return
    }

    checkPresence(now)

    if (raf) {
      return
    }

    step(Math.min(0.6, (now - last) / 1000))
    last = now

    if (frontDirty && now - paintedAt > 480) {
      frontDirty = false
      paintedAt = now
      paintFront()
    }
  }

  const still = () => {
    look()
    tellSky()
    wide = true
    paintFront()
  }

  const play = () => {
    cancelAnimationFrame(raf)
    clearInterval(idle)
    raf = idle = 0
    running = !motion.matches && !document.hidden
    snowing = enabled && snowing

    if (motion.matches) {
      ball = null
      loose.length = 0 // or what was in the air would hang there
    }

    still()

    if (running) {
      shownAt = performance.now()
      last = performance.now()
      idle = setInterval(rest, 250)
      sky?.call('start')
      wake()
    } else {
      sky?.call('hold')

      // with motion reduced the box is still followed; hidden, nothing is
      if (!document.hidden) {
        idle = setInterval(rest, 250)
      }
    }
  }

  const resize = () => {
    // everything the plugin draws lives in layout px: under the Webapp's CSS
    // zoom the window reports screen px, and one layout px covers `scale` of them
    scale = pageScale()

    W = window.innerWidth / scale
    H = window.innerHeight / scale
    // a bitmap px per layout px; CSS zoom adds its share of physical pixels
    dpr = Math.min(2, (window.devicePixelRatio || 1) * scale)
    box.w = 0 // the front layer is measured again at the new size
    skyDpr = Math.min(dpr, SNOW.skyScale)
    sky?.size(W, H, skyDpr)
    flux = sky?.seed(W, H) ?? 0
    repaintScene()

    for (const d of drifts.values()) {
      d.dirty = true
    }

    if (running) {
      still()
    } else {
      play()
    }
  }

  const repaint = () => {
    dark = root.classList.contains('dark')
    ink = dark ? INK.dark : INK.light
    ground = readGround()
    repaintScene()

    for (const d of drifts.values()) {
      d.dirty = true
    }

    play()
  }

  const onFocus = () => {
    focused = true
    present()
  }

  // In another app: the snow carries on for a moment, then stops.
  const onBlur = () => {
    focused = false
    seen = performance.now()
    release()
  }

  const noteVisibility = () => jot(`window ${document.hidden ? 'hidden' : 'visible'}`)
  const listen = { capture: true, passive: true }

  window.addEventListener('resize', resize)
  window.addEventListener('focus', onFocus)
  window.addEventListener('blur', onBlur)
  window.addEventListener('pointermove', onMove, listen)
  window.addEventListener('pointerdown', onDown, { capture: true }) // not passive: taking snow takes the press
  window.addEventListener('pointerup', onUp, listen)
  window.addEventListener('pointercancel', onCancel, listen)
  window.addEventListener('keydown', onKey, listen)
  window.addEventListener('wheel', present, listen)
  document.addEventListener('visibilitychange', play)
  document.addEventListener('visibilitychange', noteVisibility)
  motion.addEventListener('change', play)

  landing = !root.hasAttribute('data-route-covered') && document.querySelector(EMPTY_MARK) !== null
  ground = readGround()
  resize()
  play()

  jot(`stage: ${Math.round(W)}x${Math.round(H)} @${dpr}, ${dark ? 'dark' : 'light'}, ${document.hidden ? 'hidden' : 'visible'}${motion.matches ? ', reduced motion' : ''}`)

  return {
    // Light/dark changed: take the other inks.
    refresh() {
      if (root.classList.contains('dark') !== dark) {
        repaint()
      }
    },
    // Where things stand, for the sky report.
    report() {
      const spread = sky?.look() ?? null

      return [
        `window ${Math.round(W)}x${Math.round(H)} @${dpr}, ${dark ? 'dark' : 'light'}, ${document.hidden ? 'hidden' : 'visible'}, ${focused ? 'focused' : 'not focused'}${motion.matches ? ', reduced motion' : ''}`,
        `sky: ${sky ? sky.mode() : 'none'}; snow ${enabled ? (snowing ? 'falling' : 'in a lull') : 'off'}`,
        `scene: ${painted} painted, ${landed} landed (${reached}), ${retries} retries, ${doubts} doubts`,
        `the page sees: ${spread === null ? 'nothing it can read' : `spread ${spread}`} (under ${FLAT} is bare ground)`
      ].join('\n')
    },
    // The snow turned on or off. Off clears what has settled, so it starts
    // again from a bare box.
    snow(on) {
      if (on === enabled) {
        return
      }

      enabled = snowing = on
      seen = performance.now()

      if (!on) {
        for (const [el, d] of drifts) {
          sizes.unobserve(el)
          d.dock && sizes.unobserve(d.dock)
        }

        drifts.clear()
        loose.length = 0
        ball = null
      }

      play()
    },
    destroy() {
      cancelAnimationFrame(raf)
      clearInterval(idle)
      window.removeEventListener('resize', resize)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pointermove', onMove, listen)
      window.removeEventListener('pointerdown', onDown, listen)
      window.removeEventListener('pointerup', onUp, listen)
      window.removeEventListener('pointercancel', onCancel, listen)
      window.removeEventListener('keydown', onKey, listen)
      window.removeEventListener('wheel', present, listen)
      sizes.disconnect()
      document.removeEventListener('visibilitychange', play)
      document.removeEventListener('visibilitychange', noteVisibility)
      motion.removeEventListener('change', play)
      sky?.destroy()
      back.remove()
      front.remove()
    }
  }
}

// Mount the snow while this theme is active, and only then.
function snowfall(snow) {
  const root = document.documentElement
  let stage = null
  let pending = 0
  let check = 0
  let told = false

  // Hermes looks a theme up among its terminal skins before plugin themes, so a
  // skin called "snowdrift" (display.skin in config.yaml, or a file in skins/)
  // is painted in place of this one: its colours, none of this file's CSS, and
  // the scene hidden behind the app's own surfaces. The CSS below is the tell.
  const hidden = () => {
    check = 0

    if (told || !stage || getComputedStyle(root).getPropertyValue('--snowdrift-veil').trim()) {
      return
    }

    told = true
    console.warn('[snowdrift] a terminal skin named "snowdrift" is painted instead of this theme')
    host.notify({
      kind: 'warning',
      title: 'Snowdrift is hidden by a terminal skin',
      message: 'A terminal skin named "snowdrift" is painted instead of this theme. Set display.skin back to default in config.yaml, restart Hermes, then pick Snowdrift under Settings → Appearance.'
    })
  }

  const sync = () => {
    pending = 0
    const active = isSnowdrift(root.dataset.hermesTheme ?? '')

    if (active && !stage) {
      stage = createStage(snow)
      check ||= setTimeout(hidden, 2000)
    } else if (!active && stage) {
      stage.destroy()
      stage = null
    } else if (stage) {
      stage.refresh()
    }
  }

  // Theme and mode (the `dark` class) both land on <html>.
  const observer = new MutationObserver(() => {
    pending ||= requestAnimationFrame(sync)
  })
  observer.observe(root, { attributes: true, attributeFilter: ['data-hermes-theme', 'class'] })
  sync()

  return {
    snow(on) {
      snow = on
      stage?.snow(on)
    },
    report: () =>
      [
        `Snowdrift ${VERSION} sky report, ${(performance.now() / 1000).toFixed(1)}s after load`,
        navigator.userAgent,
        `theme "${root.dataset.hermesTheme ?? ''}", shell "${root.dataset.shell ?? ''}", veil "${getComputedStyle(root).getPropertyValue('--snowdrift-veil').trim()}"`,
        stage ? stage.report() : 'no stage: the theme is not active',
        '',
        ...journal
      ].join('\n'),
    stop() {
      observer.disconnect()
      cancelAnimationFrame(pending)
      clearTimeout(check)
      stage?.destroy()
      stage = null
    }
  }
}

/* ── CSS ─────────────────────────────────────────────────────────────────── */

const CSS = `
${T} {
  --snowdrift-rule: color-mix(in srgb, var(--theme-foreground) 13%, transparent);
  /* How much ground colour veils the scene under the sidebar. */
  --snowdrift-veil: 70%;
  --snowdrift-rail: 30%;

  /* One painter for the field: the plugin's layer holds the night, and the
     app's surfaces go clear so it shows through. Same shape as Hermes's own
     window-glass mode. */
  background-color: var(--ui-bg-chrome) !important;
  --ui-chat-surface-background: transparent;
  --ui-sidebar-surface-background: transparent;
  --ui-editor-surface-background: transparent;
  --ui-terminal-surface-background: var(--ui-bg-chrome);
}

${T} body {
  background: transparent !important;
}

${T} [data-contrib-shell],
${T} [data-slot='sidebar-wrapper'] {
  background-color: transparent !important;
}

/* Surfaces that cover their own siblings stay filled, or text shows through text. */
${T} [data-glass-opaque],
${T} [data-glass-raised] {
  --ui-chat-surface-background: var(--ui-bg-chrome);
  --ui-editor-surface-background: var(--ui-bg-chrome);
  --ui-sidebar-surface-background: var(--ui-bg-sidebar);
}

/* The redesigned shell paints the window from its own --portal-* tokens, so it
   gets the same clearance: a clear ground, clear stage veils, no artwork or
   grain over the scene, and a veiled sidebar panel. Pinned page bars keep the
   solid stage colour so a page's cards do not scroll visibly under them. */
${T}[data-shell='portal'] {
  --portal-surface-canvas: transparent !important;
  --portal-surface-stage: var(--ui-bg-chrome) !important;
  --ui-chat-surface-background: transparent !important;
  --ui-editor-surface-background: transparent !important;
  --artwork-paint: linear-gradient(transparent) !important;
  --portal-surface-stage-veil: transparent !important;
  --portal-surface-stage-veil-conversation: transparent !important;
  --artwork-panel-noise: linear-gradient(transparent) !important;
  --artwork-stage-noise: linear-gradient(transparent) !important;
  --portal-sidebar-panel-background: color-mix(in srgb, var(--ui-bg-chrome) var(--snowdrift-veil), transparent) !important;
}

/* Below 640px the rail slides over the page as a sheet painted in the canvas
   colour, so while a sheet is open the canvas is solid again. */
@media (max-width: 639.98px) {
  ${T}[data-shell='portal'][data-portal-sheet] {
    --portal-surface-canvas: var(--ui-bg-chrome) !important;
  }
}

/* By day the trees are dark on pale snow, so the sidebar needs a thicker veil. */
${T}:not(.dark) {
  --snowdrift-veil: 90%;
  --snowdrift-rail: 66%;
}

/* The redesign's navigation rail sits straight on the scene. A light veil
   keeps its labels clear of the trees behind them. */
${T} [data-slot="global-nav"] {
  background-color: color-mix(in srgb, var(--ui-bg-chrome) var(--snowdrift-rail), transparent);
}

/* The scene runs under the classic sidebar too, behind a veil. */
${T} [data-slot="sidebar"] {
  background-color: color-mix(in srgb, var(--ui-bg-chrome) var(--snowdrift-veil), transparent) !important;
}

/* The message box is frosted glass: the snow falling behind it shows as a
   soft blur, and the drift rests on its top edge. */
${T} ${COMPOSER} {
  --composer-fill: color-mix(in srgb, var(--ui-bg-editor) 72%, transparent) !important;
  -webkit-backdrop-filter: blur(14px) saturate(1.3);
  backdrop-filter: blur(14px) saturate(1.3);
  border-color: color-mix(in srgb, var(--theme-midground) 26%, var(--snowdrift-rule)) !important;
}
`

/* ── The theme ───────────────────────────────────────────────────────────── */

const THEME = {
  name: NAME,
  label: 'Snowdrift',
  description: 'Snow falls over a moonlit winter night and settles on the message box. Brush or click it and it drops away.',
  // Day: an overcast winter morning.
  colors: {
    background: '#e4ebf2',
    foreground: '#162030',
    card: '#f1f5f9',
    cardForeground: '#162030',
    muted: '#d6dfe9',
    mutedForeground: '#55637a',
    popover: '#f5f8fb',
    popoverForeground: '#162030',
    primary: '#1c69ad',
    primaryForeground: '#ffffff',
    secondary: '#d6dfe9',
    secondaryForeground: '#162030',
    accent: '#cdd8e4',
    accentForeground: '#162030',
    border: '#c2cedb',
    input: '#b5c2d2',
    ring: '#1c69ad',
    midground: '#1c69ad',
    midgroundForeground: '#ffffff',
    composerRing: '#1c69ad',
    destructive: '#c4303c',
    destructiveForeground: '#ffffff',
    sidebarBackground: '#dfe7ef',
    sidebarBorder: '#c6d1dd',
    userBubble: '#d7e0ea',
    userBubbleBorder: '#c2cedb'
  },
  // Night: blue-black, with the pale blue of moonlit snow as the accent.
  darkColors: {
    background: '#070a13',
    foreground: '#e8eef8',
    card: '#0d1322',
    cardForeground: '#e8eef8',
    muted: '#121a2c',
    mutedForeground: '#8a97ae',
    popover: '#0f1626',
    popoverForeground: '#e8eef8',
    primary: '#a8d2ff',
    primaryForeground: '#06111f',
    secondary: '#121a2c',
    secondaryForeground: '#e8eef8',
    accent: '#182237',
    accentForeground: '#e8eef8',
    border: '#1d283b',
    input: '#27344b',
    ring: '#a8d2ff',
    midground: '#a8d2ff',
    midgroundForeground: '#06111f',
    composerRing: '#a8d2ff',
    destructive: '#ff7a86',
    destructiveForeground: '#16060a',
    sidebarBackground: '#070a13',
    sidebarBorder: '#161f31',
    userBubble: '#111a2b',
    userBubbleBorder: '#222e44'
  },
  terminal: {
    foreground: '#162030',
    cursor: '#1c69ad',
    selectionBackground: '#1c69ad33',
    black: '#162030',
    red: '#c4303c',
    green: '#17803d',
    yellow: '#a76400',
    blue: '#1c69ad',
    magenta: '#8a43b8',
    cyan: '#0b7c8a',
    white: '#6b788c',
    brightBlack: '#55637a',
    brightRed: '#d9434f',
    brightGreen: '#1f9a4c',
    brightYellow: '#c27a0a',
    brightBlue: '#2a82d0',
    brightMagenta: '#a25bd0',
    brightCyan: '#1295a5',
    brightWhite: '#162030'
  },
  darkTerminal: {
    foreground: '#e8eef8',
    cursor: '#a8d2ff',
    selectionBackground: '#a8d2ff38',
    black: '#070a13',
    red: '#ff7a86',
    green: '#7fdca4',
    yellow: '#f2cf85',
    blue: '#7fb8ff',
    magenta: '#c3a6ff',
    cyan: '#84dcec',
    white: '#c5cfdf',
    brightBlack: '#5d6a82',
    brightRed: '#ff9ea7',
    brightGreen: '#a4ebbf',
    brightYellow: '#f8dfa8',
    brightBlue: '#a8d2ff',
    brightMagenta: '#d8c5ff',
    brightCyan: '#aeeaf5',
    brightWhite: '#ffffff'
  },
  customCSS: CSS
}

export default {
  id: PLUGIN.id,
  name: PLUGIN.name,
  register(ctx) {
    let snow = ctx.storage.get('snow', true) !== false
    const fall = snowfall(snow)

    ctx.register({ id: NAME, area: THEMES_AREA, data: THEME })
    ctx.register({
      id: 'snow',
      area: PALETTE_AREA,
      data: {
        id: `${NAME}.snow`,
        label: 'Snowdrift: Toggle snowfall',
        keywords: ['snow', 'snowfall', 'snowdrift', 'flakes', 'drift', 'animation'],
        detail: () => (snow ? 'On' : 'Off'),
        detailVariant: 'state',
        run: () => {
          snow = !snow
          ctx.storage.set('snow', snow)
          fall.snow(snow)
        }
      }
    })
    // A packaged app's console is hard to get at, so what the sky did goes to
    // the clipboard on request. Nothing is sent anywhere.
    ctx.register({
      id: 'report',
      area: PALETTE_AREA,
      data: {
        id: `${NAME}.report`,
        label: 'Snowdrift: Copy sky report',
        keywords: ['snowdrift', 'sky', 'scene', 'report', 'diagnostics', 'debug'],
        run: () => {
          const text = fall.report()

          const copied = () => host.notify({ kind: 'success', title: 'Sky report copied', message: 'Paste it into the issue.' })

          // the older way, for when the palette has taken the focus the clipboard asks for
          const byHand = () => {
            const field = document.createElement('textarea')

            field.value = text
            field.style.cssText = 'position:fixed;left:0;top:0;opacity:0;'
            document.body.append(field)
            field.select()

            const done = document.execCommand('copy')

            field.remove()

            done
              ? copied()
              : host.notify({ kind: 'warning', title: 'Sky report', message: 'The clipboard could not be reached. The report is in the console (Ctrl Shift I).' })
          }

          console.info(text)
          navigator.clipboard.writeText(text).then(copied, byHand)
        }
      }
    })
    ctx.onDispose(fall.stop)
  }
}
