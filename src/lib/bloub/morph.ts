import { SHAPE_BY_ID, SHAPES, type ShapeId } from "bloub-react";

/**
 * Geometry of a free Bloub (the loader): the library's own radial profiles, morphed by
 * interpolating radii sample by sample — every catalog shape is sampled at the same 64
 * angles, so points correspond one to one and the silhouette really deforms.
 *
 * Units follow bloub-react: body radius `R` = 100 viewBox units, angle i·2π/64, y down.
 */
export const R = 100;
export const SAMPLES = 64;
export const MORPH_SHAPES: ShapeId[] = SHAPES.map(shape => shape.id);

const COS = Array.from({ length: SAMPLES }, (_, i) => Math.cos((i / SAMPLES) * 2 * Math.PI));
const SIN = Array.from({ length: SAMPLES }, (_, i) => Math.sin((i / SAMPLES) * 2 * Math.PI));

export const radiiOf = (shape: ShapeId) => SHAPE_BY_ID.get(shape)!.radii;

/** Same profile seen from the other side (θ → π − θ): the Bloub turning to face left. */
export const mirrorIndex = (i: number) => (SAMPLES / 2 - i + SAMPLES) % SAMPLES;

/**
 * Resting-face eye centres per shape (neutral expression), in viewBox units: index 0 is the
 * inner eye, 1 the outer one. They are the library's own fitted positions, read from its
 * still frames; tests/bloub-loader.test.tsx checks them against bloub-react so a library
 * upgrade cannot silently push an eye out of a silhouette.
 */
export const EYE_CENTRES: Record<ShapeId, [[number, number], [number, number]]> = {
  cercle: [[21.42, -43.32], [62.98, -53.9]],
  galet: [[18.76, -38.25], [62.18, -52.18]],
  squircle: [[22.61, -45.75], [71.86, -61.55]],
  capsule: [[10.36, -22.11], [50.56, -39.31]],
  triangle: [[18.6, -37.65], [46.57, -39.5]],
  hexagone: [[22.03, -44.57], [60.04, -51.36]],
  nuage: [[14.44, -29.59], [50.01, -41.24]],
  goutte: [[12.33, -25.27], [32.91, -26.51]],
};
/** Tangent frames of the neutral eyes (SVG matrix a b c d), identical on every shape. */
export const EYE_FRAMES: [number, number, number, number][] = [[0.87, -0.33, 0.45, 0.84], [0.64, -0.06, 0.45, 0.84]];
/** The library's eye: a capsule 0.186 × 0.412 body radii. */
export const EYE_PATH = "M-9.3 -11.3A9.3 9.3 0 0 1 0 -20.6L0 -20.6A9.3 9.3 0 0 1 9.3 -11.3L9.3 11.3A9.3 9.3 0 0 1 0 20.6L0 20.6A9.3 9.3 0 0 1 -9.3 11.3Z";

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const r2 = (v: number) => Math.round(v * 100) / 100;

export type BodyPose = {
  from: ShapeId; to: ShapeId;
  /** Morph progress, already eased: 0 = `from`, 1 = `to`. */
  morph: number;
  /** 0 = facing right (the library's pose), 1 = facing left. */
  facing: number;
  /** Jelly ripple amplitude (body radii) and phase, only felt while morphing. */
  ripple: number; phase: number;
  /** Eye openness, 1 = open. */
  lid: number;
};

/** Radii of the pose: shape morph, then the turn (itself a morph towards the mirrored profile), then the ripple. */
export function poseRadii(pose: BodyPose, out: number[] = new Array(SAMPLES)) {
  const a = radiiOf(pose.from), b = radiiOf(pose.to);
  for (let i = 0; i < SAMPLES; i++) {
    const m = mirrorIndex(i);
    const right = lerp(a[i], b[i], pose.morph), left = lerp(a[m], b[m], pose.morph);
    out[i] = lerp(right, left, pose.facing) + pose.ripple * Math.sin(3 * (i / SAMPLES) * 2 * Math.PI + pose.phase);
  }
  return out;
}

/** Profile radius (without ripple) in direction `angle`, between the two nearest samples. */
function radiusAt(pose: BodyPose, angle: number) {
  const u = ((angle / (2 * Math.PI)) * SAMPLES + SAMPLES) % SAMPLES, i = Math.floor(u) % SAMPLES;
  const radii = poseRadii({ ...pose, ripple: 0 }, scratch);
  return lerp(radii[i], radii[(i + 1) % SAMPLES], u - Math.floor(u));
}
const scratch = new Array<number>(SAMPLES);

/** Closed Catmull-Rom path through the profile, as bloub-react's `closedPath` (tension 1/6). */
export function bodyPath(radii: number[]) {
  const x = (i: number) => radii[(i + SAMPLES) % SAMPLES] * COS[(i + SAMPLES) % SAMPLES] * R;
  const y = (i: number) => radii[(i + SAMPLES) % SAMPLES] * SIN[(i + SAMPLES) % SAMPLES] * R;
  let d = `M${r2(x(0))} ${r2(y(0))}`;
  for (let i = 0; i < SAMPLES; i++) {
    d += `C${r2(x(i) + (x(i + 1) - x(i - 1)) / 6)} ${r2(y(i) + (y(i + 1) - y(i - 1)) / 6)} ${r2(x(i + 1) - (x(i + 2) - x(i)) / 6)} ${r2(y(i + 1) - (y(i + 2) - y(i)) / 6)} ${r2(x(i + 1))} ${r2(y(i + 1))}`;
  }
  return `${d}Z`;
}

/**
 * Eye transforms of the pose. Turning mirrors the face: each eye glides to the mirrored
 * place of the OTHER eye (inner ↔ outer), so the two never cross and, half-way, the face
 * looks straight ahead. Blinks squash vertically around each eye centre, like the engine.
 */
export function poseEyes(pose: BodyPose): [string, string] {
  const at = (shape: ShapeId, eye: 0 | 1) => EYE_CENTRES[shape][eye];
  const eye = (index: 0 | 1) => {
    const other = (1 - index) as 0 | 1;
    const [fx, fy] = at(pose.from, index), [tx, ty] = at(pose.to, index);
    const [ofx, ofy] = at(pose.from, other), [otx, oty] = at(pose.to, other);
    const rx = lerp(fx, tx, pose.morph), ry = lerp(fy, ty, pose.morph);
    const lx = -lerp(ofx, otx, pose.morph), ly = lerp(ofy, oty, pose.morph);
    const [a, b, c, d] = EYE_FRAMES[index], [oa, ob, oc, od] = EYE_FRAMES[other];
    const f = pose.facing;
    const m = [lerp(a, oa, f), lerp(b, -ob, f), lerp(c, -oc, f), lerp(d, od, f)];
    // The face rides the ripple: each eye moves with the body's surface in its direction.
    const ex = lerp(rx, lx, f), ey = lerp(ry, ly, f), angle = Math.atan2(ey, ex);
    const wave = 1 + (pose.ripple * Math.sin(3 * angle + pose.phase)) / Math.max(0.5, radiusAt(pose, angle));
    return `matrix(${r2(m[0])},${r2(m[1] * pose.lid)},${r2(m[2])},${r2(m[3] * pose.lid)},${r2(ex * wave)},${r2(ey * wave)})`;
  };
  return [eye(0), eye(1)];
}
