#!/usr/bin/env node
/*
 * ae-mcp.js — MCP server exposing After Effects to any MCP client.
 *
 * Zero dependencies. Speaks newline-delimited JSON-RPC on stdio and forwards
 * every tool call to the AE MCP Bridge panel running inside After Effects.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');
const { analyse, CHECKS, GROUPS } = require('./proof.js');
const jev = require('./jev.js');

const PORT = parseInt(process.env.AE_BRIDGE_PORT || '7788', 10);
const STATE_PATH = path.join(os.homedir(), '.ae-mcp-bridge.json');
const ROOT = path.join(__dirname, '..');

/* The panel generates a shared secret on first run and stores it here. Without
   it the bridge refuses every call — which is what stops a web page you happen
   to be visiting from driving After Effects. */
function bridgeToken() {
  if (process.env.AE_BRIDGE_TOKEN) { return process.env.AE_BRIDGE_TOKEN; }
  try {
    const t = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')).token;
    if (t) { return t; }
  } catch (e) { /* fall through */ }
  throw new Error(
    'No bridge token found. Open the AE MCP Bridge panel in After Effects once — ' +
    'it writes a token to ' + STATE_PATH + ' on first run. ' +
    'You can also set AE_BRIDGE_TOKEN.');
}

const HOST = '127.0.0.1';
const MAX_IMAGE_PX = parseInt(process.env.AE_BRIDGE_MAX_PX || '1024', 10);
const SERVER_NAME = 'after-effects';
const SERVER_VERSION = require(path.join(ROOT, 'package.json')).version;
/* Newest first. An unknown request gets the newest we speak, per the spec. */
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/* ------------------------------------------------------------------ */
/* Bridge transport                                                    */
/* ------------------------------------------------------------------ */

function bridge(fn, args) {
  return new Promise((resolve, reject) => {
    let token;
    try { token = bridgeToken(); } catch (e) { return reject(e); }

    const body = JSON.stringify({ fn, args: args || {} });
    const req = http.request(
      { host: HOST, port: PORT, path: '/call', method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-AE-Bridge-Token': token
        },
        timeout: 300000 },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { data += d; });
        res.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(data); }
          catch (e) { return reject(new Error('Bridge sent malformed JSON: ' + data.slice(0, 300))); }
          if (!parsed.ok) { return reject(new Error(parsed.error)); }
          resolve(parsed.result);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('After Effects did not respond within 5 minutes. It is probably busy ' +
                       'rendering or showing a modal dialog — check the app.'));
    });
    req.on('error', (e) => {
      if (e.code === 'ECONNREFUSED') {
        reject(new Error(
          'Cannot reach the AE MCP Bridge on ' + HOST + ':' + PORT + '. Open After Effects ' +
          'and show the panel: Window ▸ Extensions ▸ AE MCP Bridge.'));
      } else { reject(e); }
    });
    req.write(body);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/* Images                                                              */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* After Effects returns from saveFrameToPng before the bytes are on disk: the
   file shows up at size 0 and fills in a few hundred ms later. The panel waits
   too, but this side must not depend on the panel being the matching build.
   Polls asynchronously so other calls keep flowing meanwhile. */
async function waitForStableFile(filePath, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 60000);
  const png = /\.png$/i.test(filePath);
  let last = -1, stable = 0;
  for (;;) {
    let size = -1;
    try { size = fs.statSync(filePath).size; } catch (e) { size = -1; }
    /* A PNG can sit at one size mid-write; it is only done at its IEND chunk. */
    if (size > 0 && size === last && (!png || pngComplete(filePath, size))) {
      if (++stable >= 2) { return true; }
    } else {
      stable = 0;
    }
    last = size;
    if (Date.now() > deadline) { return false; }
    await sleep(40);
  }
}

function pngComplete(filePath, size) {
  if (size < 12) { return false; }
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const tail = Buffer.alloc(12);
    fs.readSync(fd, tail, 0, 12, size - 12);
    return tail.toString('latin1', 4, 8) === 'IEND';
  } catch (e) {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) {} }
  }
}

function runAsync(bin, argv) {
  return new Promise((resolve, reject) => {
    execFile(bin, argv, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; return reject(err); }
      resolve(stdout);
    });
  });
}

/* Fit a full-size PNG into a box that is sane to send through the model:
   sips on macOS (built in), ffmpeg elsewhere, or the original if neither. */
async function scaleInto(src, dst, box) {
  if (process.platform === 'darwin') {
    try { await runAsync('sips', ['-Z', String(box), src, '--out', dst]); return fs.existsSync(dst); } catch (e) {}
  }
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) { return false; }
  try {
    await runAsync(ffmpeg, ['-y', '-loglevel', 'error', '-i', src, '-vf',
      'scale=w=' + box + ':h=' + box + ':force_original_aspect_ratio=decrease', dst]);
    return fs.existsSync(dst);
  } catch (e) { return false; }
}

async function pngToBase64(srcPath, keep, downscale, width) {
  if (!(await waitForStableFile(srcPath))) {
    throw new Error('After Effects never finished writing ' + srcPath);
  }
  let usePath = srcPath;
  /* Scale in place beside the source: the OS temp dir isn't writable from
     every context this server gets spawned in. */
  const scaled = srcPath.replace(/\.png$/i, '') + '_scaled.png';
  const box = downscale > 1 && width ? Math.min(MAX_IMAGE_PX, Math.round(width / downscale)) : MAX_IMAGE_PX;
  if (await scaleInto(srcPath, scaled, box)) { usePath = scaled; }

  const buf = fs.readFileSync(usePath);
  try { if (usePath !== srcPath) fs.unlinkSync(usePath); } catch (e) {}
  if (!keep) { try { fs.unlinkSync(srcPath); } catch (e) {} }
  return buf.toString('base64');
}

/* ------------------------------------------------------------------ */
/* ffmpeg                                                              */
/* ------------------------------------------------------------------ */

let ffmpegPath = null;
function findFfmpeg() {
  if (ffmpegPath !== null) { return ffmpegPath; }
  if (process.env.FFMPEG && fs.existsSync(process.env.FFMPEG)) { return (ffmpegPath = process.env.FFMPEG); }
  /* MCP clients often start servers with a bare PATH, so look in the usual
     install places before asking the shell. */
  const candidates = process.platform === 'win32'
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'),
       'C:\\ffmpeg\\bin\\ffmpeg.exe',
       path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
       path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe'),
       'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe']
    : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) { return (ffmpegPath = c); }
  }
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8' });
    ffmpegPath = out.split(/\r?\n/)[0].trim() || false;
  } catch (e) { ffmpegPath = false; }
  return ffmpegPath;
}

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

const TIME = { type: ['number', 'string'],
  description: 'Seconds (2.5), frames ("75f") or timecode ("0:00:02:15").' };

const S = {
  comp: { type: ['string', 'number'], description: 'Composition name or id. Omit for the comp open in the timeline.' },
  layer: { type: ['string', 'number'], description: 'Layer name, or its 1-based index. Omit for the single selected layer.' },
  layers: { description: 'Many layers in one undo step, instead of "layer": an array of names/indices, "selected", "all", or {match:"regex"}.' },
  path: { type: 'array', items: { type: 'string' },
          description: 'Property path from the layer, e.g. ["Transform","Position"], ["Effects","ADBE Gaussian Blur 2","ADBE Gaussian Blur 2-0001"], ["Masks","Mask 1","Mask Path"], ["Contents","Group 1","Transform","Rotation"], ["Text","Source Text"]. Display names follow After Effects\' UI language; matchNames work in every language.' },
  time: TIME
};

const obj = (properties, required) => ({ type: 'object', properties, ...(required && required.length ? { required } : {}) });

