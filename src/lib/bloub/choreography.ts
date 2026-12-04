import type { ShapeId } from "bloub-react";
import { MORPH_SHAPES, type BodyPose } from "./morph";

/**
 * Behaviour of a free Bloub: where it goes and when it changes shape.
 *
 * Two independent machines share one clock. Travel moves the body along eased legs,
 * pauses, turns and sometimes leaves the stage to come back; the morph machine holds a
 * shape, then morphs into another. They are coordinated by three rules, so a morph is
 * always there to be seen:
 * - a morph only starts while the Bloub is fully on stage, and never during an exit;
 * - no exit starts while a morph runs, and travel slows down while one does;
 * - travel legs stay on stage: only exits leave it, rarely, with a quick return.
 *
 * The stage is a rectangle in the host's coordinates and may change at any time
 * (`setStage`): the visible stage glides towards the new one while the Bloub carries on.
 * Nothing is reset — position, speed, heading, shape, morph and eyes are kept. A leg the
 * new stage invalidates is re-planned from the current position AND velocity (legs are
 * quintic Hermite curves, so a new leg can start at any speed), and a Bloub away off
 * stage stays out of sight until it comes back.
 *
 * Pure apart from the injected random source: `step(dt)` advances the scene, so tests
 * can replay minutes of behaviour with a seeded generator.
 */
export type Stage = { left: number; right: number; top: number; bottom: number };
export type Rng = () => number;
export type SceneFrame = {
  /** Centre of the body, in the stage's coordinates (CSS pixels). */
  x: number; y: number;
  /** Lean in degrees and squash-and-stretch factors. */
  tilt: number; sx: number; sy: number;
  pose: BodyPose;
  /** The visible stage at this instant, gliding towards the last one set. */
  view: Stage;
  /** Whether a morph is running. */
  morphing: boolean;
};

type Kind = "travel" | "exit" | "return";
/** Position = H0·from + H1·m0 + H4·m1 + H5·to: quintic Hermite, zero acceleration at both ends. */
type Leg = { kind: Kind; from: number; to: number; m0: number; m1: number; duration: number; progress: number };

const hermite = (leg: Leg) => {
  const t = leg.progress, t3 = t * t * t, t4 = t3 * t, t5 = t4 * t;
  return leg.from * (1 - 10 * t3 + 15 * t4 - 6 * t5) + leg.m0 * (t - 6 * t3 + 8 * t4 - 3 * t5) + leg.m1 * (-4 * t3 + 7 * t4 - 3 * t5) + leg.to * (10 * t3 - 15 * t4 + 6 * t5);
};
const smootherstep = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** Frame-rate independent approach of `target` with time constant `tau` seconds. */
const approach = (value: number, target: number, dt: number, tau: number) => value + (target - value) * (1 - Math.exp(-dt / tau));

const BLINK = 0.16;
const MIN_EXIT_GAP = 14;
/** Angular frequency of the visible stage's spring towards a new one: settles in ~0.8 s, from rest. */
const STAGE_OMEGA = 7;
/** Half the widest silhouette (radius 1.15, stretched), in body diameters: beyond, out of sight. */
const REACH = 0.65;

