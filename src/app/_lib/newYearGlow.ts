type Rgb = readonly [number, number, number];
type Point = { x: number; y: number };

export type Origin = Point & { radius: number };

type Origins = { leftDot: Origin; rightDot: Origin; line: Origin };

type YearLabel = { text: string; fontFamily: string };

type Shell = {
  origin: keyof Origins;
  launch: number;
  x: number;
  y: number;
  radius: number;
  sparks: number;
  brightness: number;
  colors: readonly [Rgb, Rgb];
  arc: number;
};

const WHITE: Rgb = [238, 242, 255];
const INDIGO: Rgb = [129, 140, 248];
const VIOLET: Rgb = [167, 139, 250];
const SKY: Rgb = [125, 190, 252];

const RISE_SECONDS = 0.7;
const SPARK_SECONDS = 2.3;
const DRAG = 2.6;
const GRAVITY = 26;
const TRAIL_SECONDS = 0.34;
const TRAIL_STEPS = 5;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export const DOT_LAUNCHES = [0.4, 0.7] as const;
const LINE_LAUNCH = 1.4;

const SHELLS: readonly Shell[] = [
  { origin: "leftDot", launch: DOT_LAUNCHES[0], x: 0.21, y: 0.36, arc: 34, radius: 90, sparks: 120, brightness: 1, colors: [INDIGO, WHITE] },
  { origin: "rightDot", launch: DOT_LAUNCHES[1], x: 0.79, y: 0.34, arc: 34, radius: 84, sparks: 112, brightness: 1, colors: [SKY, WHITE] },
  { origin: "line", launch: LINE_LAUNCH, x: 0.5, y: 0.25, arc: 0, radius: 58, sparks: 76, brightness: 0.75, colors: [VIOLET, WHITE] },
];

const YEAR_CENTER_Y = 0.25;
const YEAR_START = 2.35;
const YEAR_FADE_IN = 0.8;
const YEAR_HOLD = 0.9;
const YEAR_FADE_OUT = 0.9;

export const GLOW_SECONDS = Math.max(
  YEAR_START + YEAR_FADE_IN + YEAR_HOLD + YEAR_FADE_OUT,
  ...SHELLS.map((shell) => shell.launch + RISE_SECONDS + SPARK_SECONDS)
);

const scaleFor = (width: number) => Math.min(1, Math.max(0.55, width / 760));

const noise = (seed: number) => {
  const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
};

const mix = (from: Rgb, to: Rgb, amount: number): Rgb => [
  from[0] + (to[0] - from[0]) * amount,
  from[1] + (to[1] - from[1]) * amount,
  from[2] + (to[2] - from[2]) * amount,
];

const rgba = ([r, g, b]: Rgb, alpha: number) =>
  `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${Math.max(0, alpha).toFixed(3)})`;

function drawTrail(
  ctx: CanvasRenderingContext2D,
  at: (time: number) => Point,
  time: number,
  length: number,
  color: Rgb,
  alpha: number,
  width: number
) {
  for (let step = 0; step < TRAIL_STEPS; step += 1) {
    const from = at(Math.max(0, time - length * (1 - step / TRAIL_STEPS)));
    const to = at(Math.max(0, time - length * (1 - (step + 1) / TRAIL_STEPS)));
    const strength = (step + 1) / TRAIL_STEPS;
    ctx.strokeStyle = rgba(color, alpha * strength * strength);
    ctx.lineWidth = width * (0.5 + 0.5 * strength);
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  }
}

function drawBloom(ctx: CanvasRenderingContext2D, center: Point, radius: number, color: Rgb, alpha: number) {
  const bloom = ctx.createRadialGradient(center.x, center.y, 0, center.x, center.y, radius);
  bloom.addColorStop(0, rgba(color, alpha));
  bloom.addColorStop(0.4, rgba(color, alpha * 0.35));
  bloom.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = bloom;
  ctx.fillRect(center.x - radius, center.y - radius, radius * 2, radius * 2);
}