const TOOLS = [
  /* ---------------- Read ---------------- */
  {
    name: 'ae_project_info',
    description: 'Overview of the open project: file path, every composition (size, duration, fps, layer count), the active comp and the playhead. Cheap — call this first.',
    inputSchema: obj({}),
    fn: 'project_info'
  },
  {
    name: 'ae_comp_tree',
    description: 'The layer stack of one comp: each layer\'s kind, timing, parenting, transform, effects, and animatedProperties — every keyframed or expression-driven property anywhere in the layer (text animators, trim paths, masks, effects included). Trust isAnimated over the transform summary.',
    inputSchema: obj({
      comp: S.comp,
      transforms: { type: 'boolean', description: 'Include transform summaries. Default true.' },
      effects: { type: 'boolean', description: 'Include effect lists. Default true.' },
      animation: { type: 'boolean', description: 'Scan for animation. Default true; false for a fast structural read.' }
    }),
    fn: 'comp_tree'
  },
  {
    name: 'ae_layer_detail',
    description: 'Deep read of one layer: property tree with values, every keyframe (index, time, frame, value, interpolation, ease, speed) and every expression (with any error). Pass "path" to read one group or property — for Source Text that returns the full character and paragraph style.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer,
      path: { type: 'array', items: { type: 'string' }, description: 'Only read this property or group.' },
      maxDepth: { type: 'number', description: 'Recursion depth. Default 4.' },
      includeDefaults: { type: 'boolean', description: 'Include untouched properties. Default false.' }
    }),
    fn: 'layer_detail'
  },
  {
    name: 'ae_find_animation',
    description: 'Everything that animates on a layer or across a comp — keyframes and expressions anywhere in the property tree, with broken expressions flagged. Use before concluding a layer is static.',
    inputSchema: obj({ comp: S.comp, layer: S.layer }),
    fn: 'find_animation'
  },
  {
    name: 'ae_proof',
    description: 'Proof-read a comp. Samples where everything is over time and screens it for the mechanical mistakes the eye stops seeing: elements overlapping or clipped by the frame, jitter and flicker, one-frame pops, keys off the frame grid, linear easing, text too small or too brief to read, uneven staggers, missing motion blur on fast moves, broken expressions, solo switches left on, an empty first frame. Returns findings ranked error → warning → note, each with the layers, the time to look at and the fix, plus "look_at" times to render. Read-only — nothing moves, not even the playhead. action "checks" lists everything it screens.',
    inputSchema: obj({
      action: { type: 'string', enum: ['run', 'checks'], description: 'Default "run".' },
      comp: S.comp,
      start: { ...TIME, description: 'Default work area start.' },
      duration: { ...TIME, description: 'Default work area duration.' },
      samples: { type: 'number', description: 'How many moments to sample (default 60, max 240). More catches finer jitter and costs time.' },
      staging: { type: 'boolean', description: 'Judge composition (focal point, hierarchy, use of the frame). Default: on for comps that have their own full-frame background, off for overlays. Pass true for a scene comp that gets its background from a master.' },
      severity: { type: 'string', enum: ['error', 'warn', 'note'], description: 'Lowest severity to report. Default note (everything).' },
      group: { type: 'string', enum: ['space', 'jitter', 'timing', 'physics', 'integrity'], description: 'Only this group of checks.' },
      limit: { type: 'number', description: 'Most findings to return. Default 60.' }
    }),
    custom: 'proof'
  },
  {
    name: 'ae_selection',
    description: 'What the user has selected: active comp, playhead (seconds and frame), work area, selected layers, selected properties with their paths and selected keyframes. Use when they say "this", "these keys", "here".',
    inputSchema: obj({}),
    fn: 'selection'
  },
  {
    name: 'ae_list_items',
    description: 'The Project panel: comps, footage, solids, folders — ids, sizes, durations, source files, and usedIn (the comps each one is placed in).',
    inputSchema: obj({ kind: { type: 'string', enum: ['comp', 'footage', 'solid', 'folder', 'placeholder'] } }),
    fn: 'list_items'
  },
  {
    name: 'ae_catalog',
    description: 'Look things up the way the app\'s panels do: installed effects (display name, matchName, category), animation presets (.ffx), fonts (PostScript names for text styling), render-settings and output-module templates.',
    inputSchema: obj({
      kind: { type: 'string', enum: ['effects', 'presets', 'fonts', 'render_templates', 'output_templates'] },
      query: { type: 'string', description: 'Case-insensitive search.' },
      category: { type: 'string', description: 'Effects only: an Effects & Presets category, e.g. "Blur & Sharpen".' },
      limit: { type: 'number', description: 'Default 60.' }
    }, ['kind']),
    fn: 'catalog'
  },

  /* ---------------- See ---------------- */
  {
    name: 'ae_render_frame',
    description: 'Render frames and look at them. Nothing = the playhead frame; "time" = one moment; "times" = specific moments; "frames" = N evenly spaced across the work area. More than 3 frames come back as one contact sheet. Use after every visual edit.',
    inputSchema: obj({
      comp: S.comp,
      time: TIME,
      times: { type: 'array', items: TIME, description: 'One frame per entry.' },
      frames: { type: 'number', description: 'Evenly spaced frames across the range (2-12 is sensible).' },
      start: { ...TIME, description: 'With "frames": range start. Default work area start.' },
      duration: { ...TIME, description: 'With "frames": range length. Default work area duration.' },
      downscale: { type: 'number', description: 'Return the image at 1/N size. Default 2; 1 for detail. Rendering uses the comp\'s own resolution setting and never changes it.' },
      sheet: { type: 'boolean', description: 'Force (true) or refuse (false) a contact sheet. Default: sheet when more than 3 frames.' }
    }),
    fn: 'render_frame',
    image: true
  },
  {
    name: 'ae_review_motion',
    description: 'Watch animation move: samples a range, stitches an MP4 you can open, returns one contact sheet. The only way to judge whether timing and easing feel right — use after animating anything. Pass "note" with the feedback ("too floaty", "lands late") to get a tweak plan. For the faults the eye misses (overlaps, jitter, pops, off-grid keys) run ae_proof as well.',
    inputSchema: obj({
      comp: S.comp,
      start: { ...TIME, description: 'Default work area start.' },
      duration: { ...TIME, description: 'Default work area duration.' },
      frames: { type: 'number', description: 'Samples. Default 16, max 48.' },
      fps: { type: 'number', description: 'MP4 playback rate. Default 12.' },
      downscale: { type: 'number', description: 'Image size 1/N. Default 4.' },
      columns: { type: 'number', description: 'Contact sheet columns. Default 6.' },
      note: { type: 'string', description: 'Feedback on this motion in plain words ("the logo feels floaty and lands late"). Adds a "tweak" section: every move described in words, and with TYPESAFE_API_KEY set, Jev judges which layer and which tweaks the note means and returns exact keyframe edits as an ae_batch plan. Nothing is applied.' }
    }),
    custom: 'review_motion'
  },
  {
    name: 'ae_goto',
    description: 'Drive the user\'s view: open a comp in the viewer, park the playhead, select layers — to show them something. Brings After Effects to the front, so use it when the user asks to be shown. Does not change the project.',
    inputSchema: obj({ comp: S.comp, time: TIME, layer: S.layer, layers: S.layers }),
    fn: 'goto'
  },

  /* ---------------- Animate & edit ---------------- */
  {
    name: 'ae_set_property',
    description: 'Set a property. Without "time": the static value (refused if keyframed). With "time": a keyframe there. Returns before/after. Colours take "#rrggbb" or [r,g,b(,a)]; paths take {vertices,inTangents,outTangents,closed}; Source Text takes a string or style object. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers, path: S.path,
      value: { description: 'Number, [x,y], [x,y,z], colour, shape, or text.' },
      time: TIME
    }, ['path', 'value']),
    fn: 'set_property'
  },
  {
    name: 'ae_add_keyframes',
    description: 'Write a run of keyframes on one property (or the same property on many layers) in one undo step. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers, path: S.path,
      keys: {
        type: 'array',
        items: obj({
          time: TIME,
          value: { description: 'Same shape the property takes.' },
          interp: { type: 'string', enum: ['linear', 'hold', 'bezier'] },
          ease: { description: '"easy" (F9 Easy Ease), "easy_in", "easy_out", an influence 0.1-100 for both sides, or {in, out, inSpeed, outSpeed}.' },
          spatial: { type: 'string', enum: ['linear', 'auto', 'continuous'], description: 'Motion-path handles, for Position and other spatial properties.' },
          roving: { type: 'boolean' }
        }, ['time', 'value'])
      },
      replace: { type: 'boolean', description: 'Delete existing keyframes first. Default false.' }
    }, ['path', 'keys']),
    fn: 'add_keyframes'
  },
  {
    name: 'ae_edit_keyframes',
    description: 'Change keyframes that already exist: delete, move/retime, scale timing, change values, interpolation, easing, spatial handles, roving, labels, selection, or copy them to another layer/property. Pick keys by index, time, range, "selected" or "all". WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers, path: S.path,
      keys: { description: '"all" (default), "selected", an array of indices (integers) and/or times ("2s","60f","0:00:02:00"), or {from, to} times.' },
      delete: { type: 'boolean' },
      shift: { ...TIME, description: 'Move the picked keys by this much (negative = earlier).' },
      moveTo: { ...TIME, description: 'Move the first picked key here; the rest keep their spacing.' },
      scaleTime: { type: 'number', description: 'Stretch spacing by this factor (2 = twice as slow) around "anchor".' },
      anchor: { ...TIME, description: 'Pivot for scaleTime. Default the first picked key.' },
      value: { description: 'Set every picked key to this value.' },
      offset: { description: 'Add this to each picked key\'s value (number or vector).' },
      interp: { type: 'string', enum: ['linear', 'hold', 'bezier'] },
      ease: { description: 'Same as ae_add_keyframes ease.' },
      spatial: { type: 'string', enum: ['linear', 'auto', 'continuous'] },
      roving: { type: 'boolean' },
      label: { type: 'number', description: 'Keyframe label colour 0-16.' },
      select: { type: 'boolean', description: 'Select (true) or deselect the keys in the timeline.' },
      copyTo: obj({ layer: S.layer, path: S.path, offset: TIME }, [])
    }, ['path']),
    fn: 'edit_keyframes'
  },
  {
    name: 'ae_set_expression',
    description: 'Attach an expression. After Effects validates it; on error nothing changes and the error comes back. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers, path: S.path,
      expression: { type: 'string', description: 'e.g. wiggle(2, 30) or loopOut("cycle").' },
      enabled: { type: 'boolean', description: 'false to attach it switched off.' }
    }, ['path', 'expression']),
    fn: 'set_expression'
  },
  {
    name: 'ae_clear_expression',
    description: 'Remove an expression, keeping the underlying value. WRITE.',
    inputSchema: obj({ comp: S.comp, layer: S.layer, layers: S.layers, path: S.path }, ['path']),
    fn: 'clear_expression'
  },
  {
    name: 'ae_apply_effect',
    description: 'Apply an effect and set parameters. Returns every parameter with its value. Find names with ae_catalog {kind:"effects"}. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers,
      effect: { type: 'string', description: 'Display name ("Gaussian Blur") or matchName ("ADBE Gaussian Blur 2").' },
      name: { type: 'string', description: 'Rename this instance.' },
      params: { type: 'object', description: 'Parameter name or matchName → value, e.g. {"ADBE Gaussian Blur 2-0001": 20} or {"Blurriness": 20, "Color": "#ff0000"}. Display names follow After Effects\' UI language; matchNames work in every language.' },
      allowDialog: { type: 'boolean', description: 'Effects that open a file dialog when applied (Apply Color LUT) are refused unless this is true and a person is at the machine.' }
    }, ['effect']),
    fn: 'apply_effect'
  },
  {
    name: 'ae_apply_preset',
    description: 'Apply an animation preset (.ffx) the way Effects & Presets does — by name (searched in After Effects and User Presets) or full path. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers,
      preset: { type: 'string', description: 'Preset name, e.g. "Typewriter", or an absolute .ffx path.' }
    }, ['preset']),
    fn: 'apply_preset'
  },
  {
    name: 'ae_text',
    description: 'Read or style text. With nothing but the layer, returns the full character/paragraph style. Set "text", "style" (font by PostScript name, fontSize, fillColor, strokeColor, strokeWidth, tracking, leading, justification left/center/right/full, allCaps, fauxBold, baselineShift, boxTextSize…), or per-character "ranges". Returns before/after. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers,
      text: { type: 'string' },
      style: { type: 'object' },
      ranges: { type: 'array', items: obj({ start: { type: 'number' }, end: { type: 'number' }, style: { type: 'object' } }, ['start', 'end', 'style']),
                description: 'Style character ranges (AE 24.3+).' },
      time: { ...TIME, description: 'Keyframe Source Text at this time instead of setting it statically.' }
    }),
    fn: 'text'
  },
  {
    name: 'ae_markers',
    description: 'Comp markers (omit "layer") or layer markers: list, add, update, delete. Markers carry comment, duration, chapter, url, cue point, label, protected region. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer,
      action: { type: 'string', enum: ['list', 'add', 'update', 'delete'] },
      marker: { type: 'object', description: 'add: {time, comment, duration, chapter, url, cuePointName, label, protectedRegion, params}. update: {index|time|comment to find it, set:{…changes, time to move}}. delete: {index|time|comment} or {all:true}.' },
      markers: { type: 'array', items: { type: 'object' }, description: 'Several at once.' }
    }, ['action']),
    fn: 'markers'
  },
  {
    name: 'ae_masks',
    description: 'Layer masks: list, add, update, delete. Shapes as {rect:[left,top,w,h]}, {ellipse:[left,top,w,h]} or {vertices,inTangents,outTangents,closed} in layer space; plus mode, feather, opacity, expansion, inverted, color. Animate a mask by passing "time" or with ae_add_keyframes on ["Masks","Mask 1","Mask Path"]. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer,
      action: { type: 'string', enum: ['list', 'add', 'update', 'delete'] },
      mask: { type: 'object', description: 'The shape/settings; for update/delete, "mask" inside it names the target (name or index).' },
      masks: { type: 'array', items: { type: 'object' } }
    }, ['action']),
    fn: 'masks'
  },
  {
    name: 'ae_shape',
    description: 'Draw on a shape layer like the pen/shape tools: rect, ellipse, star, polygon or path, with fill, stroke, trim paths, round corners, repeater and group transform, in one call. Omit "layer" to create a new shape layer. Coordinates are layer space ([0,0] = comp centre on a new layer). WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer,
      name: { type: 'string', description: 'Name of the new layer, or of the group.' },
      shape: { type: 'string', enum: ['rect', 'ellipse', 'star', 'polygon', 'path'] },
      size: { type: 'array', items: { type: 'number' } },
      position: { type: 'array', items: { type: 'number' } },
      roundness: { type: 'number' }, points: { type: 'number' },
      outerRadius: { type: 'number' }, innerRadius: { type: 'number' }, rotation: { type: 'number' },
      path: { type: 'object', description: 'For shape "path": {vertices, inTangents, outTangents, closed}.' },
      fill: { description: 'Colour, or {color, opacity}.' },
      stroke: { description: 'Colour, or {color, width, opacity, lineCap butt/round/projecting, lineJoin miter/round/bevel}.' },
      trim: { type: 'object', description: '{start, end, offset} (percent / degrees).' },
      roundCorners: { type: 'number' },
      repeater: { type: 'object', description: '{copies, offset, position, scale, rotation, startOpacity, endOpacity}.' },
      transform: { type: 'object', description: 'Group transform {anchor, position, scale, rotation, opacity}.' },
      shapes: { type: 'array', items: { type: 'object' }, description: 'Several groups at once, each with the fields above.' },
      into: { type: 'array', items: { type: 'string' }, description: 'Add inside an existing group, e.g. ["Contents","Group 1","Contents"].' }
    }),
    fn: 'shape'
  },
  {
    name: 'ae_add_property',
    description: 'Add anything addable under a property group: effects, masks, shape items, text animators ("ADBE Text Animator", with animate:["ADBE Text Opacity"…]), selectors, etc. "add" is a matchName or display name; "path" is the group ([] = the layer). WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer,
      path: { type: 'array', items: { type: 'string' }, description: 'Group to add into, e.g. ["Text","Animators"] or ["Contents"].' },
      add: { description: 'matchName/name, or an array of them.' },
      name: { type: 'string' },
      index: { type: 'number', description: 'Position within the group.' },
      animate: { description: 'For a text animator: properties to add to it, e.g. ["ADBE Text Opacity","ADBE Text Position 3D"].' }
    }, ['add']),
    fn: 'add_property'
  },
  {
    name: 'ae_remove_property',
    description: 'Remove an effect, mask, shape item, text animator or other added property. WRITE.',
    inputSchema: obj({ comp: S.comp, layer: S.layer, layers: S.layers, path: S.path }, ['path']),
    fn: 'remove_property'
  },
  {
    name: 'ae_property_meta',
    description: 'Rename, enable/disable (the fx switch), reorder or duplicate an effect, mask, shape group or other property group; toggle an expression on/off. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, path: S.path,
      name: { type: 'string' }, enabled: { type: 'boolean' }, index: { type: 'number' },
      duplicate: { type: 'boolean' }, expressionEnabled: { type: 'boolean' }
    }, ['path']),
    fn: 'property_meta'
  },

  /* ---------------- Layers ---------------- */
  {
    name: 'ae_create_layer',
    description: 'Add a layer. WRITE.',
    inputSchema: obj({
      comp: S.comp,
      kind: { type: 'string', enum: ['solid', 'text', 'box_text', 'shape', 'null', 'adjustment', 'camera', 'light', 'precomp', 'footage'] },
      options: {
        type: 'object',
        description: 'name, text, style (text style object), boxSize [w,h], color, width, height, duration, startTime, inPoint, outPoint (times), index, position [x,y], scale, opacity, parent, threeD, label 0-16, lightType parallel/spot/point/ambient, source (comp or footage item name/id, for precomp and footage).'
      }
    }, ['kind']),
    fn: 'create_layer'
  },
  {
    name: 'ae_delete_layer',
    description: 'Delete layers. WRITE.',
    inputSchema: obj({ comp: S.comp, layer: S.layer, layers: S.layers }),
    fn: 'delete_layer'
  },
  {
    name: 'ae_set_layer_props',
    description: 'Layer switches and settings, returning before/after: name, enabled, solo, shy, locked, audioEnabled, threeDLayer, motionBlur, adjustmentLayer, guideLayer, collapseTransformation, effectsActive, timeRemapEnabled, inPoint/outPoint/startTime (times), stretch, parent (name/index/null), index, label 0-16, comment, blendingMode ("multiply", "screen", "add"…), trackMatte {layer, type alpha/alpha_inverted/luma/luma_inverted/none}, quality best/draft/wireframe, samplingQuality bilinear/bicubic, autoOrient off/path/camera, frameBlendingType off/frame_mix/pixel_motion. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers,
      props: { type: 'object', description: 'Attribute → value.' }
    }, ['props']),
    fn: 'set_layer_props'
  },
  {
    name: 'ae_layer_action',
    description: 'Layer operations from the Layer / Edit / Animation menus: duplicate, split (at "time", Edit ▸ Split Layer), copy_to_comp ("target"), sequence (Keyframe Assistant ▸ Sequence Layers, with "overlap"), trim_to_work_area, freeze_frame (at "time"), center_anchor, fit_to_comp ("mode" fit/fill/width/height), align ("to" left/right/top/bottom/hcenter/vcenter/center, relative to the comp). Defaults to the selected layers. WRITE.',
    inputSchema: obj({
      comp: S.comp, layer: S.layer, layers: S.layers,
      action: { type: 'string', enum: ['duplicate', 'split', 'copy_to_comp', 'sequence', 'trim_to_work_area', 'freeze_frame', 'center_anchor', 'fit_to_comp', 'align'] },
      time: TIME, target: S.comp, overlap: TIME, start: TIME,
      mode: { type: 'string', enum: ['fit', 'fill', 'width', 'height'] },
      to: { type: 'string' }, name: { type: 'string' }
    }, ['action']),
    fn: 'layer_action'
  },

  /* ---------------- Compositions & project ---------------- */
  {
    name: 'ae_create_comp',
    description: 'Create a composition. Pass open: true to also open it in the viewer (that brings After Effects to the front). WRITE.',
    inputSchema: obj({
      name: { type: 'string' },
      width: { type: 'number', description: 'Default 1920.' },
      height: { type: 'number', description: 'Default 1080.' },
      frameRate: { type: 'number', description: 'Default 30.' },
      duration: { ...TIME, description: 'Default 10 seconds.' },
      pixelAspect: { type: 'number', description: 'Default 1.' },
      bgColor: { description: '"#rrggbb" or [r,g,b].' },
      folder: { type: 'string' },
      open: { type: 'boolean', description: 'Open it in the viewer. Default false.' }
    }, ['name']),
    fn: 'create_comp'
  },
  {
    name: 'ae_set_comp_settings',
    description: 'Composition settings, returning before/after: name, width, height, frameRate, duration, bgColor, workAreaStart, workAreaDuration, displayStartTime, resolutionFactor, motionBlur, shutterAngle, shutterPhase, frameBlending, draft3d, hideShyLayers, preserveNestedFrameRate, renderer. WRITE.',
    inputSchema: obj({ comp: S.comp, settings: { type: 'object' } }, ['settings']),
    fn: 'set_comp_settings'
  },
  {
    name: 'ae_duplicate_comp',
    description: 'Duplicate a comp. Pass width/height to make a format variant (9x16, 1x1, 16x9…) with top-level layers re-centred. WRITE.',
    inputSchema: obj({
      comp: S.comp, name: { type: 'string' },
      width: { type: 'number' }, height: { type: 'number' },
      recenter: { type: 'boolean', description: 'Default true.' },
      open: { type: 'boolean' }
    }),
    fn: 'duplicate_comp'
  },
  {
    name: 'ae_precompose',
    description: 'Precompose layers. WRITE.',
    inputSchema: obj({
      comp: S.comp,
      layers: { type: 'array', items: { type: ['string', 'number'] }, description: 'Omit for the selection.' },
      name: { type: 'string' },
      moveAllAttributes: { type: 'boolean', description: 'Default true.' }
    }),
    fn: 'precompose'
  },
  {
    name: 'ae_import_file',
    description: 'Import video, image, audio, an image sequence, PSD/AI (flattened or as a comp) or an .aep. Add it to a comp with ae_create_layer kind "footage". WRITE.',
    inputSchema: obj({
      path: { type: 'string', description: 'Absolute path.' },
      sequence: { type: 'boolean' },
      importAs: { type: 'string', enum: ['footage', 'comp', 'comp_cropped', 'project'] },
      name: { type: 'string' }, folder: { type: 'string' }
    }, ['path']),
    fn: 'import_file'
  },
  {
    name: 'ae_item_action',
    description: 'Project panel operations: create_folder, rename, move (into "folder"), label, comment, open (a comp), replace_source ("path"), reload, set_proxy / clear_proxy, interpret ({frameRate, loop, pixelAspect, alpha ignore/straight/premultiplied}), missing (list missing footage), remove_unused, consolidate, reduce ("items" to keep). WRITE.',
    inputSchema: obj({
      action: { type: 'string', enum: ['create_folder', 'rename', 'move', 'label', 'comment', 'open', 'replace_source', 'reload', 'set_proxy', 'clear_proxy', 'interpret', 'missing', 'remove_unused', 'consolidate', 'reduce'] },
      item: { type: ['string', 'number'], description: 'Item name or id.' },
      name: { type: 'string' }, folder: { type: 'string' }, path: { type: 'string' },
      label: { type: 'number' }, comment: { type: 'string' }, sequence: { type: 'boolean' },
      settings: { type: 'object' }, items: { type: 'array', items: { type: ['string', 'number'] } }
    }, ['action']),
    fn: 'item_action'
  },
  {
    name: 'ae_essential_graphics',
    description: 'Motion Graphics templates: add properties to the Essential Graphics panel with editor-friendly names (Source Text, colours, sliders, checkboxes…), list the controls, name the template, open the panel, and export a .mogrt for Premiere Pro. After an export, the first Undo after the next edit may step through an invisible entry. WRITE.',
    inputSchema: obj({
      comp: S.comp,
      action: { type: 'string', enum: ['list', 'add', 'set_name', 'open', 'export'] },
      layer: S.layer, path: S.path,
      name: { type: 'string', description: 'add: the control\'s label in the panel. set_name: the template name.' },
      properties: { type: 'array', items: obj({ layer: S.layer, path: S.path, name: { type: 'string' } }, ['path']),
                    description: 'add several controls at once, in panel order.' },
      file: { type: 'string', description: 'export: where to write the .mogrt (absolute path).' },
      overwrite: { type: 'boolean', description: 'export: replace an existing file.' }
    }, ['action']),
    fn: 'essential_graphics'
  },
  {
    name: 'ae_delete_item',
    description: 'Delete a comp, footage item or folder from the project. WRITE.',
    inputSchema: obj({ item: { type: ['string', 'number'], description: 'Item name or id.' } }, ['item']),
    fn: 'delete_item'
  },
  {
    name: 'ae_new_project',
    description: 'Close the open project and start an empty one. Needs the sandbox guard OFF. Say what happens to unsaved work: saveFirst (true or a path) or discardUnsavedChanges: true. WRITE.',
    inputSchema: obj({
      savePath: { type: 'string', description: 'Save the new project here. Recommended — renders need a file.' },
      saveFirst: { description: 'true to save the current project, or a path to save it as.' },
      discardUnsavedChanges: { type: 'boolean' }
    }),
    fn: 'new_project'
  },
  {
    name: 'ae_open_project',
    description: 'Open an .aep, closing the current one. Same unsaved-work rules as ae_new_project; needs the guard OFF. WRITE.',
    inputSchema: obj({
      path: { type: 'string' },
      saveFirst: { description: 'true, or a path.' },
      discardUnsavedChanges: { type: 'boolean' }
    }, ['path']),
    fn: 'open_project'
  },
  {
    name: 'ae_save_project',
    description: 'Save (or Save As with "path"). WRITE.',
    inputSchema: obj({ path: { type: 'string' } }),
    fn: 'save_project'
  },

  /* ---------------- Render ---------------- */
  {
    name: 'ae_render_video',
    description: 'Background render with aerender — After Effects stays usable. Saves the project first. Returns a jobId for ae_render_status. Template names from ae_catalog. WRITE.',
    inputSchema: obj({
      comp: { type: 'string' },
      output: { type: 'string', description: 'Absolute path, e.g. /path/out.mov' },
      rsTemplate: { type: 'string', description: 'Default "Best Settings".' },
      omTemplate: { type: 'string', description: 'Default "Lossless".' },
      startFrame: { type: 'number' }, endFrame: { type: 'number' },
      save: { type: 'boolean', description: 'Default true.' }
    }, ['comp', 'output']),
    fn: 'render_start'
  },
  {
    name: 'ae_render_status',
    description: 'Background render jobs: status, progress, elapsed, output size, log tail. Survives panel reloads. Omit jobId for all.',
    inputSchema: obj({ jobId: { type: 'string' } }),
    fn: 'render_status'
  },
  {
    name: 'ae_render_cancel',
    description: 'Stop a background render.',
    inputSchema: obj({ jobId: { type: 'string' } }, ['jobId']),
    fn: 'render_cancel'
  },
  {
    name: 'ae_render_queue',
    description: 'The Render Queue panel itself: list, add (comp, output, rsTemplate, omTemplate, start, duration), set, remove, clear, queue_in_ame (send to Media Encoder), render (blocks After Effects until done — prefer ae_render_video). WRITE.',
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'add', 'set', 'remove', 'clear', 'queue_in_ame', 'render'] },
      comp: S.comp, index: { type: 'number' }, output: { type: 'string' },
      rsTemplate: { type: 'string' }, omTemplate: { type: 'string' },
      start: TIME, duration: TIME, render: { type: 'boolean' },
      renderImmediately: { type: 'boolean', description: 'queue_in_ame: start encoding right away. Default true.' }
    }, ['action']),
    fn: 'render_queue'
  },

  /* ---------------- Control ---------------- */
  {
    name: 'ae_undo',
    description: 'Edit ▸ Undo (or Redo) — each MCP write is one step, labelled "MCP: …" in the Edit menu. Note it also steps through edits the user made by hand. WRITE.',
    inputSchema: obj({ steps: { type: 'number', description: 'Default 1.' }, redo: { type: 'boolean' } }),
    fn: 'undo'
  },
  {
    name: 'ae_batch',
    description: 'Run several tool calls as ONE undo step, e.g. a change across many layers or comps. With atomic (default) a failure rolls back the steps before it. Steps: [{tool:"ae_set_property", args:{…}}, …]. Not allowed inside: batch, undo, new/open project, render_frame, catalog. WRITE.',
    inputSchema: obj({
      steps: { type: 'array', items: obj({ tool: { type: 'string' }, args: { type: 'object' } }, ['tool']) },
      atomic: { type: 'boolean', description: 'Default true.' },
      name: { type: 'string', description: 'Undo label, e.g. "Brand colour pass".' }
    }, ['steps']),
    fn: 'batch'
  },
  {
    name: 'ae_menu_command',
    description: 'Run any After Effects menu command by numeric command id (language-independent) or exact localized menu text (English examples: "Convert to Editable Text", "Create Shapes from Vector Layer", "Drop Shadow", "Convert Audio to Keyframes", "Easy Ease"). Pass layers to select them first. Commands ending in "…" open dialogs and are refused unless allowDialog. WRITE.',
    inputSchema: obj({
      command: { type: ['string', 'number'], description: 'Numeric command id (works in all languages) or exact localized menu text.' },
      comp: S.comp, layer: S.layer, layers: S.layers,
      allowDialog: { type: 'boolean', description: 'Only when a person is at the machine to click the dialog.' }
    }, ['command']),
    fn: 'menu_command'
  },
  {
    name: 'ae_run_jsx',
    description: 'Escape hatch: evaluate ExtendScript ("code") or a .jsx file ("file") and return the result. ES3 only — var, no let/const/arrows/template strings. One undo step. Prefer a dedicated tool. WRITE.',
    inputSchema: obj({
      code: { type: 'string', description: 'The last expression is returned.' },
      file: { type: 'string', description: 'Absolute path to a .jsx to run instead.' }
    }),
    fn: 'run_jsx'
  }
];

