/**
 * The burning shape in the hero. One clay shape heats up, burns away and reveals a floating
 * 3D screen that plays an app's clip; later the screen shrinks and the shape re-forms.
 * ClayField owns the physics and calls step() and draw(). World units are CSS pixels.
 */
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

export type Spotlight = { slug: string; video: string; poster: string; title: string; note: string; badge: string; badgeColor: string };
type Stage = "idle" | "heat" | "burn" | "screen" | "reform";

const DUR = { heat: 1.2, burn: 2.6, screen: 10, reform: 0.9 };
const FIRST_WAIT = 3.5, NEXT_WAIT = 6, COOLDOWN = 2;
const CYCLE = DUR.heat + DUR.burn + DUR.screen + DUR.reform + NEXT_WAIT;
const MAX = 130; // particles
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (a: number, b: number, v: number) => { const x = clamp01((v - a) / (b - a)); return x * x * (3 - 2 * x); };

const NOISE = /* glsl */ `
float bhash(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float bnoise(vec3 x){ vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(bhash(i), bhash(i + vec3(1,0,0)), f.x), mix(bhash(i + vec3(0,1,0)), bhash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(bhash(i + vec3(0,0,1)), bhash(i + vec3(1,0,1)), f.x), mix(bhash(i + vec3(0,1,1)), bhash(i + vec3(1,1,1)), f.x), f.y), f.z); }
float bfbm(vec3 p){ return 0.55 * bnoise(p) + 0.3 * bnoise(p * 2.1 + 3.7) + 0.15 * bnoise(p * 4.3 + 9.1); }
`;