export function createChoreography(rng: Rng, initial: Stage, size: number, first: ShapeId = "cercle") {
  const between = (lo: number, hi: number) => lo + (hi - lo) * rng();
  let target = { ...initial };
  const view = { ...initial };
  const drift = { left: 0, right: 0, top: 0, bottom: 0 };
  let time = 0;

  // --- travel --------------------------------------------------------------
  let x = (target.left + target.right) / 2, lastX = x, velocity = 0;
  let leg: Leg | null = null;
  let pause = between(0.3, 0.9);
  let away = 0;
  let heading = rng() < 0.5 ? 1 : -1;
  let facingTarget = heading < 0 ? 1 : 0, facing = facingTarget;
  let pace = 1, jitter = 1, tilt = 0, stretch = 1;
  let sinceExit = 0;
  const phases = [between(0, 6.3), between(0, 6.3), between(0, 6.3)];

  // --- morph ---------------------------------------------------------------
  let current: ShapeId = first, previous: ShapeId | null = null, next: ShapeId = first;
  // The first morph comes soon: a short visit should still see the Bloub change.
  let hold = between(0.5, 1.1);
  let morph: { progress: number; duration: number } | null = null;
  let ripplePhase = between(0, 6.3);

  // --- blink ---------------------------------------------------------------
  let blinkIn = between(1.5, 4), blinkAt = -1;

  /** Where travel legs may end: the target stage, a little inside its edges. */
  const band = () => {
    const margin = size * 0.75;
    return target.right - target.left > margin * 2 ? [target.left + margin, target.right - margin] : [(target.left + target.right) / 2, (target.left + target.right) / 2];
  };
  const onStage = () => x - size / 2 >= view.left && x + size / 2 <= view.right;
  const settled = () => Math.abs(view.left - target.left) + Math.abs(view.right - target.right) < 2;
  /** Average leg speed: slower on narrow stages so morphs stay readable. */
  const speed = () => between(60, 112) * Math.sqrt(clamp((target.right - target.left) / 900, 0.45, 1));
  /** Out of sight on one side, for both the visible stage and the one it glides to. */
  const offside = (side: number) => side > 0 ? Math.max(view.right, target.right) + size * REACH : Math.min(view.left, target.left) - size * REACH;
  /** Progress rate of a leg relative to its duration: travel follows the pace, exits do not. */
  const rate = (kind: Kind) => kind === "travel" ? pace * jitter : 1;

  /**
   * A new leg from here. `v0` (px/s) continues the current motion; without it a travel or an
   * exit starts at rest and a return enters at pace. An exit leaves at pace, the others settle.
   */
  function startLeg(kind: Kind, to: number, v0?: number) {
    const distance = Math.abs(to - x);
    const duration = Math.max(kind === "travel" ? 1.1 : 0.8, distance / speed());
    const m0 = v0 === undefined ? (kind === "return" ? 2 * (to - x) : 0) : (v0 * duration) / rate(kind);
    leg = { kind, from: x, to, m0, m1: kind === "exit" ? 2 * (to - x) : 0, duration, progress: 0 };
    if (distance > 2) { heading = Math.sign(to - x); facingTarget = heading < 0 ? 1 : 0; }
  }

  /** A stroll of a fraction of the stage, never more than a few body lengths at once. */
  const stroll = () => Math.min((target.right - target.left) * between(0.16, 0.58), size * between(2, 6));

  function planNext() {
    const [lo, hi] = band();
    if (!morph && settled() && sinceExit > MIN_EXIT_GAP && rng() < 0.22) {
      // Leave on the side it is facing, just past the edge.
      sinceExit = 0;
      startLeg("exit", heading > 0 ? target.right + size * REACH : target.left - size * REACH);
      return;
    }
    let direction = rng() < 0.65 ? heading : -heading;
    let to = clamp(x + direction * stroll(), lo, hi);
    if (Math.abs(to - x) < (target.right - target.left) * 0.08) { direction = -direction; to = clamp(x + direction * stroll(), lo, hi); }
    startLeg("travel", to);
  }

  function arriveAway() {
    // Back soon: from the side it left (a peek back) or from the other one (a crossing).
    const side = (heading > 0) !== (rng() < 0.45) ? 1 : -1;
    x = lastX = offside(side);
    const inset = (target.right - target.left) * between(0.15, 0.4);
    const [lo, hi] = band();
    startLeg("return", clamp(side > 0 ? target.right - inset : target.left + inset, lo, hi));
  }

  function stepTravel(dt: number) {
    sinceExit += dt;
    // Travel yields to morphs: it slows right down while the body changes.
    pace = approach(pace, morph ? 0.32 : 1, dt, 0.45);
    jitter = 1 + 0.12 * Math.sin(time * 0.9 + phases[0]) + 0.06 * Math.sin(time * 2.3 + phases[1]);
    if (away > 0) {
      away -= dt;
      if (away <= 0) arriveAway();
    } else if (leg) {
      leg.progress = Math.min(1, leg.progress + (dt * rate(leg.kind)) / leg.duration);
      x = hermite(leg);
      if (leg.progress >= 1) {
        const done = leg.kind;
        leg = null;
        if (done === "exit") away = between(0.3, 0.8);
        else if (done === "return" || rng() < 0.75) {
          pause = between(0.5, 2.2);
          // Sometimes, a glance back while standing still.
          if (rng() < 0.2) facingTarget = 1 - facingTarget;
          // Often, a morph right where it stands.
          if (!morph && hold > 0.3 && rng() < 0.45) hold = between(0.1, 0.3);
        } else planNext();
      }
    } else {
      pause -= dt;
      if (pause <= 0) { facingTarget = heading < 0 ? 1 : 0; planNext(); }
    }
    velocity = dt > 0 ? (x - lastX) / dt : velocity;
    lastX = x;
    facing = approach(facing, facingTarget, dt, 0.16);
    const speedNorm = clamp(Math.abs(velocity) / 200, 0, 1);
    tilt = approach(tilt, clamp(velocity / 240, -1, 1) * 6, dt, 0.25);
    stretch = approach(stretch, 1 + 0.07 * speedNorm, dt, 0.2);
  }

  function pickShape(): ShapeId {
    const options = MORPH_SHAPES.filter(shape => shape !== current && shape !== previous);
    return options[Math.floor(rng() * options.length) % options.length];
  }

  function stepMorph(dt: number) {
    ripplePhase += dt * 2.4;
    if (morph) {
      morph.progress = Math.min(1, morph.progress + dt / morph.duration);
      if (morph.progress >= 1) {
        previous = current; current = next; morph = null;
        hold = between(0.9, 2.6);
      }
      return;
    }
    hold -= dt;
    // A due morph waits until the whole body is on stage and not on its way out.
    const leaving = away > 0 || leg?.kind === "exit";
    if (hold <= 0 && onStage() && !leaving) {
      next = pickShape();
      morph = { progress: 0, duration: between(1.7, 2.8) };
    }
  }

  function lid() {
    if (blinkAt < 0 && time >= blinkIn) blinkAt = time;
    if (blinkAt < 0) return 1;
    const p = (time - blinkAt) / BLINK;
    if (p >= 1) {
      blinkAt = -1;
      // Now and then a double blink.
      blinkIn = time + (rng() < 0.15 ? 0.12 : between(2.4, 6));
      return 1;
    }
    return 1 - 0.88 * (1 - Math.abs(p * 2 - 1));
  }

  return {
    /** New bounds for the stage (a resize, the stage opening to the full screen or closing back). */
    setStage(next: Stage) {
      target = { ...next };
      const [lo, hi] = band();
      if (away > 0) {
        // Out of sight: stay out of sight of the new stage too, on the same side.
        x = lastX = offside(heading);
        return;
      }
      if (leg?.kind === "exit") {
        // Room opened up where it was heading: it simply carries on into it.
        const roomAhead = heading > 0 ? hi > x : lo < x;
        if (roomAhead) startLeg("travel", clamp(x + heading * stroll(), lo, hi), velocity);
        return;
      }
      // A leg ending off the new stage, or a Bloub standing off it, heads back in without stopping.
      if (leg && (leg.to < lo - 1 || leg.to > hi + 1)) startLeg(leg.kind, clamp(leg.to, lo, hi), velocity);
      else if (!leg && (x < lo - 1 || x > hi + 1)) startLeg("travel", clamp(x, lo, hi) + (x < lo ? 1 : -1) * Math.min(stroll(), hi - lo) / 2, 0);
    },
    step(dt: number): SceneFrame {
      // A hidden tab freezes the clock rather than jumping ahead.
      dt = clamp(dt, 0, 1 / 20);
      time += dt;
      // A critically damped spring: the stage starts moving gently, never overshoots.
      for (const side of ["left", "right", "top", "bottom"] as const) {
        drift[side] += (STAGE_OMEGA * STAGE_OMEGA * (target[side] - view[side]) - 2 * STAGE_OMEGA * drift[side]) * dt;
        view[side] += drift[side] * dt;
      }
      stepTravel(dt);
      stepMorph(dt);
      const p = morph ? smootherstep(morph.progress) : 0;
      const ripple = morph ? 0.035 * Math.sin(Math.PI * morph.progress) : 0;
      const breath = 1 + 0.012 * Math.sin(time * 1.85 + phases[2]);
      const float = size * 0.06 * (0.6 * Math.sin(time * 1.3 + phases[1]) + 0.4 * Math.sin(time * 0.71 + phases[2]));
      return {
        x, y: (view.top + view.bottom) / 2 + float, tilt, sx: stretch, sy: breath / stretch,
        pose: { from: current, to: morph ? next : current, morph: p, facing, ripple, phase: ripplePhase, lid: lid() },
        view: { ...view },
        morphing: morph !== null,
      };
    },
  };
}