TOOLS.push(
  {
    name: 'ae_template',
    description: 'AI-native templates: finished, animated designs you fill from a brief. "list" shows them; "describe" shows a template\'s slots (text limits, colours, lists, options, defaults); "build" makes the comp in one undo step (rolled back on any failure) and returns a contact sheet to check. Every build gets a Controls layer and Essential Graphics controls for people to edit later. Proof the result with ae_proof before calling it done. WRITE.',
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'describe', 'build'] },
      template: { type: 'string', description: 'Template name from "list".' },
      values: { type: 'object', description: 'build: slot name → value. Omitted slots use their defaults.' },
      format: { type: 'string', description: 'build: "16x9" (default), "9x16", "1x1" or "4x5", if the template supports it.' },
      comp: { type: 'string', description: 'build: name for the new comp. Default: the template title.' },
      preview: { type: 'boolean', description: 'build: return a contact sheet of the result. Default true.' },
      open: { type: 'boolean', description: 'build: open the new comp in the viewer (brings After Effects to the front). Default false.' }
    }, ['action']),
    custom: 'template'
  },
  {
    name: 'ae_welcome',
    description: 'Build the AE MCP Bridge welcome animation in the open project — the quickest way to prove the whole connection works (client → MCP server → panel → After Effects). Returns a contact sheet. WRITE.',
    inputSchema: obj({
      accent: { description: 'Accent colour. Default "#9f8cff".' },
      open: { type: 'boolean', description: 'Open it in the viewer. Default true.' }
    }),
    custom: 'welcome'
  }
);

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/* ------------------------------------------------------------------ */
/* Tool execution                                                      */
/* ------------------------------------------------------------------ */