function drawRise(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  age: number,
  color: Rgb,
  headRadius: number,
  arc: number
) {
  const at = (time: number): Point => {
    const progress = time / RISE_SECONDS;
    const left = 1 - progress;
    return {
      x: from.x + (to.x - from.x) * progress,
      y: to.y + (from.y - to.y) * left * left - arc * Math.sin(Math.PI * progress),
    };
  };
  drawTrail(ctx, at, age, 0.3, color, 0.8, 2);
  const head = at(age);
  ctx.fillStyle = rgba(WHITE, 0.95);
  ctx.beginPath();
  ctx.arc(head.x, head.y, headRadius * (1 - 0.6 * (age / RISE_SECONDS)), 0, Math.PI * 2);
  ctx.fill();
}

function drawYear(
  ctx: CanvasRenderingContext2D,
  center: Point,
  label: YearLabel,
  time: number,
  scale: number
) {
  const fadeIn = Math.min(1, time / YEAR_FADE_IN);
  const fadeOut = Math.min(1, Math.max(0, (time - YEAR_FADE_IN - YEAR_HOLD) / YEAR_FADE_OUT));
  const strength = fadeIn * fadeIn * (3 - 2 * fadeIn) * (1 - fadeOut) ** 2;
  if (strength <= 0) return;

  const fontSize = Math.max(16, 22 * scale);
  const advance = fontSize * 1.05;
  const digits = label.text.split("");

  ctx.save();
  ctx.font = `400 ${fontSize}px ${label.fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = rgba([199, 210, 254], 0.85 * strength);
  ctx.shadowColor = rgba(INDIGO, 0.9 * strength);
  ctx.shadowBlur = 14;
  digits.forEach((digit, index) => {
    ctx.fillText(digit, center.x + (index - (digits.length - 1) / 2) * advance, center.y);
  });
  ctx.restore();
}

export function drawGlow(
  ctx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  origins: Origins,
  yearLabel: YearLabel,
  elapsed: number
) {
  const scale = scaleFor(size.width);
  ctx.clearRect(0, 0, size.width, size.height);
  ctx.globalCompositeOperation = "lighter";
  ctx.lineCap = "butt";

  SHELLS.forEach((shell, shellIndex) => {
    const age = elapsed - shell.launch;
    if (age < 0) return;
    const center = { x: shell.x * size.width, y: shell.y * size.height };
    const [hue, core] = shell.colors;

    if (age < RISE_SECONDS) {
      const origin = origins[shell.origin];
      drawRise(ctx, origin, center, age, core, origin.radius, shell.arc * scale);
      return;
    }

    const time = age - RISE_SECONDS;
    if (time >= SPARK_SECONDS) return;
    const radius = shell.radius * scale;
    const bloomStrength = Math.min(1, time / 0.08) * Math.exp(-time * 2.4);
    drawBloom(ctx, center, radius * 1.25, hue, 0.38 * bloomStrength * shell.brightness);

    for (let index = 0; index < shell.sparks; index += 1) {
      const seed = shellIndex * 1000 + index;
      const life = SPARK_SECONDS * (0.6 + 0.4 * noise(seed));
      if (time >= life) continue;

      const height = 1 - (2 * (index + 0.5)) / shell.sparks;
      const ring = Math.sqrt(1 - height * height);
      const reach = radius * (0.9 + 0.14 * noise(seed + 0.5));
      const directionX = Math.cos(index * GOLDEN_ANGLE) * ring * reach;
      const directionY = height * reach;
      const at = (moment: number): Point => {
        const spread = 1 - Math.exp(-DRAG * moment);
        return {
          x: center.x + directionX * spread,
          y: center.y + directionY * spread + 0.5 * GRAVITY * scale * moment * moment,
        };
      };

      const remaining = 1 - time / life;
      const color = mix(core, hue, Math.min(1, time / 0.7));
      const alpha = Math.min(1, remaining * 2) * shell.brightness;
      drawTrail(ctx, at, time, TRAIL_SECONDS, color, alpha, 1.35);
    }
  });

  const yearCenter = { x: size.width / 2, y: size.height * YEAR_CENTER_Y };
  drawYear(ctx, yearCenter, yearLabel, Math.max(0, elapsed - YEAR_START), scale);
}
