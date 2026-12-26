import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import type { SyncVisualState } from "./SyncVisual";
import "./syncOrb.css";

export interface SyncOrbProps {
  state: SyncVisualState;
  /** CSS colour, usually a theme token such as "var(--s1)". */
  color: string;
  /** Increases by one or more per real event; each increase sends a ripple. */
  pulse: number;
  /** 0 to 1. */
  progress: number;
  className?: string;
}

/* ---------------- shader ---------------- */

const VERT = `attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 uRes;
uniform float uPhase;
uniform float uEnergy;
uniform float uLight;
uniform float uDim;
uniform float uBurst;
uniform float uFill;
uniform float uFillW;
uniform float uSize;
uniform float uHue;
uniform vec3 uCol;
uniform vec2 uPtr;
uniform vec4 uRip;

vec4 permute(vec4 x) { return mod(((x * 34.0) + 1.0) * x, 289.0); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod(i, 289.0);
  vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  vec4 m = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 105.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}

vec3 hueRot(vec3 c, float a) {
  const vec3 k = vec3(0.57735);
  float ca = cos(a);
  return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - ca);
}
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

float field(vec3 v) { return snoise(v * 0.8 + vec3(0.0, 0.0, uPhase * 0.32)); }

void main() {
  float m = min(uRes.x, uRes.y);
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / m;
  p -= uPtr * vec2(0.012, 0.012);
  float R = 0.29 * uSize;
  float d = length(p);
  // unit direction; atan(0, 0) is undefined and left a black pixel at the centre on Metal
  vec2 dir = d > 1e-5 ? p / d : vec2(1.0, 0.0);

  // silhouette: slow living wobble, bounce on burst
  float wob = snoise(vec3(dir, uPhase * 0.5) * 0.8);
  float Rw = R * (1.0 + wob * (0.004 + 0.012 * uEnergy));
  Rw *= 1.0 + 0.05 * exp(-uBurst * 3.2) * cos(uBurst * 9.0) * step(uBurst, 3.0);

  float px = 1.5 / m;
  float flash = exp(-uBurst * 3.0) * step(uBurst, 3.0);

  vec3 col = uCol;
  vec3 dk = vec3(0.0);
  float alpha = 0.0;
  vec3 rgb = vec3(0.0);

  // ---------- sphere ----------
  float r = d / Rw;
  float mask = 1.0 - smoothstep(1.0 - px / Rw, 1.0, r);
  if (mask > 0.001) {
    vec2 q = p / Rw;
    float z = sqrt(max(1.0 - dot(q, q), 0.0006));
    vec3 n = vec3(q, z);

    // liquid surface: perturb the normal with the gradient of a slow field
    float e = 0.05;
    float f0 = field(n);
    vec3 grad = vec3(field(n + vec3(e, 0.0, 0.0)) - f0, field(n + vec3(0.0, e, 0.0)) - f0, field(n + vec3(0.0, 0.0, e)) - f0) / e;
    float amp = 0.05 + 0.09 * uEnergy;
    vec3 nn = normalize(n - amp * (grad - n * dot(grad, n)));

    float fres = pow(1.0 - clamp(nn.z, 0.0, 1.0), 2.6);
    float rim = pow(1.0 - clamp(z, 0.0, 1.0), 1.6);

    // inner colour flow: domain-warped, refracted through the surface
    vec3 sp = vec3(n.xy + (nn.xy - n.xy) * 2.2, n.z * 0.7);
    vec3 warp = vec3(snoise(sp * 0.75 + vec3(1.7, 0.0, uPhase * 0.28)), snoise(sp * 0.75 + vec3(0.0, 4.1, uPhase * 0.24)), 0.0);
    float w1 = snoise(sp * 0.7 + warp * (0.7 + 0.5 * uEnergy) + vec3(0.0, 0.0, uPhase * 0.4));
    float w2 = snoise(sp * 1.15 - warp * 0.5 + vec3(5.0, 0.0, -uPhase * 0.3));
    float t1 = 0.5 + 0.5 * w1;
    float t2 = 0.5 + 0.5 * w2;

    vec3 cA = col;
    vec3 cB = clamp(hueRot(col, 0.24 * uHue), 0.0, 1.0);
    vec3 cC = clamp(hueRot(col, -0.22 * uHue), 0.0, 1.0);
    vec3 flow = mix(mix(cA, cB, smoothstep(0.25, 0.8, t1)), cC, smoothstep(0.45, 0.9, t2) * 0.7);

    // liquid level while running
    float level = -0.92 + 1.84 * uFill;
    float below = mix(1.0, smoothstep(level + 0.1, level - 0.1, q.y), uFillW);
    float meniscus = uFillW * exp(-pow((q.y - level - 0.012 * sin(q.x * 9.0 + uPhase * 2.0)) / 0.028, 2.0));

    // thin-film iridescence
    vec3 irid = 0.5 + 0.5 * cos(6.2831 * (fres * 1.1 + t1 * 0.35 + vec3(0.0, 0.33, 0.67)));

    // lights
    vec3 L = normalize(vec3(-0.42 + uPtr.x * 0.35, 0.62 + uPtr.y * 0.3, 0.66));
    vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
    float spec = pow(max(dot(nn, H), 0.0), 90.0);
    float sheen = pow(max(dot(nn, H), 0.0), 9.0);
    // soft window reflection, upper left
    vec2 wq = q - vec2(-0.36 + uPtr.x * 0.05, 0.42 + uPtr.y * 0.05);
    float win = smoothstep(0.34, 0.0, length(wq * vec2(1.0, 1.35)));
    // bounce light in the lower right, seen through the glass
    float bounce = smoothstep(0.9, 0.2, length(q - vec2(0.42, -0.5))) * (1.0 - rim * 0.5);

    // ----- dark: luminous glass -----
    vec3 deep = col * 0.07 + vec3(0.004, 0.006, 0.014);
    vec3 body = mix(deep, flow * 0.62, smoothstep(0.0, 1.0, rim * 0.8 + t1 * 0.4));
    body += flow * exp(-dot(q - vec2(0.1, -0.12), q - vec2(0.1, -0.12)) * 2.4) * (0.1 + 0.2 * t2);
    body = mix(body, flow * 0.9, below * 0.35 * (0.5 + 0.5 * t2));
    // brightness lives in the rim: keep the hue, never clip a channel, and let the brightest part go pale
    vec3 edge = flow * (fres * 1.25 + bounce * 0.26);
    edge /= max(1.0, max(edge.r, max(edge.g, edge.b)) / 0.62);
    float eL = luma(edge);
    edge = mix(edge, vec3(eL), 0.22) + vec3(pow(eL, 1.7)) * 0.42;
    body += edge;
    body = mix(body, body * (0.7 + 0.6 * irid), 0.12 * uHue);
    body += vec3(1.0) * (spec * 0.9 + sheen * 0.05 + win * 0.2) + flow * meniscus * 0.55;
    body *= mix(0.78, 1.0, below);
    body *= 1.0 / max(1.0, max(body.r, max(body.g, body.b)) / 0.94);
    float aDark = clamp(0.55 + fres * 0.45 + rim * 0.2, 0.0, 1.0);

    // ----- light: pearly glass -----
    vec3 pearl = mix(vec3(0.985, 0.985, 0.995), mix(vec3(1.0), flow, 0.46), smoothstep(0.1, 0.95, t1 * 0.7 + rim * 0.5));
    pearl = mix(pearl, mix(pearl, cB, 0.35), t2 * 0.35);
    pearl = mix(pearl, flow * 0.82, below * 0.12 * uFillW);
    pearl = mix(pearl, pearl * (0.88 + 0.2 * irid), 0.4 * uHue);
    // edge definition: tinted rim darkens the edge, a thin white lip sits just inside
    pearl = mix(pearl, flow * 0.64, pow(rim, 2.2) * 0.62 + fres * 0.22);
    pearl = mix(pearl, flow, bounce * 0.26);
    pearl = mix(pearl, vec3(1.0), win * 0.55 + spec * 0.9 + sheen * 0.05);
    pearl = mix(pearl, flow, meniscus * 0.4);
    float lip = smoothstep(0.93, 0.985, r) * (1.0 - smoothstep(0.985, 1.0, r));
    pearl = mix(pearl, vec3(1.0), lip * 0.35);
    float aLight = 0.97;

    vec3 inner = mix(body, pearl, uLight);
    float a = mix(aDark, aLight, uLight);

    // burst: a warm flood of light through the glass
    inner += (col * 0.55 + 0.25) * flash * (0.35 + 0.65 * (1.0 - rim)) * mix(1.0, 0.5, uLight);

    rgb = inner * a;
    alpha = a;
    // fade to the glow at the silhouette
    rgb *= mask;
    alpha *= mask;
  }

  // ---------- glow & halo outside ----------
  float out_d = max(d - Rw, 0.0) / R;
  float glow = exp(-out_d * 2.6) * (0.5 + 0.55 * uEnergy);
  glow *= 1.0 + 1.6 * flash;
  glow *= 1.0 - 0.55 * uDim;
  float inside = 1.0 - mask;
  vec3 gcDark = col * 0.9;
  float gaDark = glow * 0.5;
  vec3 gcLight = mix(col, vec3(0.5, 0.55, 0.75), 0.15);
  float gaLight = glow * 0.26;
  vec3 gRgb = mix(gcDark * gaDark, gcLight * gaLight, uLight);
  float gA = mix(gaDark * 0.55, gaLight, uLight);
  rgb += gRgb * inside;
  alpha += gA * inside;

  // ground shadow on light pages
  vec2 sq = (p - vec2(0.0, -R * 1.22)) / vec2(R * 0.82, R * 0.12);
  float shadow = exp(-dot(sq, sq) * 0.9) * uLight * (0.14 - 0.05 * uDim);
  vec3 shCol = vec3(0.16, 0.2, 0.34);
  float sa = shadow * inside;
  rgb = rgb + shCol * sa * (1.0 - alpha);
  alpha = alpha + sa * (1.0 - alpha);

  // ---------- ripples & shockwave ----------
  float ringSum = 0.0;
  for (int i = 0; i < 4; i++) {
    float age = uRip[i];
    if (age >= 0.0 && age < 3.2) {
      float rr = Rw * (1.015 + age * 0.62 + (1.0 - exp(-age * 2.0)) * 0.12);
      float wdt = R * (0.012 + age * 0.03);
      float k = exp(-pow((d - rr) / wdt, 2.0)) * exp(-age * 1.45);
      ringSum += k;
    }
  }
  if (uBurst < 3.4) {
    for (int i = 0; i < 2; i++) {
      float age = uBurst - float(i) * 0.16;
      if (age >= 0.0) {
        float rr = Rw * (1.0 + age * 1.15);
        float wdt = R * (0.02 + age * 0.05);
        ringSum += exp(-pow((d - rr) / wdt, 2.0)) * exp(-age * 1.15) * 1.25;
      }
    }
  }
  float ringMask = smoothstep(Rw * 0.995, Rw * 1.02, d);
  ringSum *= ringMask * (1.0 - 0.6 * uDim);
  vec3 ringDark = mix(col, vec3(1.0), 0.35) * ringSum * 0.5;
  float ringADark = ringSum * 0.3;
  vec3 ringLight = col * 0.8 * ringSum * 0.42;
  float ringALight = ringSum * 0.42;
  rgb += mix(ringDark, ringLight, uLight);
  alpha += mix(ringADark, ringALight, uLight);

  // dim: error state is low and quiet
  float lum = luma(rgb);
  rgb = mix(rgb, vec3(lum) * 0.85, 0.25 * uDim);
  rgb = mix(rgb * (1.0 - 0.38 * uDim), mix(rgb, vec3(alpha), 0.16 * uDim), uLight);

  // dither against banding
  float dn = (hash(gl_FragCoord.xy + fract(uPhase)) - 0.5) / 255.0;
  alpha = clamp(alpha, 0.0, 1.0);
  rgb = clamp(rgb + dn * alpha, 0.0, 1.0);
  gl_FragColor = vec4(rgb, alpha);
}
`;