/* Compact JSON: indentation is pure token cost for a model. */
const text = (o) => ({ type: 'text', text: JSON.stringify(o) });

/* Tile rendered frames into one image — N frames for the price of one. */
async function contactSheet(frames, cols, workDir) {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) { return null; }
  const pattern = path.join(workDir, '%04d.png');
  const rows = Math.ceil(frames.length / cols);
  const tileW = Math.max(120, Math.floor(1200 / cols));
  const sheet = path.join(workDir, 'contact_sheet.png');
  try {
    await runAsync(ffmpeg, ['-y', '-framerate', '1', '-i', pattern,
      '-vf', `scale=${tileW}:-2,tile=${cols}x${rows}`, '-frames:v', '1', sheet]);
  } catch (e) {
    throw new Error('Contact sheet failed: ' + String(e.stderr || e.message).slice(-400));
  }
  return sheet;
}

const WORK_ROOT = path.join(os.homedir(), '.ae-mcp-bridge');

/* Work folders are temporary. Contact-sheet folders go as soon as the image is
   read; review folders keep only their MP4, and anything older than an hour is
   swept on the next call — nothing piles up. */
function sweepWork() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  let names = [];
  try { names = fs.readdirSync(WORK_ROOT); } catch (e) { return; }
  for (const n of names) {
    if (!/^(review|frames)_\d+$/.test(n)) { continue; }
    const full = path.join(WORK_ROOT, n);
    try { if (fs.statSync(full).mtimeMs < cutoff) { fs.rmSync(full, { recursive: true, force: true }); } } catch (e) {}
  }
}

