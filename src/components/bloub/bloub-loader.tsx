"use client";

import { useEffect, useId, useRef, type RefObject } from "react";
import { createChoreography, type SceneFrame, type Stage } from "@/lib/bloub/choreography";
import { bodyPath, EYE_PATH, poseEyes, poseRadii, SAMPLES, type BodyPose } from "@/lib/bloub/morph";
import { useReducedMotion } from "./use-motion";

/** The SVG frames the body (diameter `size`) with room for the widest shape, its ripple and stretch. */
const FRAME = 1.3;
const STILL: BodyPose = { from: "cercle", to: "cercle", morph: 0, facing: 0, ripple: 0, phase: 0, lid: 1 };
const STILL_BODY = bodyPath(poseRadii(STILL));
const STILL_EYES = poseEyes(STILL);

/**
 * Ξ's living Bloub: one Bloub roaming a stage and morphing between the catalog shapes.
 *
 * It is drawn on a layer covering its positioned parent, above the content and click-through.
 * Its stage is the box of `area`, or, while `expanded`, the visible part of the parent: the
 * layer is clipped to the stage, so the Bloub leaves it at its edges. Switching `expanded`
 * only moves the stage's bounds — the same instance and animation loop carry on, the visible
 * stage glides to the new bounds and the Bloub keeps its position, speed, shape and eyes.
 *
 * Server rendering and hydration show nothing (the stage is only known once laid out); the
 * Bloub fades in on its first frame. With reduced motion it stands still in the middle of
 * its stage. The animation writes straight to the DOM on each frame: React renders once.
 * The body is `currentColor` (the `mascot` token: Xi's accent, or the foreground in
 * monochrome) with the eyes cut out, so the page shows through them in either theme.
 * Decorative (`aria-hidden`): the host announces whatever the Bloub stands for.
 */
export function BloubLoader({ area, expanded = false, size = 72 }: { area: RefObject<HTMLElement | null>; expanded?: boolean; size?: number }) {
  const layer = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const path = useRef<SVGPathElement>(null);
  const left = useRef<SVGPathElement>(null);
  const right = useRef<SVGPathElement>(null);
  const wide = useRef(expanded);
  /** Re-reads the stage bounds after `expanded` changes; set by the running effect. */
  const restage = useRef<() => void>(() => {});
  const reduced = useReducedMotion();
  const mask = `bloub-${useId()}`;
  const svg = Math.round(size * FRAME);

  useEffect(() => {
    const host = layer.current, element = body.current, outline = path.current, eye0 = left.current, eye1 = right.current;
    if (!host || !element || !outline || !eye0 || !eye1) return;
    const measure = (): Stage => {
      const frame = host.getBoundingClientRect();
      if (wide.current) return { left: Math.max(0, -frame.left), right: Math.min(frame.width, innerWidth - frame.left), top: Math.max(0, -frame.top), bottom: Math.min(frame.height, innerHeight - frame.top) };
      const box = area.current?.getBoundingClientRect() ?? frame;
      return { left: box.left - frame.left, right: box.right - frame.left, top: box.top - frame.top, bottom: box.bottom - frame.top };
    };
    const radii = new Array<number>(SAMPLES);
    let morphing = false;
    const draw = (f: Pick<SceneFrame, "x" | "y" | "tilt" | "sx" | "sy" | "pose" | "view" | "morphing">) => {
      element.style.transform = `translate3d(${(f.x - svg / 2).toFixed(2)}px,${(f.y - svg / 2).toFixed(2)}px,0) rotate(${f.tilt.toFixed(2)}deg) scale(${f.sx.toFixed(4)},${f.sy.toFixed(4)})`;
      host.style.clipPath = `inset(${f.view.top.toFixed(1)}px ${(host.clientWidth - f.view.right).toFixed(1)}px ${(host.clientHeight - f.view.bottom).toFixed(1)}px ${f.view.left.toFixed(1)}px)`;
      outline.setAttribute("d", bodyPath(poseRadii(f.pose, radii)));
      const [a, b] = poseEyes(f.pose);
      eye0.setAttribute("transform", a);
      eye1.setAttribute("transform", b);
      if (f.morphing !== morphing) host.dataset.morphing = String(morphing = f.morphing);
      element.style.opacity = "1";
    };
    const still = () => {
      const view = measure();
      draw({ x: (view.left + view.right) / 2, y: (view.top + view.bottom) / 2, tilt: 0, sx: 1, sy: 1, pose: STILL, view, morphing: false });
    };

    let frame = 0;
    let observer: ResizeObserver;
    if (reduced) {
      restage.current = still;
      observer = new ResizeObserver(still);
      still();
    } else {
      const scene = createChoreography(Math.random, measure(), size);
      restage.current = () => scene.setStage(measure());
      observer = new ResizeObserver(() => restage.current());
      let last = performance.now();
      const tick = (now: number) => {
        draw(scene.step((now - last) / 1000));
        last = now;
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    }
    observer.observe(host);
    if (area.current) observer.observe(area.current);
    const onResize = () => restage.current();
    addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      removeEventListener("resize", onResize);
      restage.current = () => {};
      element.style.opacity = "0";
      outline.setAttribute("d", STILL_BODY);
      eye0.setAttribute("transform", STILL_EYES[0]);
      eye1.setAttribute("transform", STILL_EYES[1]);
    };
  }, [area, reduced, size, svg]);

  useEffect(() => {
    wide.current = expanded;
    restage.current();
  }, [expanded]);

  return <div ref={layer} aria-hidden data-bloub-loader data-animating={!reduced} className="pointer-events-none absolute inset-0 z-20 overflow-hidden text-mascot">
    <div ref={body} className="absolute left-0 top-0 opacity-0 transition-opacity duration-500 will-change-transform" style={{ width: svg, height: svg }}>
      <svg width={svg} height={svg} viewBox="-130 -130 260 260" focusable="false">
        <defs>
          <mask id={mask} maskUnits="userSpaceOnUse" x="-130" y="-130" width="260" height="260">
            <path ref={path} d={STILL_BODY} fill="#fff" />
            <path ref={left} d={EYE_PATH} transform={STILL_EYES[0]} fill="#000" />
            <path ref={right} d={EYE_PATH} transform={STILL_EYES[1]} fill="#000" />
          </mask>
        </defs>
        <rect x="-130" y="-130" width="260" height="260" fill="currentColor" mask={`url(#${mask})`} />
      </svg>
    </div>
  </div>;
}