const FLAME_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv; uniform float uT; uniform float uPower;
${NOISE}
void main(){
  vec2 p = vec2((vUv.x - 0.5) * 3.4, (vUv.y - 0.3) * 4.2);
  float up = max(p.y, 0.0);
  p.x += (bnoise(vec3(p * 1.6 - vec2(0.0, uT * 2.4), uT * 0.4)) - 0.5) * 0.55 * up;
  float d = length(vec2(p.x * (1.0 + up * 0.32), p.y < 0.0 ? p.y * 1.05 : p.y * 0.5));
  float n = bfbm(vec3(p.x * 2.3, p.y * 1.5 - uT * 3.1, uT * 0.6));
  float v = (1.3 - d) + (n - 0.55) * 1.5 - (1.0 - uPower) * 1.3;
  float edge = smoothstep(0.0, 0.08, vUv.x) * smoothstep(1.0, 0.92, vUv.x) * smoothstep(0.0, 0.08, vUv.y) * smoothstep(1.0, 0.8, vUv.y);
  float a = smoothstep(0.02, 0.32, v) * edge * smoothstep(0.0, 0.12, uPower);
  vec3 c = mix(vec3(0.75, 0.06, 0.05), vec3(1.0, 0.38, 0.06), smoothstep(0.1, 0.5, v));
  c = mix(c, vec3(1.0, 0.78, 0.25), smoothstep(0.45, 0.85, v));
  c = mix(c, vec3(1.0, 0.96, 0.8), smoothstep(0.85, 1.25, v));
  gl_FragColor = vec4(c * a, a * 0.85);
}`;

function roundedPlane(w: number, h: number, r: number) {
  const s = new THREE.Shape(), x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r); s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
  const g = new THREE.ShapeGeometry(s, 8), pos = g.attributes.position, uv = g.attributes.uv;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, (pos.getX(i) - x) / w, (pos.getY(i) - y) / h);
  return g;
}

function labelTexture({ title, note, badge, badgeColor }: Spotlight) {
  const c = document.createElement("canvas"); c.width = 1024; c.height = 176;
  const g = c.getContext("2d")!;
  const family = getComputedStyle(document.documentElement).getPropertyValue("--font-display").trim() || "system-ui";
  g.textBaseline = "middle";
  g.fillStyle = badgeColor; g.beginPath(); g.roundRect(28, 46, 136, 84, 42); g.fill();
  g.fillStyle = "#ffffff"; g.textAlign = "center"; g.font = `700 44px ${family}, sans-serif`; g.fillText(badge, 96, 91);
  g.textAlign = "left"; g.font = `700 66px ${family}, sans-serif`; g.fillText(title, 192, 91);
  g.textAlign = "right"; g.fillStyle = "#f8c98f"; g.font = `600 46px ${family}, sans-serif`; g.fillText(note, 996, 92);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; return t;
}

export type BurnFrame = { x: number; y: number; z: number; radius: number; scale: number; hovered: boolean; lookX: number; lookY: number; camZ: number };

/** `phase` (0..1) offsets the first ignition by part of a cycle, so several shapes take turns. */
export function createBurn(scene: THREE.Scene, base: THREE.MeshPhysicalMaterial, spot: Spotlight, phase: number, onTexture: () => void) {
  let stage: Stage = "idle", st = 0, time = 0, wait = FIRST_WAIT + phase * CYCLE, screenW = 240;
  let show = 0, showV = 0, alive = true;

  // clay that chars, cracks and dissolves from the bottom up
  const u = { uBurn: { value: -0.2 }, uHeat: { value: 0 }, uTime: { value: 0 } };
  const clay = base.clone();
  clay.side = THREE.DoubleSide;
  clay.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vObj;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvObj = position;");
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", `#include <common>\nvarying vec3 vObj; uniform float uBurn; uniform float uHeat; uniform float uTime;\n${NOISE}`)
      .replace("#include <color_fragment>", `#include <color_fragment>
        float bn = bfbm(vObj * 2.6) * 0.62 + (vObj.y * 0.5 + 0.5) * 0.38;
        float bd = bn - uBurn;
        if (bd < 0.0) discard;
        float charred = max(1.0 - smoothstep(0.03, 0.26, bd), gl_FrontFacing ? 0.0 : 1.0) * step(-0.1, uBurn);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.2, 0.05, 0.02), uHeat * 0.88);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.03, 0.015, 0.012), charred * 0.94);`)
      .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
        float crack = 1.0 - smoothstep(0.0, 0.085, abs(bfbm(vObj * 3.1 + 11.0) - 0.5));
        float flick = 0.75 + 0.25 * sin(uTime * 13.0 + vObj.x * 6.0);
        totalEmissiveRadiance += vec3(1.0, 0.3, 0.04) * crack * uHeat * 3.2 * flick;
        totalEmissiveRadiance += vec3(1.0, 0.12, 0.02) * uHeat * 0.22;
        float rimGlow = (1.0 - smoothstep(0.0, 0.07, bd)) * step(-0.1, uBurn);
        totalEmissiveRadiance += mix(vec3(1.0, 0.2, 0.02), vec3(1.0, 0.8, 0.35), rimGlow) * rimGlow * 6.0 * flick;`);
  };

  // flame sheet; premultiplied so it reads on both the dark and the light theme
  const premul = { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor } as const;
  const fu = { uT: { value: 0 }, uPower: { value: 0 } };
  const flameGeo = new THREE.PlaneGeometry(1, 1);
  const flameMat = new THREE.ShaderMaterial({ ...premul, uniforms: fu, fragmentShader: FLAME_FRAG, vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }" });
  const flame = new THREE.Mesh(flameGeo, flameMat); flame.visible = false; scene.add(flame);

  // embers and smoke
  const pos = new Float32Array(MAX * 3), look = new Float32Array(MAX * 3); // look: size, life 0..1, smoke?
  const parts = Array.from({ length: MAX }, () => ({ vx: 0, vy: 0, life: 0, span: 1, size: 0 }));
  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3)); pGeo.setAttribute("aLook", new THREE.BufferAttribute(look, 3));
  const pu = { uDpr: { value: 1 } };
  const pMat = new THREE.ShaderMaterial({
    ...premul, depthTest: false, uniforms: pu,
    vertexShader: "attribute vec3 aLook; varying vec3 vLook; uniform float uDpr; void main(){ vLook = aLook; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_PointSize = aLook.x * uDpr; }",
    fragmentShader: /* glsl */ `precision highp float; varying vec3 vLook;
      void main(){ float d = length(gl_PointCoord - 0.5) * 2.0; if (d > 1.0 || vLook.y <= 0.0) discard;
        if (vLook.z > 0.5) { float a = (1.0 - d) * (1.0 - d) * 0.2 * sin(3.14159 * vLook.y); gl_FragColor = vec4(vec3(0.2, 0.17, 0.2) * a, a); }
        else { float core = smoothstep(0.45, 0.0, d), a = (core + 0.45 * (1.0 - d) * (1.0 - d)) * smoothstep(0.0, 0.35, vLook.y);
          vec3 c = mix(vec3(1.0, 0.24, 0.04), vec3(1.0, 0.86, 0.5), core * vLook.y); gl_FragColor = vec4(c * a, a * 0.6); } }`,
  });
  const points = new THREE.Points(pGeo, pMat); points.frustumCulled = false; points.renderOrder = 5; scene.add(points);
  let next = 0, owed = 0;
  const emit = (x: number, y: number, z: number, r: number, smoke: boolean) => {
    const i = next; next = (next + 1) % MAX;
    const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * r;
    pos.set([x + Math.cos(a) * d, y + Math.sin(a) * d * 0.8, z], i * 3);
    Object.assign(parts[i], { vx: Math.cos(a) * 26, vy: smoke ? 46 + Math.random() * 30 : 70 + Math.random() * 130, life: 1, span: smoke ? 2 : 0.9 + Math.random() * 1.1, size: smoke ? r * (0.9 + Math.random() * 0.7) : 5 + Math.random() * 9 });
    look[i * 3 + 2] = smoke ? 1 : 0;
  };

  // the 3D screen (built at width 1)
  const screen = new THREE.Group(); screen.visible = false; scene.add(screen);
  const W = 1, VH = 0.93 * 9 / 16, LH = 0.93 * 176 / 1024, H = VH + LH + 0.07;
  const bodyGeo = new RoundedBoxGeometry(W, H, 0.09, 5, 0.04), viewGeo = roundedPlane(0.93, VH, 0.025), labelGeo = new THREE.PlaneGeometry(0.93, LH);
  const bodyMat = new THREE.MeshPhysicalMaterial({ color: 0x1b1822, roughness: 0.35, clearcoat: 0.8, clearcoatRoughness: 0.25, emissive: 0xff3c08, emissiveIntensity: 0 });
  const label = labelTexture(spot);
  const labelMat = new THREE.MeshBasicMaterial({ map: label, transparent: true, toneMapped: false });
  const viewMat = new THREE.MeshBasicMaterial({ color: 0x1b1822, toneMapped: false });
  const view = new THREE.Mesh(viewGeo, viewMat); view.position.set(0, (H - VH) / 2 - 0.035, 0.047);
  const cap = new THREE.Mesh(labelGeo, labelMat); cap.position.set(0, -(H - LH) / 2 + 0.018, 0.047);
  screen.add(new THREE.Mesh(bodyGeo, bodyMat), view, cap);

  const setMap = (t: THREE.Texture) => { t.colorSpace = THREE.SRGBColorSpace; viewMat.map = t; viewMat.color.set(0xffffff); viewMat.needsUpdate = true; onTexture(); };
  let poster: THREE.Texture | null = null, clip: THREE.VideoTexture | null = null, video: HTMLVideoElement | null = null;
  new THREE.TextureLoader().load(spot.poster, (t) => { if (!alive) { t.dispose(); return; } poster = t; if (!clip) setMap(t); });
  const loadVideo = () => { // fetched only when the shape first ignites
    if (video) return;
    const v = video = document.createElement("video");
    v.muted = true; v.loop = true; v.playsInline = true; v.preload = "auto"; v.src = spot.video;
    v.addEventListener("playing", () => { if (alive && !clip) { clip = new THREE.VideoTexture(v); setMap(clip); } });
  };
  const play = (on: boolean) => { if (!video) return; if (on) { if (video.paused) video.play().catch(() => { /* the poster stays */ }); } else if (!video.paused) video.pause(); };

  const go = (s: Stage) => { stage = s; st = 0; };
  const ignite = () => { if (stage === "idle" && time > 1.5) { loadVideo(); go("heat"); } };

  return {
    clay,
    ignite,
    setSize: (w: number, dpr: number) => { screenW = w; pu.uDpr.value = dpr; },
    get stage() { return stage; },
    /** 0 = clay shape, 1 = screen. Drives the space other shapes leave around it. */
    get reveal() { return clamp01(show); },
    get halfW() { return screenW / 2; },
    get halfH() { return (screenW * H) / 2; },
    /** Skip the fire and show the screen (used when motion is paused). */
    revealNow: () => { if (stage !== "screen") go("screen"); show = 1; showV = 0; for (const p of parts) p.life = 0; play(false); },
    halt: () => play(false),
    step(dt: number, f: BurnFrame) {
      time += dt; st += dt;
      if (stage === "idle") { if (st > wait || (f.hovered && st > COOLDOWN)) ignite(); }
      else if (stage === "heat") { if (st > DUR.heat) go("burn"); }
      else if (stage === "burn") { if (st > DUR.burn) go("screen"); }
      else if (stage === "screen") { loadVideo(); if (f.hovered) st = Math.min(st, DUR.screen - 2.5); if (st > DUR.screen) go("reform"); }
      else if (st > DUR.reform) { go("idle"); wait = NEXT_WAIT; }
      const want = stage === "screen" || (stage === "burn" && st > DUR.burn * 0.5) ? 1 : 0;
      showV += (70 * (want - show) - 11 * showV) * dt; show = Math.max(0, show + showV * dt);
      play(show > 0.05);

      const px = f.x, py = f.y;
      const rate = stage === "heat" ? 14 : stage === "burn" ? 62 * (1 - smooth(0.75, 1, st / DUR.burn)) : 0;
      for (owed += rate * dt; owed >= 1; owed--) emit(px, py, f.z + f.radius, f.radius * 0.95, stage === "burn" && Math.random() < 0.16);
      for (let i = 0; i < MAX; i++) {
        const p = parts[i]; if (p.life <= 0) continue;
        p.life = Math.max(0, p.life - dt / p.span);
        p.vx += Math.sin(time * 5 + i * 1.7) * 90 * dt;
        pos[i * 3] += p.vx * dt; pos[i * 3 + 1] += p.vy * dt;
      }
    },
    draw(mesh: THREE.Mesh, f: BurnFrame) {
      const k = stage === "burn" ? st / DUR.burn : 0;
      u.uTime.value = fu.uT.value = time;
      u.uHeat.value = stage === "heat" ? smooth(0, DUR.heat, st) : stage === "burn" ? 1 : 0;
      u.uBurn.value = stage === "burn" ? -0.05 + k * 1.1 : -0.2;
      // drop the soft clay sheen as it chars, so the glowing cracks stand out
      const soft = 1 - 0.94 * u.uHeat.value;
      clay.sheen = base.sheen * soft; clay.clearcoat = base.clearcoat * soft; clay.envMapIntensity = base.envMapIntensity * (0.25 + 0.75 * soft);
      const back = stage === "reform" ? smooth(0.35, 1, st / DUR.reform) : 1;
      mesh.visible = f.scale > 0.001 && stage !== "screen" && back > 0.001;
      mesh.scale.multiplyScalar(back);
      if (stage === "heat") mesh.position.x += Math.sin(time * 58) * 1.6 * u.uHeat.value;

      const power = stage === "heat" ? 0.62 * smooth(0.35, 1, st / DUR.heat) : stage === "burn" ? (0.62 + 0.38 * smooth(0, 0.3, k)) * (1 - smooth(0.62, 1, k)) : 0;
      fu.uPower.value = power; flame.visible = power > 0.01;
      const r = f.radius * f.scale;
      flame.scale.set(r * 3.7, r * 4.6, 1); flame.position.set(f.x, f.y + r * 0.92, f.z - r * 0.2);

      for (let i = 0; i < MAX; i++) { const p = parts[i]; look[i * 3] = p.size * (look[i * 3 + 2] ? 2.2 - p.life : 0.4 + 0.6 * p.life); look[i * 3 + 1] = p.life; }
      pGeo.attributes.position.needsUpdate = true; pGeo.attributes.aLook.needsUpdate = true;

      screen.visible = show > 0.01;
      // it floats in front of the other shapes; undo the perspective so it stays where the pointer test expects
      const sz = THREE.MathUtils.lerp(f.z + 40, 190, clamp01(show)), fit = (f.camZ - sz) / f.camZ;
      const s = screenW * show * f.scale * fit;
      screen.scale.set(s, s, s);
      screen.position.set(f.x * fit, f.y * fit, sz);
      const turn = 1 - clamp01(show);
      screen.rotation.set(0.05 + f.lookY * 0.16 + Math.sin(time * 0.9) * 0.03, -0.2 + f.lookX * 0.22 + Math.sin(time * 0.7) * 0.07 - turn * 2.4, Math.sin(time * 0.6) * 0.02);
      bodyMat.emissiveIntensity = stage === "burn" ? 0.12 : stage === "screen" ? 0.12 * (1 - smooth(0, 1.2, st)) : 0;
    },
    dispose() {
      alive = false; play(false);
      if (video) { video.removeAttribute("src"); video.load(); }
      scene.remove(flame, points, screen);
      [flameGeo, pGeo, bodyGeo, viewGeo, labelGeo].forEach((g) => g.dispose());
      [clay, flameMat, pMat, bodyMat, labelMat, viewMat].forEach((m) => m.dispose());
      label.dispose(); poster?.dispose(); clip?.dispose();
    },
  };
}