function removeAllBut(dir, keep) {
  try {
    for (const n of fs.readdirSync(dir)) {
      if (n !== keep) { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); }
    }
  } catch (e) {}
}

/* Move rendered frames into a numbered work folder, as ffmpeg wants them.
   saveFrameToPng sometimes returns without writing a file at all, so frames
   that never land are rendered once more, and any still missing are reported
   rather than dropped: a gap renumbered away would make playback lie about
   timing. */
async function collectFrames(result, prefix, comp) {
  sweepWork();
  const work = path.join(WORK_ROOT, prefix + '_' + Date.now());
  fs.mkdirSync(work, { recursive: true });
  const frames = result.frames.slice();
  const deadline = Date.now() + 15000 + 1000 * frames.length;
  const settled = async (f) => waitForStableFile(f.path, Math.max(2000, deadline - Date.now()));

  let late = [];
  for (let i = 0; i < frames.length; i++) {
    if (!(await settled(frames[i]))) { late.push(i); }
  }
  if (late.length) {
    try {
      const again = await bridge('render_frame', { comp: comp || result.comp, times: late.map((i) => frames[i].frame + 'f') });
      late.forEach((i, j) => { if (again.frames[j]) { frames[i] = again.frames[j]; } });
      const still = [];
      for (const i of late) { if (!(await waitForStableFile(frames[i].path, 10000))) { still.push(i); } }
      late = still;
    } catch (e) {}
  }

  const kept = [], missing = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (late.includes(i)) { missing.push({ time: f.time, frame: f.frame }); continue; }
    const dst = path.join(work, String(kept.length + 1).padStart(4, '0') + '.png');
    fs.copyFileSync(f.path, dst);
    try { fs.unlinkSync(f.path); } catch (e) {}
    kept.push({ ...f, file: dst });
  }
  return { work, kept, missing };
}

