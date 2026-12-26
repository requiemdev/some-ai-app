import { invoke } from "@tauri-apps/api/core";

// Sizes the card to its content and sends the native side where the glass goes.
// On macOS that glass is the only surface: the page draws none, and moves only what stage.rs moves, on the same curve.
// Elsewhere the page draws the same three shapes itself (.surface in App.css).

export const MAC = navigator.userAgent.includes("Mac");

// as in App.css, and MARGIN in lib.rs
const MARGIN = 40;
const WIDTH = 720;
const BAR = 56;
const GAP = 8;
const MAX_HEIGHT = 640;
const RESIZE_MS = 450;
const PAINT_MS = 120; // the page shows a change this much later than the glass would, measured from screen captures

// calls can reach the main thread out of order, and a layout arriving late would undo a newer one
let last: Promise<unknown> = Promise.resolve();
export const native = (command: string, args?: Record<string, unknown>) => {
  const call = last.then(() => invoke(command, args));
  last = call.catch(() => {});
  return call;
};

export function startGlass(root: HTMLElement) {
  const [bar, body, content] = [".bar", ".body", ".content"].map((s) => root.querySelector<HTMLElement>(s)!);
  const surfaces = root.querySelectorAll<HTMLElement>(".surface");
  let sent = "";
  let height = 0;
  let barHeight = BAR;
  let shrink = 0;

  const fit = () => {
    const room = Math.min(MAX_HEIGHT, 0.65 * screen.availHeight) - bar.offsetHeight;
    root.style.setProperty("--room", `${room}px`);
    const card = bar.offsetHeight + content.offsetHeight;
    // idle, the two buttons stand beside the bar in glass of their own; anything more and the card takes them in
    const open = card > BAR;
    root.classList.toggle("open", open);
    // taken in, a button's glass shrinks to its icon's size: that stays covered until the card reaches it, and little stands out past the card
    const button = (fromRight: number) => {
      const size = open ? 24 : BAR;
      return [MARGIN + WIDTH - BAR / 2 - fromRight * (BAR + GAP) - size / 2, MARGIN + (BAR - size) / 2, size, size];
    };
    const shapes = [[MARGIN, MARGIN, open ? WIDTH : WIDTH - 2 * (BAR + GAP), card], button(1), button(0)];
    const window = card + 2 * MARGIN;
    // closing, the page's own edge runs ahead of the glass's, so a late frame never leaves text outside it
    body.style.transitionDuration = window < height ? `${RESIZE_MS / 2}ms` : "";
    body.style.height = `${content.offsetHeight}px`;
    // the bar takes its new height at once: what it gained is uncovered, and what is below it slides down, as the card grows
    const gained = bar.offsetHeight - barHeight;
    barHeight = bar.offsetHeight;
    if (gained > 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const timing = { duration: RESIZE_MS, easing: "cubic-bezier(0.32, 0.72, 0, 1)" }; // --resize and --ease
      bar.animate({ clipPath: [`inset(0 0 ${gained}px)`, "inset(0)"] }, timing);
      body.animate({ transform: [`translateY(${-gained}px)`, "none"] }, timing);
    }
    // past here only if the card itself changed: at its full height, a longer draft just takes room from the chat
    const next = JSON.stringify(shapes);
    if (next === sent) return;
    sent = next;
    if (!MAC) surfaces.forEach((s, i) => {
      const [left, top, width, h] = shapes[i];
      Object.assign(s.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${h}px` });
    });
    // Growing, the glass goes first, and what comes in fades in over it. Shrinking, it waits for the page to have left the space;
    // where the page draws the surface, the window waits for that to finish as well.
    clearTimeout(shrink);
    const resize = () => native("layout", { shapes, height: (height = window) }).catch(console.error);
    if (window >= height) resize();
    else shrink = setTimeout(resize, MAC ? PAINT_MS : RESIZE_MS);
  };

  const sizes = new ResizeObserver(fit);
  sizes.observe(bar);
  sizes.observe(content);
  fit();
  return { fit, stop: () => sizes.disconnect() };
}