/* ---------------- helpers ---------------- */

type Vec3 = [number, number, number];
const FALLBACK: Vec3 = [0.36, 0.36, 0.94];
/** --good is a pure green that glows like neon at this size; the sync screen uses a soft emerald instead. */
export const SUCCESS_TONE = "color-mix(in srgb, var(--good) 30%, #2f9d7e)";
const TERMINAL_TOKEN: Partial<Record<SyncVisualState, string>> = {
  success: SUCCESS_TONE,
  warning: "var(--warn)",
  error: "var(--crit)",
};

function parseColor(s: string): Vec3 | null {
  const nums = s.match(/-?\d*\.?\d+(?:e-?\d+)?/g);
  if (!nums || nums.length < 3) return null;
  const v = nums.slice(0, 3).map(Number);
  const scale = /^\s*color\(/i.test(s) ? 1 : 1 / 255;
  return [v[0] * scale, v[1] * scale, v[2] * scale].map((x) => Math.min(1, Math.max(0, x))) as Vec3;
}

interface Profile { energy: number; speed: number; dim: number; size: number; fillW: number; hue: number }
function profile(state: SyncVisualState, progress: number): Profile {
  const p = Math.min(1, Math.max(0, progress));
  switch (state) {
    case "running": return { energy: 0.42 + 0.58 * p, speed: 0.8 + 0.9 * p, dim: 0, size: 1, fillW: 1, hue: 1 };
    case "success": return { energy: 0.28, speed: 0.34, dim: 0, size: 1, fillW: 0, hue: 0.25 };
    case "warning": return { energy: 0.1, speed: 0.2, dim: 0, size: 1, fillW: 0, hue: 0.12 };
    case "error": return { energy: 0.04, speed: 0.12, dim: 1, size: 0.94, fillW: 0, hue: 0.2 };
    default: return { energy: 0.2, speed: 0.42, dim: 0, size: 1, fillW: 0, hue: 1 };
  }
}

const FRAME_MS = 1000 / 60;
// Reduced motion, or Windows High Contrast / forced colours, where a glowing decoration only gets in the way.
const reducedQuery = () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)") : null);