function missingNote(missing, total) {
  return missing.length + ' of ' + total + ' frames never rendered (frames ' +
    missing.map((m) => m.frame).join(', ') + ') and are left out, so the spacing between the ' +
    'remaining samples is uneven there. Run it again, or render those times with ae_render_frame.';
}

/* Sample a stretch of animation, stitch it into something watchable, and hand
   back one contact sheet instead of N separate images. */
async function reviewMotion(args) {
  const ffmpeg = findFfmpeg();
  const count = Math.min(Math.max(parseInt(args.frames || 16, 10), 2), 48);
  const fps = args.fps || 12;
  const cols = Math.max(1, parseInt(args.columns || 6, 10));

  const req = { comp: args.comp, frames: count, downscale: args.downscale || 4 };
  if (args.start !== undefined) { req.start = args.start; }
  if (args.duration !== undefined) { req.duration = args.duration; }

  const result = await bridge('render_frame', req);
  const { work, kept, missing } = await collectFrames(result, 'review', args.comp);
  if (!kept.length) { throw new Error('No frames were rendered.'); }

  const meta = {
    comp: result.comp,
    range: kept[0].time + 's → ' + kept[kept.length - 1].time + 's',
    sampled: kept.length + ' frames at ' + result.renderedWidth + '×' + result.renderedHeight,
    reading_order: 'left to right, top to bottom, ' + cols + ' per row',
    frames: kept.map((k) => k.frame)
  };
  if (missing.length) { meta.missing = missingNote(missing, result.frames.length); }
  if (args.note) { meta.tweak = await noteToTweaks(args, req); }

  const content = [];
  if (!ffmpeg) {
    meta.note = 'ffmpeg not found — returning frames individually instead of a contact sheet.';
    content.push(text(meta));
    for (const k of kept) {
      try { content.push({ type: 'image', data: await pngToBase64(k.file), mimeType: 'image/png' }); }
      catch (e) {}
    }
    fs.rmSync(work, { recursive: true, force: true });
    return { content };
  }

  const sheet = await contactSheet(kept, cols, work);
  const video = path.join(work, 'motion.mp4');
  try {
    await runAsync(ffmpeg, ['-y', '-framerate', String(fps), '-i', path.join(work, '%04d.png'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', video]);
    meta.video = video;
    meta.video_note = 'Open this to watch the sampled motion play back at ' + fps + 'fps.';
  } catch (e) {
    meta.video = null;
    meta.video_note = 'MP4 encode failed: ' + String(e.stderr || e.message).slice(-200);
  }

  content.push(text(meta));
  content.push({ type: 'image', data: fs.readFileSync(sheet).toString('base64'), mimeType: 'image/png' });
  removeAllBut(work, meta.video ? 'motion.mp4' : null);
  if (!meta.video) { try { fs.rmdirSync(work); } catch (e) {} }
  return { content };
}

/* A note on the preview → a tweak plan. The proof sampler already reads every
   key with its easing, so reuse it; jev.js describes the moves in words, asks
   Jev what the note means, and turns confident answers into edits. Without a
   TypeSafe key the words still come back, for the agent to judge itself. */
async function noteToTweaks(args, req) {
  const note = String(args.note).slice(0, 1000);
  let data;
  try {
    const q = { comp: args.comp, samples: 60 };
    if (req.start !== undefined) { q.start = req.start; }
    if (req.duration !== undefined) { q.duration = req.duration; }
    data = await bridge('proof', q);
  } catch (e) {
    return { note, error: 'Could not read the animation: ' + e.message };
  }
  let findings = [];
  try { findings = analyse(data, {}).findings || []; } catch (e) {}
  const words = jev.stateFor(note, jev.summarise(data), findings).animated_layers;
  if (!process.env.TYPESAFE_API_KEY) {
    return { note, motion: words,
      jev: 'off: set TYPESAFE_API_KEY in this MCP server\'s environment to have Jev turn notes into exact keyframe edits. Until then, judge the note against "motion" yourself.' };
  }
  try {
    return await jev.tweakPlan(note, data, findings);
  } catch (e) {
    return { note, motion: words, jev: 'failed: ' + e.message + '. Judge the note against "motion" yourself.' };
  }
}

/* Proof-read: the panel samples the comp, proof.js applies the rules, and the
   model gets findings instead of a wall of geometry. */
async function proofread(args) {
  if (args.action === 'checks') {
    const groups = {};
    for (const c of CHECKS) { (groups[GROUPS[c.group]] = groups[GROUPS[c.group]] || []).push(c.id + ': ' + c.what); }
    return { content: [text({ screens: CHECKS.length + ' checks', groups,
      note: 'Mechanical checks only. Whether the motion feels right is still a job for ae_review_motion and your eyes.' })] };
  }

  const req = { comp: args.comp };
  if (args.start !== undefined) { req.start = args.start; }
  if (args.duration !== undefined) { req.duration = args.duration; }
  if (args.samples !== undefined) { req.samples = args.samples; }

  const data = await bridge('proof', req);
  const report = analyse(data, { limit: args.limit, staging: args.staging });

  if (args.severity || args.group) {
    const rank = { error: 0, warn: 1, note: 2 };
    const floor = rank[args.severity || 'note'];
    const group = args.group ? new Set(CHECKS.filter((c) => c.group === args.group).map((c) => c.id)) : null;
    const before = report.findings.length;
    report.findings = report.findings.filter((f) =>
      rank[f.severity] <= floor && (!group || group.has(f.check)));
    report.filtered = before - report.findings.length + ' finding(s) hidden by the filter';
  }
  return { content: [text(report)] };
}

async function renderFrames(args) {
  const result = await bridge('render_frame', args);
  const meta = {
    comp: result.comp,
    comp_size: result.compWidth + '×' + result.compHeight,
    rendered_at: result.renderedWidth + '×' + result.renderedHeight + ' (the comp\'s own resolution setting)',
    returned_at: '1/' + result.downscale + ' size',
    frames: result.frames.map((f) => ({ time: f.time, frame: f.frame }))
  };
  const n = result.frames.length;
  const wantSheet = args.sheet === true || (args.sheet !== false && n > 3);

  if (wantSheet && n > 1 && findFfmpeg()) {
    const { work, kept, missing } = await collectFrames(result, 'frames', args.comp);
    if (!kept.length) { fs.rmSync(work, { recursive: true, force: true }); throw new Error('No frames were rendered.'); }
    if (missing.length) { meta.missing = missingNote(missing, n); }
    const cols = Math.min(kept.length, n <= 4 ? 2 : n <= 9 ? 3 : 4);
    const sheet = await contactSheet(kept, cols, work);
    meta.layout = 'contact sheet, left to right, top to bottom, ' + cols + ' per row';
    const image = fs.readFileSync(sheet).toString('base64');
    fs.rmSync(work, { recursive: true, force: true });
    return { content: [text(meta), { type: 'image', data: image, mimeType: 'image/png' }] };
  }

  const content = [text(meta)];
  for (const f of result.frames) {
    try {
      content.push({ type: 'image', data: await pngToBase64(f.path, false, result.downscale, result.renderedWidth), mimeType: 'image/png' });
    } catch (e) {
      content.push({ type: 'text', text: 'Could not read frame at ' + f.time + 's: ' + e.message });
    }
  }
  return { content };
}

/* ------------------------------------------------------------------ */
/* Templates                                                           */
/* ------------------------------------------------------------------ */

/* A template is JSON in templates/: typed slots plus the bridge steps that
   build it. Values reach steps through {{expressions}}; slot values are
   passed as data, never evaluated as code. */
const TEMPLATES_DIR = path.join(ROOT, 'templates');
const FORMATS = { '16x9': [1920, 1080], '9x16': [1080, 1920], '1x1': [1080, 1080], '4x5': [1080, 1350] };

function loadTemplates() {
  const out = {};
  let files = [];
  try { files = fs.readdirSync(TEMPLATES_DIR).filter((f) => /\.json$/.test(f)).sort(); } catch (e) { return out; }
  for (const f of files) {
    const t = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, f), 'utf8'));
    out[t.name] = t;
  }
  return out;
}

