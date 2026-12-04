import assert from "node:assert/strict";
import { test } from "node:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BloubBot, POSES, SHAPES, type ShapeId } from "bloub-react";
import { BloubLoader } from "../src/components/bloub/bloub-loader";
import { createChoreography, type SceneFrame, type Stage } from "../src/lib/bloub/choreography";
import { bodyPath, EYE_CENTRES, EYE_FRAMES, MORPH_SHAPES, poseEyes, poseRadii, radiiOf, SAMPLES, type BodyPose } from "../src/lib/bloub/morph";

const still = (shape: ShapeId) => renderToStaticMarkup(<BloubBot shape={shape} frozenAt={POSES.idle} paper="#ffffff" />);
const eyeMatrices = (html: string) => [...html.matchAll(/transform="matrix\(([^)]+)\)"/g)].map(m => m[1].split(",").map(Number));
const numbers = (d: string) => d.match(/-?\d+(\.\d+)?/g)!.map(Number);
const pose = (over: Partial<BodyPose> = {}): BodyPose => ({ from: "cercle", to: "cercle", morph: 0, facing: 0, ripple: 0, phase: 0, lid: 1, ...over });

/** mulberry32: replayable randomness for the choreography. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const strip = (width: number): Stage => ({ left: 0, right: width, top: 0, bottom: 160 });
function run(seed: number, width: number, seconds: number, size = 72) {
  const scene = createChoreography(seeded(seed), strip(width), size);
  const frames: SceneFrame[] = [];
  for (let i = 0; i < seconds * 60; i++) frames.push(scene.step(1 / 60));
  return frames;
}

test("the loader reuses the library's shapes and eyes exactly", () => {
  assert.deepEqual(MORPH_SHAPES, SHAPES.map(s => s.id), "every catalog shape takes part");
  for (const shape of MORPH_SHAPES) {
    const html = still(shape);
    // Same silhouette as the library's still frame (which adds a sub-unit breathing drift).
    const library = numbers(/<mask[^>]*><path d="([^"]+)"/.exec(html)![1]), ours = numbers(bodyPath(radiiOf(shape)));
    assert.equal(ours.length, library.length);
    assert.ok(ours.every((v, i) => Math.abs(v - library[i]) < 0.8), `${shape}: body matches bloub-react`);
    const eyes = eyeMatrices(html);
    assert.equal(eyes.length, 2);
    eyes.forEach((m, i) => {
      assert.deepEqual(m.slice(0, 4), EYE_FRAMES[i], `${shape}: eye ${i} frame`);
      assert.ok(Math.hypot(m[4] - EYE_CENTRES[shape][i][0], m[5] - EYE_CENTRES[shape][i][1]) < 0.5, `${shape}: eye ${i} centre`);
    });
  }
});

test("a morph is a continuous deformation that lands exactly on each shape, eyes inside the body", () => {
  for (const from of MORPH_SHAPES) for (const to of MORPH_SHAPES) {
    if (from === to) continue;
    assert.deepEqual(poseRadii(pose({ from, to, morph: 0 })), radiiOf(from));
    assert.deepEqual(poseRadii(pose({ from, to, morph: 1 })), radiiOf(to));
    let previous = poseRadii(pose({ from, to }));
    for (let k = 1; k <= 50; k++) {
      for (const facing of [0, 0.5, 1]) {
        const p = pose({ from, to, morph: k / 50, facing, ripple: 0.035 * Math.sin(Math.PI * k / 50), phase: k });
        const radii = poseRadii(p);
        // Each eye centre stays well inside the silhouette in its own direction.
        for (const transform of poseEyes(p)) {
          const [, , , , ex, ey] = transform.slice(7, -1).split(",").map(Number);
          const index = Math.round(((Math.atan2(ey, ex) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI) * SAMPLES) % SAMPLES;
          assert.ok(Math.hypot(ex, ey) < radii[index] * 100 - 10, `${from}→${to} at ${k / 50}, facing ${facing}: eye inside`);
        }
      }
      const radii = poseRadii(pose({ from, to, morph: k / 50 }));
      assert.ok(radii.every((r, i) => Math.abs(r - previous[i]) < 0.05), `${from}→${to}: no jump`);
      previous = radii;
    }
  }
});

test("turning mirrors the face without the eyes crossing", () => {
  for (const shape of MORPH_SHAPES) {
    const centre = (facing: number) => poseEyes(pose({ from: shape, to: shape, facing })).map(t => t.slice(7, -1).split(",").map(Number).slice(4));
    const right = centre(0), left = centre(1);
    assert.ok(Math.abs(left[0][0] + right[1][0]) < 0.01 && Math.abs(left[1][0] + right[0][0]) < 0.01, `${shape}: mirrored`);
    for (let k = 0; k <= 20; k++) {
      const [a, b] = centre(k / 20);
      assert.ok(b[0] - a[0] > 18, `${shape}: eyes stay apart at ${k / 20}`);
    }
  }
  const closed = poseEyes(pose({ lid: 0.12 }))[0].slice(7, -1).split(",").map(Number);
  assert.ok(Math.abs(closed[3]) < 0.84 * 0.2, "a blink squashes the eye vertically");
});

test("the choreography keeps morphs on stage, varies its course and comes back from its exits", () => {
  for (const [seed, width] of [[1, 1280], [7, 900], [42, 390], [99, 320]]) {
    const frames = run(seed, width, 600);
    const size = 72;
    const onStage = (f: SceneFrame) => f.x - size / 2 >= 0 && f.x + size / 2 <= width;
    // Morph sequence: no shape twice in a row, most of the catalogue visited.
    const shapes: string[] = [frames[0].pose.from];
    for (const f of frames) if (f.pose.from !== shapes.at(-1)) shapes.push(f.pose.from);
    assert.ok(shapes.length > 120, `${width}px: morphs keep coming (${shapes.length})`);
    assert.ok(shapes.every((s, i) => i === 0 || s !== shapes[i - 1]), "no immediate repetition");
    assert.ok(shapes.every((s, i) => i < 2 || s !== shapes[i - 2]), "no A-B-A bounce");
    assert.equal(new Set(shapes).size, MORPH_SHAPES.length, "every shape appears");
    // The morphs are seen: never off stage, and travel slows down while they run.
    const morphing = frames.filter(f => f.morphing);
    assert.ok(morphing.every(onStage), `${width}px: every morph frame is fully on stage`);
    assert.ok(frames.filter(onStage).length / frames.length > 0.9, `${width}px: mostly on stage`);
    // Speeds in px/s; the 90th percentile of morph frames against frames in motion outside morphs.
    const speeds = frames.map((f, i) => i ? Math.abs(f.x - frames[i - 1].x) * 60 : 0);
    const p90 = (list: number[]) => [...list].sort((x, y) => x - y)[Math.floor(list.length * 0.9)];
    const during = p90(speeds.filter((_, i) => frames[i].morphing)), outside = p90(speeds.filter((v, i) => !frames[i].morphing && v > 1));
    assert.ok(during < outside * 0.65, `${width}px: slower while morphing (${during.toFixed(0)} vs ${outside.toFixed(0)} px/s)`);
    assert.ok(outside < 230, `${width}px: never rushes (${outside.toFixed(0)} px/s)`);
    // Exits happen, rarely, and are short.
    let away = 0, longest = 0, exits = 0;
    for (const f of frames) {
      const gone = f.x + size / 2 < 0 || f.x - size / 2 > width;
      if (gone) { if (away === 0) exits++; away++; longest = Math.max(longest, away); } else away = 0;
      assert.ok(f.x > -size * 1.6 && f.x < width + size * 1.6, "never strays far");
    }
    assert.ok(exits >= 2 && exits <= 40, `${width}px: occasional exits (${exits})`);
    assert.ok(longest / 60 < 2.5, `${width}px: quick return (${(longest / 60).toFixed(1)} s away)`);
    // Direction changes, stops and turns.
    let reversals = 0, still = 0, heading = 0;
    for (let i = 1; i < frames.length; i++) {
      const v = frames[i].x - frames[i - 1].x;
      if (Math.abs(v) < 1e-6) { still++; continue; }
      if (heading && Math.sign(v) !== heading) reversals++;
      heading = Math.sign(v);
    }
    assert.ok(reversals > 10, `${width}px: changes direction (${reversals})`);
    assert.ok(still / frames.length > 0.12, `${width}px: stops for a while (${(still / frames.length).toFixed(2)})`);
    assert.ok(frames.some(f => f.pose.facing > 0.99) && frames.some(f => f.pose.facing < 0.01), "faces both ways");
  }
  const a = run(3, 1000, 30).map(f => f.pose.to), b = run(4, 1000, 30).map(f => f.pose.to);
  assert.notDeepEqual(a, b, "two loads differ");
});

test("changing the stage never resets the Bloub: no jump, same shape and morph, out of sight while away", () => {
  const size = 72, wide: Stage = { left: 0, right: 1280, top: 0, bottom: 800 }, panel: Stage = { left: 0, right: 768, top: 120, bottom: 560 };
  const visible = (f: SceneFrame) => f.x + size * 0.65 > f.view.left && f.x - size * 0.65 < f.view.right;
  let checked = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const scene = createChoreography(seeded(seed), panel, size);
    let previous = scene.step(1 / 60);
    // Switch stage at a different moment of each run: moving, morphing, pausing, exiting or away.
    const switches = new Set([60 + seed * 47, 60 + seed * 47 + 90 + seed * 13, 60 + seed * 47 + 400]);
    for (let i = 0; i < 60 * 30; i++) {
      if (switches.has(i)) { scene.setStage(i % 2 ? wide : panel); checked++; }
      const f = scene.step(1 / 60);
      const jump = Math.abs(f.x - previous.x);
      // A visible Bloub moves continuously (the fastest leg stays well under 8 px per frame).
      if (visible(previous) || visible(f)) assert.ok(jump < 8, `seed ${seed}, frame ${i}: jump of ${jump.toFixed(1)} px`);
      assert.ok(Math.abs(f.y - previous.y) < 8, `seed ${seed}, frame ${i}: vertical jump`);
      // The body and eyes go on from where they were.
      if (f.pose.from === previous.pose.from && f.pose.to === previous.pose.to) assert.ok(f.pose.morph >= previous.pose.morph, "a morph never restarts");
      else assert.equal(f.pose.from, previous.pose.to, "a morph completes into its target");
      assert.ok(Math.abs(f.pose.facing - previous.pose.facing) < 0.2, "the head turns smoothly");
      previous = f;
    }
  }
  assert.ok(checked > 80, `stage changes exercised (${checked})`);
  // The visible stage glides: a full-screen opening takes a moment, not a frame.
  const scene = createChoreography(seeded(5), panel, size);
  scene.step(1 / 60);
  scene.setStage(wide);
  const first = scene.step(1 / 60).view;
  assert.ok(first.right > panel.right && first.right < panel.right + 10, "the stage starts opening gently");
  let view = first;
  for (let i = 0; i < 60; i++) view = scene.step(1 / 60).view;
  assert.ok(Math.abs(view.right - wide.right) < 20 && Math.abs(view.bottom - wide.bottom) < 20, "and is open within a second");
});

test("the Bloub renders hidden and decorative on the server", () => {
  const area = createRef<HTMLElement>();
  const html = renderToStaticMarkup(<><BloubLoader area={area} /><BloubLoader area={area} expanded /></>);
  assert.equal((html.match(/role="status"/g) ?? []).length, 0, "the host announces, not the Bloub");
  assert.match(html, /^<div aria-hidden="true" data-bloub-loader="true"/);
  const masks = [...html.matchAll(/<mask id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(masks).size, 2, "one mask per Bloub");
  const body = /<mask[^>]*><path d="([^"]+)"/.exec(html)![1];
  assert.equal(body, bodyPath(radiiOf("cercle")), "hydration starts from the still circle");
  assert.match(html, /opacity-0/, "invisible until placed on its stage");
  assert.match(html, /fill="currentColor"/, "the body follows the theme's foreground");
});