/* ---------------- component ---------------- */

export function SyncOrb({ state, color, pulse, progress, className }: SyncOrbProps): ReactElement {
  const rootRef = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(() => reducedQuery()?.matches ?? false);
  const [failed, setFailed] = useState(false);
  const renderer: "webgl" | "still" = reduced || failed ? "still" : "webgl";

  // latest props, read by the render loop without restarting it
  const live = useRef({ state, color, pulse, progress });
  useLayoutEffect(() => {
    live.current = { state, color, pulse, progress };
  });

  useEffect(() => {
    const mq = reducedQuery();
    if (!mq) return;
    const on = () => setReduced(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  useEffect(() => {
    if (renderer !== "webgl") return;
    const root = rootRef.current;
    if (!root) return;

    const canvas = document.createElement("canvas");
    canvas.className = "sync-orb-canvas";
    // failIfMajorPerformanceCaveat: no context on software rendering (GPU acceleration off, remote desktop,
    // VMs, blocked drivers), where this shader keeps several CPU cores busy; the still orb is used instead.
    // low-power: stay on the integrated GPU of a dual-GPU laptop instead of waking the discrete one.
    const gl = canvas.getContext("webgl", {
      alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
      failIfMajorPerformanceCaveat: true, powerPreference: "low-power",
    });
    if (!gl) {
      setFailed(true);
      return;
    }
    // A browser that fell back to software rendering after a GPU process crash can stop reporting the
    // performance caveat. Check the renderer's name too (Firefox reports a generic name, which passes).
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const rendererName = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
    if (/swiftshader|llvmpipe|softpipe|software|basic render/i.test(rendererName)) {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      setFailed(true);
      return;
    }

    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return gl.getShaderParameter(sh, gl.COMPILE_STATUS) ? sh : null;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG);
    const prog = gl.createProgram();
    let ok = !!(vs && fs && prog);
    if (ok && prog && vs && fs) {
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      ok = !!gl.getProgramParameter(prog, gl.LINK_STATUS);
    }
    const buf = gl.createBuffer();
    const cleanupGl = () => {
      if (prog) gl.deleteProgram(prog);
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (buf) gl.deleteBuffer(buf);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
    if (!ok || !prog || !buf) {
      cleanupGl();
      setFailed(true);
      return;
    }

    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);

    const U = (n: string) => gl.getUniformLocation(prog, n);
    const uni = {
      res: U("uRes"), phase: U("uPhase"), energy: U("uEnergy"), light: U("uLight"), dim: U("uDim"),
      burst: U("uBurst"), fill: U("uFill"), fillW: U("uFillW"), size: U("uSize"), hue: U("uHue"), col: U("uCol"),
      ptr: U("uPtr"), rip: U("uRip"),
    };

    // colour probe: lets the browser resolve var(), color-mix() and friends
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none";
    root.appendChild(probe);
    root.insertBefore(canvas, root.firstChild);

    const resolveColor = (css: string): Vec3 => {
      probe.style.color = "";
      probe.style.color = css;
      return parseColor(getComputedStyle(probe).color) ?? FALLBACK;
    };
    const isLight = () => {
      const cs = getComputedStyle(document.documentElement).colorScheme;
      if (cs.includes("dark") && !cs.includes("light")) return 0;
      if (cs === "light") return 1;
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? 0 : 1;
    };

    // ----- animated state -----
    const start0 = live.current;
    const prof0 = profile(start0.state, start0.progress);
    const cur = {
      energy: prof0.energy, speed: prof0.speed, dim: prof0.dim, size: prof0.size, fillW: prof0.fillW, hue: prof0.hue,
      fill: start0.progress, light: isLight(), phase: Math.random() * 50,
      col: resolveColor(TERMINAL_TOKEN[start0.state] ?? start0.color) as Vec3,
      px: 0, py: 0,
    };
    let colTarget: Vec3 = [...cur.col];
    let lightTarget = cur.light;
    let ptrTx = 0, ptrTy = 0;
    let lastState = start0.state;
    let lastPulse = start0.pulse;
    let lastColor = start0.color;
    let clock = 0;
    let burstAt = start0.state === "success" ? 0 : -100; // opening on a finished state plays the burst once
    const ripAt = [-100, -100, -100, -100];
    let ripNext = 0;
    let quality = 1;
    let slowFor = 0;
    let frames = 0;
    let ema = 0.016;
    let raf = 0;
    let last = 0;
    let nextDue = 0;
    let dead = false;
    const rip = new Float32Array(4);

    const refreshTargets = () => {
      const l = live.current;
      colTarget = resolveColor(TERMINAL_TOKEN[l.state] ?? l.color);
      lightTarget = isLight();
    };

    const resize = () => {
      const rect = root.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5) * quality;
      const w = Math.max(2, Math.round(rect.width * dpr));
      const h = Math.max(2, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      root.dataset.quality = quality.toFixed(2);
    };

    const draw = (dt: number) => {
      const l = live.current;
      const tgt = profile(l.state, l.progress);
      const ease = (rate: number) => 1 - Math.exp(-dt * rate);

      if (l.state !== lastState) {
        if (l.state === "success") burstAt = clock;
        lastState = l.state;
        refreshTargets();
      }
      if (l.color !== lastColor) {
        lastColor = l.color;
        refreshTargets();
      }
      // After the burst a finished sync settles, so the orb stops competing with the results.
      if (l.state === "success") tgt.dim = 0.45 * Math.min(1, Math.max(0, (clock - burstAt - 0.7) / 1.4));
      if (l.pulse > lastPulse) {
        ripAt[ripNext] = clock;
        ripNext = (ripNext + 1) % 4;
      }
      lastPulse = l.pulse;

      cur.energy += (tgt.energy - cur.energy) * ease(2.4);
      cur.speed += (tgt.speed - cur.speed) * ease(2.2);
      cur.dim += (tgt.dim - cur.dim) * ease(2.2);
      cur.size += (tgt.size - cur.size) * ease(2.2);
      cur.fillW += (tgt.fillW - cur.fillW) * ease(3);
      cur.hue += (tgt.hue - cur.hue) * ease(2.5);
      cur.fill += (Math.min(1, Math.max(0, l.progress)) - cur.fill) * ease(3);
      cur.light += (lightTarget - cur.light) * ease(4);
      for (let i = 0; i < 3; i++) cur.col[i] += (colTarget[i] - cur.col[i]) * ease(3.2);
      const lean = l.state === "standby" ? 1 : 0.35;
      cur.px += (ptrTx * lean - cur.px) * ease(2.6);
      cur.py += (ptrTy * lean - cur.py) * ease(2.6);
      cur.phase += dt * cur.speed;

      for (let i = 0; i < 4; i++) rip[i] = clock - ripAt[i] > 3.2 ? -1 : clock - ripAt[i];

      gl.uniform2f(uni.res, canvas.width, canvas.height);
      gl.uniform1f(uni.phase, cur.phase);
      gl.uniform1f(uni.energy, cur.energy);
      gl.uniform1f(uni.light, cur.light);
      gl.uniform1f(uni.dim, cur.dim);
      gl.uniform1f(uni.burst, Math.min(99, clock - burstAt));
      gl.uniform1f(uni.fill, cur.fill);
      gl.uniform1f(uni.fillW, cur.fillW);
      gl.uniform1f(uni.size, cur.size);
      gl.uniform1f(uni.hue, cur.hue);
      gl.uniform3f(uni.col, cur.col[0], cur.col[1], cur.col[2]);
      gl.uniform2f(uni.ptr, cur.px, cur.py);
      gl.uniform4f(uni.rip, rip[0], rip[1], rip[2], rip[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    const frame = (t: number) => {
      raf = 0;
      if (dead) return;
      // cap at 60 fps: a 120 Hz display draws every other frame. The slack keeps a 60 Hz
      // display from ever skipping one, and animation time follows the real elapsed time.
      if (t < nextDue - 4) {
        raf = requestAnimationFrame(frame);
        return;
      }
      nextDue = nextDue && t - nextDue < 34 ? nextDue + FRAME_MS : t + FRAME_MS;
      const dt = last ? Math.min(0.05, (t - last) / 1000) : 0.016;
      last = t;
      clock += dt;
      draw(dt);
      if (!root.dataset.ready) {
        root.dataset.ready = "1";
        canvas.classList.add("is-ready");
      }
      // lower the resolution if frames stay slow
      frames++;
      ema += (dt - ema) * 0.1;
      if (frames > 45 && ema > 0.034) {
        slowFor += dt;
        if (quality > 0.5 && slowFor > 1.2) {
          quality = Math.max(0.5, quality * 0.8);
          slowFor = 0;
          resize();
        } else if (quality <= 0.5 && slowFor > 3) {
          // still under 30 fps at the lowest resolution (a weak or busy GPU): the still orb looks better
          // than a stuttering one and frees the GPU.
          setFailed(true);
          return;
        }
      } else {
        slowFor = 0;
      }
      raf = requestAnimationFrame(frame);
    };
    let onScreen = true;
    const play = () => {
      if (!raf && !dead && !document.hidden && onScreen) {
        last = 0;
        nextDue = 0;
        raf = requestAnimationFrame(frame);
      }
    };

    // ----- listeners -----
    const onPointer = (e: PointerEvent) => {
      const r = root.getBoundingClientRect();
      const s = Math.max(1, Math.min(r.width, r.height) * 0.9);
      ptrTx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / s));
      ptrTy = Math.max(-1, Math.min(1, -(e.clientY - (r.top + r.height / 2)) / s));
    };
    const pause = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
    const onVisibility = () => (document.hidden ? pause() : play());
    // Stop drawing while the orb is scrolled out of view (the phone layout scrolls it away).
    const io = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      if (onScreen) play();
      else pause();
    });
    io.observe(root);
    const onLost = (e: Event) => {
      e.preventDefault();
      setFailed(true);
    };
    const ro = new ResizeObserver(() => {
      resize();
      if (document.hidden || !raf) draw(0);
    });
    ro.observe(root);
    const darkMq = window.matchMedia("(prefers-color-scheme: dark)");
    const mo = new MutationObserver(refreshTargets);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    darkMq.addEventListener("change", refreshTargets);
    window.addEventListener("pointermove", onPointer, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    canvas.addEventListener("webglcontextlost", onLost);

    resize();
    play();

    return () => {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      mo.disconnect();
      darkMq.removeEventListener("change", refreshTargets);
      window.removeEventListener("pointermove", onPointer);
      document.removeEventListener("visibilitychange", onVisibility);
      canvas.removeEventListener("webglcontextlost", onLost);
      cleanupGl();
      canvas.remove();
      probe.remove();
      delete root.dataset.ready;
      delete root.dataset.quality;
    };
  }, [renderer]);

  const style = { "--orb": TERMINAL_TOKEN[state] ?? color } as CSSProperties;
  return (
    <div
      ref={rootRef}
      className={`sync-orb-stage${className ? ` ${className}` : ""}`}
      data-renderer={renderer}
      data-state={state}
      aria-hidden="true"
      style={style}
    >
      {renderer === "still" && (
        <div className="sync-orb-still">
          <i className="sync-orb-still-glow" />
          <i className="sync-orb-still-body" />
        </div>
      )}
    </div>
  );
}