const HELPERS = {
  max: (list, key) => Math.max.apply(null, list.map((x) => Number(key ? x[key] : x))),
  len: (x) => (x == null ? 0 : x.length),
  pick: (list, i) => list[((i % list.length) + list.length) % list.length],
  upper: (sv) => String(sv).toUpperCase(),
  fixed: (n, d) => Number(n).toFixed(d || 0)
};

function evalExpr(expr, ctx) {
  /* Only the template author writes expressions; slot values arrive as
     variables. Keep the grammar to arithmetic, comparisons, ?:, calls to
     the helpers above and Math, and literals. */
  const bare = expr.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""');
  if (/[;{}`]|=>/.test(bare) || /[^=!<>]=[^=]/.test(bare)) { throw new Error('Template expression not allowed: ' + expr); }
  /* Names after a dot are properties (item.label, s.length), not variables. */
  const ids = bare.replace(/\.\s*[A-Za-z_$][\w$]*/g, '').match(/[A-Za-z_$][\w$]*/g) || [];
  const scope = Object.assign({}, HELPERS, ctx);
  for (const id of ids) {
    if (!(id in scope) && !['Math', 'true', 'false', 'null', 'undefined', 'Number', 'String'].includes(id)) {
      throw new Error('Unknown name "' + id + '" in template expression: ' + expr);
    }
  }
  const keys = Object.keys(scope);
  return Function.apply(null, keys.concat('"use strict"; return (' + expr + ');')).apply(null, keys.map((k) => scope[k]));
}

function subst(v, ctx) {
  if (typeof v === 'string') {
    const whole = v.match(/^\{\{([\s\S]+)\}\}$/);
    if (whole && whole[1].indexOf('{{') === -1) { return evalExpr(whole[1], ctx); }
    return v.replace(/\{\{([\s\S]+?)\}\}/g, (m, e) => String(evalExpr(e, ctx)));
  }
  if (Array.isArray(v)) { return v.map((x) => subst(x, ctx)); }
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) { o[k] = subst(v[k], ctx); }
    return o;
  }
  return v;
}

function expandSteps(steps, ctx, out) {
  for (const st of steps) {
    if (st.when !== undefined && !evalExpr(st.when, ctx)) { continue; }
    if (st.repeat) {
      const list = evalExpr(st.repeat.over, ctx);
      list.forEach((item, i) => {
        const inner = Object.assign({}, ctx, { [st.repeat.as || 'item']: item, [st.repeat.index || 'i']: i });
        expandSteps(st.steps, inner, out);
      });
      continue;
    }
    if (st.let) {
      for (const k of Object.keys(st.let)) { ctx[k] = subst(st.let[k], ctx); }
      continue;
    }
    out.push({ tool: st.tool, args: subst(st.args || {}, ctx) });
  }
  return out;
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function resolveSlots(t, values) {
  const out = {}, problems = [];
  values = values || {};
  for (const k of Object.keys(values)) { if (!t.slots[k]) { problems.push('"' + k + '" is not a slot of ' + t.name); } }
  for (const [k, spec] of Object.entries(t.slots)) {
    let v = values[k] === undefined ? spec.default : values[k];
    if (spec.type === 'text') {
      v = String(v == null ? '' : v);
      if (spec.maxChars && v.length > spec.maxChars) { problems.push(k + ' is ' + v.length + ' characters; the design fits ' + spec.maxChars + '. Shorten it.'); }
      if (spec.required && !v.trim()) { problems.push(k + ' is required.'); }
    } else if (spec.type === 'color') {
      if (!HEX.test(String(v))) { problems.push(k + ' must be a hex colour like "#7a5cff".'); }
    } else if (spec.type === 'number') {
      v = Number(v);
      if (isNaN(v)) { problems.push(k + ' must be a number.'); }
      if (spec.min !== undefined && v < spec.min) { problems.push(k + ' must be at least ' + spec.min + '.'); }
      if (spec.max !== undefined && v > spec.max) { problems.push(k + ' must be at most ' + spec.max + '.'); }
    } else if (spec.type === 'enum') {
      if (!spec.values.includes(v)) { problems.push(k + ' must be one of: ' + spec.values.join(', ') + '.'); }
    } else if (spec.type === 'bool') {
      v = !!v;
    } else if (spec.type === 'list') {
      if (!Array.isArray(v)) { problems.push(k + ' must be a list.'); v = []; }
      if (spec.minItems && v.length < spec.minItems) { problems.push(k + ' needs at least ' + spec.minItems + ' items.'); }
      if (spec.maxItems && v.length > spec.maxItems) { problems.push(k + ' takes at most ' + spec.maxItems + ' items; the design has room for that many.'); }
      v.forEach((it, i) => {
        if (spec.item === 'text' && spec.maxChars && String(it).length > spec.maxChars) {
          problems.push(k + '[' + i + '] is ' + String(it).length + ' characters; max ' + spec.maxChars + '.');
        }
        if (spec.item && typeof spec.item === 'object') {
          for (const [fk, fs2] of Object.entries(spec.item)) {
            if (it[fk] === undefined) { problems.push(k + '[' + i + '] is missing "' + fk + '".'); }
            if (fs2 === 'number' && isNaN(Number(it[fk]))) { problems.push(k + '[' + i + '].' + fk + ' must be a number.'); }
            if (fs2.maxChars && String(it[fk]).length > fs2.maxChars) { problems.push(k + '[' + i + '].' + fk + ' is too long; max ' + fs2.maxChars + '.'); }
          }
        }
      });
    }
    out[k] = v;
  }
  return { values: out, problems };
}

function describeTemplate(t) {
  return {
    name: t.name, title: t.title, description: t.description, formats: t.formats || ['16x9'],
    duration: t.duration, fps: t.fps || 30,
    slots: Object.fromEntries(Object.entries(t.slots).map(([k, v]) => [k, v]))
  };
}

async function runTemplate(args) {
  const all = loadTemplates();
  if (args.action === 'list') {
    return { content: [text({ templates: Object.values(all).map((t) => ({ name: t.name, title: t.title, description: t.description, formats: t.formats || ['16x9'] })) })] };
  }
  const t = all[args.template];
  if (!t) { throw new Error('No template "' + args.template + '". Available: ' + Object.keys(all).join(', ')); }
  if (args.action === 'describe') { return { content: [text(describeTemplate(t))] }; }
  if (args.action !== 'build') { throw new Error('action must be list, describe or build.'); }

  const format = args.format || (t.formats || ['16x9'])[0];
  if (!(t.formats || ['16x9']).includes(format)) { throw new Error(t.name + ' supports ' + (t.formats || ['16x9']).join(', ') + '.'); }
  const { values, problems } = resolveSlots(t, args.values);
  if (problems.length) { throw new Error('Cannot build ' + t.name + ':\n- ' + problems.join('\n- ')); }

  const [W, H] = FORMATS[format];
  const fps = t.fps || 30;
  const compName = args.comp || t.title + (format !== '16x9' ? ' ' + format : '');
  /* Duration may depend on the content, e.g. one beat per word. */
  const dur = typeof t.duration === 'string'
    ? Number(evalExpr(t.duration, Object.assign({}, t.data || {}, values, { fps }))) : t.duration;
  const ctx = Object.assign({}, t.data || {}, values, {
    comp: compName, W, H, fps, dur, cx: W / 2, cy: H / 2,
    S: Math.min(W, H) / 1080, portrait: H > W, format, f: (n) => n / fps,
    toolCount: TOOLS.length, skillCount: loadSkills().length
  });
  const steps = expandSteps(t.steps, ctx, []);

  const result = await bridge('batch', { name: 'Template · ' + t.title, steps, atomic: true });
  if (!result.ok) {
    throw new Error('Template step ' + (result.failed.step + 1) + ' (' + result.failed.tool + ') failed: ' + result.failed.error +
      (result.rolledBack ? ' — everything was rolled back.' : ''));
  }

  /* Anything that can only fail at render time: expressions. */
  const anim = await bridge('find_animation', { comp: compName });
  const broken = anim.layers.flatMap((l) => l.animated.filter((a) => a.expressionError).map((a) => l.layer + ' › ' + a.path.join(' › ') + ': ' + a.expressionError.split('\n')[0]));
  if (args.open) { await bridge('goto', { comp: compName, time: 0 }); }

  const summary = { built: compName, template: t.name, format, size: W + '×' + H, duration: Math.round(dur * 100) / 100, steps: steps.length,
    values, undo: 'one step: "MCP: Template · ' + t.title + '"', expressionErrors: broken,
    edit: 'Change slots later in the Essential Graphics panel or on the Controls layer, or rebuild with new values.' };
  if (args.preview === false) { return { content: [text(summary)] }; }
  const sheet = await renderFrames({ comp: compName, frames: 8, downscale: 4, sheet: true });
  return { content: [text(summary)].concat(sheet.content.filter((c) => c.type === 'image')) };
}

async function runTool(name, args) {
  const tool = BY_NAME.get(name);
  if (!tool) { throw new Error('Unknown tool: ' + name); }
  args = args || {};

  if (tool.custom === 'review_motion') { return reviewMotion(args); }
  if (tool.custom === 'proof') { return proofread(args); }
  if (tool.custom === 'template') { return runTemplate(args); }
  if (tool.custom === 'welcome') {
    return runTemplate({ action: 'build', template: 'welcome', comp: 'Welcome · AE MCP Bridge',
      values: args.accent ? { accent: args.accent } : {}, open: args.open !== false, preview: true });
  }
  if (tool.image) { return renderFrames(args); }

  const result = await bridge(tool.fn, args);
  return { content: [text(result)] };
}

/* ------------------------------------------------------------------ */
/* Prompts & resources                                                 */
/* ------------------------------------------------------------------ */

/* Every skill in skills/ is also served as an MCP prompt, so clients that
   don't load Claude skills (Codex, Cursor, …) get the same guides.
   "after-effects" stays as an alias for the main guide. */
const SKILLS_DIR = path.join(ROOT, 'skills');

function loadSkills() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(SKILLS_DIR); } catch (e) { return out; }
  for (const dir of dirs.sort()) {
    try {
      const md = fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8');
      const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const desc = fm ? ((fm[1].match(/^description:\s*(.+)$/m) || [])[1] || '') : '';
      out.push({ name: dir, description: desc, body: md.replace(/^---[\s\S]*?---\s*/, '') });
    } catch (e) { /* not a skill folder */ }
  }
  return out;
}

function promptList() {
  const skills = loadSkills();
  const main = skills.find((k) => k.name === 'ae-mcp-bridge');
  const list = skills.map((k) => ({ name: k.name, description: k.description }));
  if (main) {
    list.unshift({ name: 'after-effects', description: 'How to work in After Effects through these tools (same as ae-mcp-bridge): the read → edit → look loop, addressing, which tool for which edit, and what the guard refusals mean.' });
  }
  return list;
}

function promptBody(name) {
  const key = name === 'after-effects' ? 'ae-mcp-bridge' : name;
  const k = loadSkills().find((x) => x.name === key);
  return k ? k.body : null;
}

const RESOURCES = [
  { uri: 'ae://project', name: 'Open project', mimeType: 'application/json',
    description: 'The open After Effects project: comps, active comp, playhead.' },
  { uri: 'ae://selection', name: 'Selection', mimeType: 'application/json',
    description: 'What the user has selected right now.' }
];

/* ------------------------------------------------------------------ */
/* JSON-RPC over stdio                                                 */
/* ------------------------------------------------------------------ */

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handleMessage(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    const asked = params && params.protocolVersion;
    return reply(id, {
      protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
      capabilities: { tools: {}, prompts: {}, resources: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: 'Tools for a live After Effects session. Read before editing, render a frame after ' +
        'every visual change, use ae_review_motion to judge timing, and run ae_proof before calling a comp done — ' +
        'it screens for overlaps, jitter, pops, unreadable text and switches left on. The "after-effects" prompt has ' +
        'the full guide; the ae-* prompts cover motion principles, typography, expressions, effects, transitions, ' +
        'morphs, camera and 3D, colour, audio, data, templates, proof-reading and delivery.'
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') { return; }
  if (method === 'ping') { return reply(id, {}); }

  if (method === 'tools/list') {
    return reply(id, {
      tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
    });
  }

  if (method === 'tools/call') {
    try {
      const out = await runTool(params.name, params.arguments);
      return reply(id, out);
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true });
    }
  }

  if (method === 'prompts/list') { return reply(id, { prompts: promptList() }); }
  if (method === 'prompts/get') {
    const name = params && params.name;
    const body = name ? promptBody(name) : null;
    if (!body) { return fail(id, -32602, 'Unknown prompt: ' + name + '. Available: ' + promptList().map((p) => p.name).join(', ')); }
    const meta = promptList().find((p) => p.name === name);
    return reply(id, {
      description: meta ? meta.description : '',
      messages: [{ role: 'user', content: { type: 'text', text: body } }]
    });
  }

  if (method === 'resources/list') { return reply(id, { resources: RESOURCES }); }
  if (method === 'resources/templates/list') { return reply(id, { resourceTemplates: [] }); }
  if (method === 'resources/read') {
    const uri = params && params.uri;
    const fn = uri === 'ae://project' ? 'project_info' : uri === 'ae://selection' ? 'selection' : null;
    if (!fn) { return fail(id, -32602, 'Unknown resource: ' + uri); }
    try {
      const result = await bridge(fn, {});
      return reply(id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result) }] });
    } catch (e) {
      return fail(id, -32603, e.message);
    }
  }

  if (id !== undefined) { fail(id, -32601, 'Method not found: ' + method); }
}

let buffer = '';
let pending = 0;
let stdinClosed = false;

/* Once the client hangs up and nothing is in flight, stop — but never with
   process.exit(): on a pipe, stdout writes are asynchronous, and exiting
   would drop replies still being written (a 46-tool list is ~50 KB). Let the
   event loop drain and Node exit on its own. */
function maybeExit() {
  if (stdinClosed && pending === 0) { process.stdout.end(); }
}

function serve() {
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) { continue; }
    let msg;
    try { msg = JSON.parse(line); }
    catch (e) { continue; }
    pending++;
    Promise.resolve(handleMessage(msg))
      .catch((e) => {
        if (msg && msg.id !== undefined) { fail(msg.id, -32603, e.message); }
      })
      .then(() => { pending--; maybeExit(); });
  }
});
/* Don't tear down while a render or edit is still in flight. */
process.stdin.on('end', () => { stdinClosed = true; maybeExit(); });
}

if (require.main === module) { serve(); }

module.exports = { TOOLS, loadTemplates, resolveSlots, expandSteps, evalExpr, FORMATS };
