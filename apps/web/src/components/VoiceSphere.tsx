"use client";

/**
 * VoiceSphere — a sci-fi artifact suspended in deep 3D space.
 *
 * Layers (inner → outer):
 *   A. SoulCore     — tiny additive emissive bulb (the "heart").
 *   B. FacetedShell — flat-shaded icosahedron with FBM displacement +
 *                     fresnel iridescence. Per-state palette. THE ORB.
 *   C. GeodesicCage — LineSegments edges, pulled out, counter-rotating.
 *   D. Aura         — fresnel-only backside additive halo (no ring).
 *   E. SparkRing    — orbiting Points band; sells depth + motion.
 *
 * Background:
 *   - Inside-out gradient sphere (radial nebula).
 *   - Drei <Stars> for parallax dust.
 *   - 5 bokeh light orbs in deep Z, caught by Bloom.
 *   - Subtle camera dolly for parallax.
 */
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Stars } from "@react-three/drei";
import { EffectComposer, Bloom } from "@react-three/postprocessing";
import { useMemo, useRef } from "react";
import type { MutableRefObject } from "react";
import * as THREE from "three";
import { useAgentSession } from "@/lib/use-agent-session";

/* ─────────────────────────── shared GLSL ─────────────────────────── */

const NOISE_GLSL = /* glsl */ `
  vec3 mod289(vec3 x){return x - floor(x * (1.0/289.0)) * 289.0;}
  vec4 mod289(vec4 x){return x - floor(x * (1.0/289.0)) * 289.0;}
  vec4 permute(vec4 x){return mod289(((x*34.0)+1.0)*x);}
  vec4 taylorInvSqrt(vec4 r){return 1.79284291400159 - 0.85373472095314 * r;}
  float snoise(vec3 v){
    const vec2 C = vec2(1.0/6.0, 1.0/3.0);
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
    i = mod289(i);
    vec4 p = permute(permute(permute(
              i.z + vec4(0.0, i1.z, i2.z, 1.0))
            + i.y + vec4(0.0, i1.y, i2.y, 1.0))
            + i.x + vec4(0.0, i1.x, i2.x, 1.0));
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
    vec4 s0 = floor(b0)*2.0 + 1.0;
    vec4 s1 = floor(b1)*2.0 + 1.0;
    vec4 sh = -step(h, vec4(0.0));
    vec4 a0 = b0.xzyw + s0.xzyw*sh.xxyy;
    vec4 a1 = b1.xzyw + s1.xzyw*sh.zzww;
    vec3 p0 = vec3(a0.xy, h.x);
    vec3 p1 = vec3(a0.zw, h.y);
    vec3 p2 = vec3(a1.xy, h.z);
    vec3 p3 = vec3(a1.zw, h.w);
    vec4 norm = taylorInvSqrt(vec4(dot(p0,p0), dot(p1,p1), dot(p2,p2), dot(p3,p3)));
    p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
    vec4 m = max(0.6 - vec4(dot(x0,x0), dot(x1,x1), dot(x2,x2), dot(x3,x3)), 0.0);
    m = m * m;
    return 42.0 * dot(m*m, vec4(dot(p0,x0), dot(p1,x1), dot(p2,x2), dot(p3,x3)));
  }
`;

/* ─────────────────────────── B. FACETED SHELL ─────────────────────────── */

const SHELL_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uUserAmp;
  uniform float uAiAmp;
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying vec3 vViewDir;
  varying float vDisp;

  ${NOISE_GLSL}

  void main() {
    float t = uTime * 0.35;
    float n1 = snoise(normal * 1.2 + vec3(t * 0.6));
    float n2 = snoise(normal * 2.7 + vec3(t * 1.0 + 13.0));
    float n3 = snoise(normal * 5.4 + vec3(t * 1.3 + 71.0));
    float fbm = n1 * 0.55 + n2 * 0.30 + n3 * 0.15;

    float userN = snoise(normal * 3.4 + vec3(uTime * 1.6));
    float aiN   = snoise(normal * 1.5 + vec3(uTime * 0.65 + 41.0));

    float disp =
        fbm   * 0.085
      + userN * uUserAmp * 0.45
      + aiN   * uAiAmp   * 0.35;

    vDisp = disp;
    vec3 displaced = position + normal * disp;
    vec4 mvPos = modelViewMatrix * vec4(displaced, 1.0);

    vNormal   = normalize(normalMatrix * normal);
    vWorldPos = displaced;
    vViewDir  = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const SHELL_FRAG = /* glsl */ `
  uniform float uTime;
  uniform vec3  uColCore;
  uniform vec3  uColRim;
  uniform vec3  uColAccent;
  uniform float uIridescence;
  uniform float uHueShift;
  uniform float uErrorMix;
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying vec3 vViewDir;
  varying float vDisp;

  // Flat normals from screen-space derivatives → crystalline facets
  vec3 flatNormal(vec3 p){
    vec3 dx = dFdx(p);
    vec3 dy = dFdy(p);
    return normalize(cross(dx, dy));
  }

  vec3 hsv2rgb(vec3 c){
    vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0);
    vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
    return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
  }

  void main() {
    vec3 N = flatNormal(vWorldPos);
    vec3 V = normalize(vViewDir);
    float NdotV = max(dot(N, V), 0.0);
    float fres = pow(1.0 - NdotV, 2.6);

    // Body: deep gradient between core and rim, modulated by displacement
    float n = vDisp * 0.5 + 0.5;
    vec3 body = mix(uColCore, uColRim, smoothstep(0.0, 1.0, n * 0.7 + fres * 0.5));

    // Split-complementary accent on opposite rim
    float backRim = pow(1.0 - max(dot(N, normalize(V + vec3(0.6, 0.2, 0.0))), 0.0), 3.0);
    body = mix(body, uColAccent, backRim * 0.55);

    // Iridescent / prismatic rim — animated hue for "thinking"
    float h = uHueShift + uTime * 0.15 + fres * 0.6 + vWorldPos.y * 0.1;
    vec3 iri = hsv2rgb(vec3(fract(h), 0.85, 1.0));
    vec3 col = body + iri * fres * (0.35 + 0.55 * uIridescence);

    // Faint facet shading
    float facetShade = 0.55 + 0.45 * NdotV;
    col *= facetShade;

    // Error wash
    col = mix(col, vec3(0.55, 0.04, 0.05), uErrorMix * 0.75);

    // Soft tonemap
    col = col / (1.0 + col * 0.55);
    gl_FragColor = vec4(col, 1.0);
  }
`;

/* ─────────────────────────── D. AURA ─────────────────────────── */

const AURA_VERT = /* glsl */ `
  varying vec3 vN;
  varying vec3 vView;
  void main(){
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vN = normalize(normalMatrix * normal);
    vView = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

const AURA_FRAG = /* glsl */ `
  uniform vec3  uTint;
  uniform float uPulse;
  varying vec3 vN;
  varying vec3 vView;
  void main(){
    float fres = pow(1.0 - max(dot(normalize(vN), normalize(vView)), 0.0), 1.6);
    float rim = 1.0 - fres;
    rim = pow(rim, 2.2);
    float a = rim * (0.18 + uPulse * 0.35);
    vec3 col = uTint * (0.4 + rim * 1.2);
    gl_FragColor = vec4(col, a);
  }
`;

/* ─────────────────────────── Background gradient sphere ─────────────────────────── */

const BG_VERT = /* glsl */ `
  varying vec3 vWorldPos;
  varying vec3 vNormal;
  void main(){
    vWorldPos = position;
    vNormal = normal;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const BG_FRAG = /* glsl */ `
  uniform float uTime;
  varying vec3 vWorldPos;
  varying vec3 vNormal;
  ${NOISE_GLSL}
  void main(){
    vec3 dir = normalize(vWorldPos);
    float band = 1.0 - abs(dir.y);
    band = pow(band, 1.6);

    float n = snoise(dir * 1.6 + vec3(uTime * 0.02));
    float nebula = smoothstep(-0.2, 0.7, n) * 0.25;

    float r = length(dir.xy);
    float vig = smoothstep(0.0, 1.4, r);

    vec3 deep   = vec3(0.016, 0.010, 0.045);
    vec3 horizon= vec3(0.040, 0.022, 0.110);
    vec3 nebTint= vec3(0.12, 0.04, 0.22);

    vec3 col = mix(deep, horizon, band);
    col += nebTint * nebula * band;
    col *= 1.0 - vig * 0.25;

    gl_FragColor = vec4(col, 1.0);
  }
`;

/* ─────────────────────────── E. SPARK RING ─────────────────────────── */

const SPARK_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  attribute float aSeed;
  attribute float aRadius;
  varying float vAlpha;
  void main(){
    float ang = uTime * (0.05 + aSeed * 0.04) + aSeed * 6.2831;
    float c = cos(ang);
    float s = sin(ang);
    vec3 p = vec3(
      position.x * c - position.z * s,
      position.y + sin(uTime * 0.3 + aSeed * 5.0) * 0.04,
      position.x * s + position.z * c
    );
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float twinkle = 0.5 + 0.5 * sin(uTime * (1.5 + aSeed * 3.0) + aSeed * 12.0);
    vAlpha = (0.35 + 0.65 * twinkle) * (0.6 + uPulse * 0.6);
    float size = (1.4 + aSeed * 2.5) * (1.0 + uPulse * 1.2);
    gl_PointSize = size * (300.0 / -mv.z);
  }
`;

const SPARK_FRAG = /* glsl */ `
  uniform vec3 uTint;
  varying float vAlpha;
  void main(){
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    float a = smoothstep(0.5, 0.0, d);
    a = pow(a, 1.8) * vAlpha;
    gl_FragColor = vec4(uTint, a);
  }
`;

/* ─────────────────────────── state → palette ─────────────────────────── */

type Palette = {
  core: THREE.Color;
  rim: THREE.Color;
  accent: THREE.Color;
  aura: THREE.Color;
  spark: THREE.Color;
  iri: number;
  hue: number;
};

const PALETTES = {
  idle: {
    core:   new THREE.Color(0.018, 0.010, 0.060),
    rim:    new THREE.Color(0.20,  0.10,  0.50),
    accent: new THREE.Color(0.38,  0.14,  0.65),
    aura:   new THREE.Color(0.22,  0.12,  0.55),
    spark:  new THREE.Color(0.50,  0.38,  0.90),
    iri: 0.08,
    hue: 0.75,
  },
  // User speaking — cool lavender / blue-violet (brighter, lighter)
  listening: {
    core:   new THREE.Color(0.04,  0.02,  0.20),
    rim:    new THREE.Color(0.55,  0.35,  1.00),
    accent: new THREE.Color(0.70,  0.55,  1.00),
    aura:   new THREE.Color(0.50,  0.38,  0.95),
    spark:  new THREE.Color(0.75,  0.65,  1.00),
    iri: 0.30,
    hue: 0.72,
  },
  // Thinking — deep pulsing violet/orchid (iridescent rainbow shift)
  thinking: {
    core:   new THREE.Color(0.05,  0.02,  0.22),
    rim:    new THREE.Color(0.55,  0.22,  0.90),
    accent: new THREE.Color(0.88,  0.30,  0.95),
    aura:   new THREE.Color(0.55,  0.28,  0.92),
    spark:  new THREE.Color(0.85,  0.60,  1.00),
    iri: 1.00,
    hue: 0.0,
  },
  // Agent speaking — warm magenta-violet (deeper, richer than listening)
  speaking: {
    core:   new THREE.Color(0.12,  0.02,  0.18),
    rim:    new THREE.Color(0.82,  0.18,  0.95),
    accent: new THREE.Color(0.95,  0.35,  0.85),
    aura:   new THREE.Color(0.72,  0.15,  0.85),
    spark:  new THREE.Color(1.00,  0.55,  0.95),
    iri: 0.40,
    hue: 0.82,
  },
  error: {
    core:   new THREE.Color(0.10,  0.0,   0.06),
    rim:    new THREE.Color(0.60,  0.04,  0.22),
    accent: new THREE.Color(0.75,  0.10,  0.35),
    aura:   new THREE.Color(0.65,  0.06,  0.20),
    spark:  new THREE.Color(0.90,  0.25,  0.40),
    iri: 0.05,
    hue: 0.92,
  },
} satisfies Record<string, Palette>;

function paletteFor(state: string): Palette {
  switch (state) {
    case "listening":
    case "user_speaking":
    case "end_of_turn_pending":
      return PALETTES.listening;
    case "thinking":
      return PALETTES.thinking;
    case "speaking":
      return PALETTES.speaking;
    case "interrupted":
    case "error":
      return PALETTES.error;
    case "connecting":
    case "idle":
    default:
      return PALETTES.idle;
  }
}

/* ─────────────────────────── Driver ─────────────────────────── */

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

type Refs = {
  shellMat: MutableRefObject<THREE.ShaderMaterial | null>;
  auraMat: MutableRefObject<THREE.ShaderMaterial | null>;
  sparkMat: MutableRefObject<THREE.ShaderMaterial | null>;
  bgMat: MutableRefObject<THREE.ShaderMaterial | null>;
  cage: MutableRefObject<THREE.LineSegments | null>;
  shell: MutableRefObject<THREE.Mesh | null>;
  soul: MutableRefObject<THREE.Mesh | null>;
  soulMat: MutableRefObject<THREE.MeshBasicMaterial | null>;
};

function Driver(refs: Refs) {
  const userAmpS = useRef(0);
  const aiAmpS = useRef(0);
  const errorS = useRef(0);
  const iriS = useRef(0);
  const hueS = useRef(0.72);
  const colCore = useRef(new THREE.Color());
  const colRim = useRef(new THREE.Color());
  const colAcc = useRef(new THREE.Color());
  const colAura = useRef(new THREE.Color());
  const colSpark = useRef(new THREE.Color());

  const { camera } = useThree();
  const t0 = useRef(0);

  useFrame((_, dt) => {
    const s = useAgentSession.getState();
    const isError = s.state === "interrupted" || s.state === "error";
    const isThinking = s.state === "thinking";
    const pal = paletteFor(s.state);

    userAmpS.current = lerp(userAmpS.current, s.userAmp, Math.min(1, dt * 8));
    aiAmpS.current   = lerp(aiAmpS.current,   s.aiAmp,   Math.min(1, dt * 5));
    errorS.current   = lerp(errorS.current,   isError ? 1 : 0, Math.min(1, dt * 4));
    iriS.current     = lerp(iriS.current,     pal.iri,  Math.min(1, dt * 2.0));

    if (isThinking) {
      hueS.current = (hueS.current + dt * 0.12) % 1.0;
    } else {
      let target = pal.hue;
      const diff = target - hueS.current;
      if (diff > 0.5) target -= 1.0;
      if (diff < -0.5) target += 1.0;
      hueS.current = (hueS.current + (target - hueS.current) * Math.min(1, dt * 1.5) + 1.0) % 1.0;
    }

    colCore.current.lerp(pal.core, Math.min(1, dt * 2.0));
    colRim.current.lerp(pal.rim,   Math.min(1, dt * 2.0));
    colAcc.current.lerp(pal.accent, Math.min(1, dt * 2.0));
    colAura.current.lerp(pal.aura, Math.min(1, dt * 2.0));
    colSpark.current.lerp(pal.spark, Math.min(1, dt * 2.0));

    t0.current += dt;
    const pulse = Math.max(userAmpS.current, aiAmpS.current);

    if (refs.shellMat.current) {
      const u = refs.shellMat.current.uniforms as Record<string, { value: unknown }>;
      (u.uTime!.value as number) = ((u.uTime!.value as number) ?? 0) + dt;
      u.uUserAmp!.value = userAmpS.current;
      u.uAiAmp!.value = aiAmpS.current;
      (u.uColCore!.value as THREE.Color).copy(colCore.current);
      (u.uColRim!.value as THREE.Color).copy(colRim.current);
      (u.uColAccent!.value as THREE.Color).copy(colAcc.current);
      u.uIridescence!.value = iriS.current;
      u.uHueShift!.value = hueS.current;
      u.uErrorMix!.value = errorS.current;
    }

    if (refs.auraMat.current) {
      const u = refs.auraMat.current.uniforms as Record<string, { value: unknown }>;
      u.uPulse!.value = pulse;
      (u.uTint!.value as THREE.Color).copy(colAura.current);
    }

    if (refs.sparkMat.current) {
      const u = refs.sparkMat.current.uniforms as Record<string, { value: unknown }>;
      (u.uTime!.value as number) = ((u.uTime!.value as number) ?? 0) + dt;
      u.uPulse!.value = pulse;
      (u.uTint!.value as THREE.Color).copy(colSpark.current);
    }

    if (refs.bgMat.current) {
      const u = refs.bgMat.current.uniforms as Record<string, { value: unknown }>;
      (u.uTime!.value as number) = ((u.uTime!.value as number) ?? 0) + dt;
    }

    if (refs.cage.current) {
      refs.cage.current.rotation.y -= dt * 0.06;
      refs.cage.current.rotation.x += dt * 0.03;
      refs.cage.current.scale.setScalar(1.28 + pulse * 0.05);
    }

    if (refs.shell.current) {
      refs.shell.current.rotation.y += dt * 0.04;
      refs.shell.current.rotation.x += dt * 0.015;
    }

    if (refs.soul.current) {
      refs.soul.current.scale.setScalar(0.32 + pulse * 0.18);
    }
    if (refs.soulMat.current) {
      refs.soulMat.current.opacity = 0.55 + pulse * 0.4;
      refs.soulMat.current.color.copy(colRim.current);
    }

    const t = t0.current;
    const baseZ = 3.6;
    camera.position.x = Math.sin(t * 0.18) * 0.18;
    camera.position.y = Math.cos(t * 0.14) * 0.10;
    camera.position.z = baseZ + Math.sin(t * 0.22) * 0.12;
    camera.lookAt(0, 0, 0);
  });

  return null;
}

/* ─────────────────────────── Geometry helpers ─────────────────────────── */

function useFacetedGeometry() {
  return useMemo(() => {
    const g = new THREE.IcosahedronGeometry(1, 2);
    const flat = g.toNonIndexed();
    flat.computeVertexNormals();
    g.dispose();
    return flat;
  }, []);
}

function useCageGeometry() {
  return useMemo(() => {
    const ico = new THREE.IcosahedronGeometry(1, 2);
    const edges = new THREE.EdgesGeometry(ico, 1);
    ico.dispose();
    return edges;
  }, []);
}

function useSparkGeometry() {
  return useMemo(() => {
    const COUNT = 1500;
    const positions = new Float32Array(COUNT * 3);
    const seeds = new Float32Array(COUNT);
    const radii = new Float32Array(COUNT);
    for (let i = 0; i < COUNT; i++) {
      const r = 2.6 + Math.random() * 0.8;
      const theta = Math.random() * Math.PI * 2;
      const yBias = (Math.random() - 0.5) * 0.6;
      const phi = Math.acos(Math.max(-1, Math.min(1, yBias)));
      const sx = r * Math.sin(phi) * Math.cos(theta);
      const sy = r * Math.cos(phi);
      const sz = r * Math.sin(phi) * Math.sin(theta);
      positions[i * 3 + 0] = sx;
      positions[i * 3 + 1] = sy;
      positions[i * 3 + 2] = sz;
      seeds[i] = Math.random();
      radii[i] = r;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    g.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 1));
    g.setAttribute("aRadius", new THREE.BufferAttribute(radii, 1));
    return g;
  }, []);
}

/* ─────────────────────────── main component ─────────────────────────── */

export default function VoiceSphere() {
  const shellMat = useRef<THREE.ShaderMaterial | null>(null);
  const auraMat = useRef<THREE.ShaderMaterial | null>(null);
  const sparkMat = useRef<THREE.ShaderMaterial | null>(null);
  const bgMat = useRef<THREE.ShaderMaterial | null>(null);
  const cage = useRef<THREE.LineSegments | null>(null);
  const shell = useRef<THREE.Mesh | null>(null);
  const soul = useRef<THREE.Mesh | null>(null);
  const soulMat = useRef<THREE.MeshBasicMaterial | null>(null);

  const shellGeo = useFacetedGeometry();
  const cageGeo = useCageGeometry();
  const sparkGeo = useSparkGeometry();

  const shellUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uUserAmp: { value: 0 },
      uAiAmp: { value: 0 },
      uColCore: { value: new THREE.Color() },
      uColRim: { value: new THREE.Color() },
      uColAccent: { value: new THREE.Color() },
      uIridescence: { value: 0 },
      uHueShift: { value: 0.7 },
      uErrorMix: { value: 0 },
    }),
    [],
  );
  const auraUniforms = useMemo(
    () => ({
      uPulse: { value: 0 },
      uTint: { value: new THREE.Color() },
    }),
    [],
  );
  const sparkUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uPulse: { value: 0 },
      uTint: { value: new THREE.Color(1, 1, 1) },
    }),
    [],
  );
  const bgUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
    }),
    [],
  );

  return (
    <Canvas
      camera={{ position: [0, 0, 3.6], fov: 42 }}
      dpr={[1, 2]}
      gl={{ antialias: true, alpha: false, powerPreference: "high-performance" }}
    >
      <color attach="background" args={["#05080f"]} />

      {/* Background gradient sphere — inside-out */}
      <mesh>
        <sphereGeometry args={[50, 32, 32]} />
        <shaderMaterial
          ref={bgMat}
          vertexShader={BG_VERT}
          fragmentShader={BG_FRAG}
          uniforms={bgUniforms}
          side={THREE.BackSide}
          depthWrite={false}
        />
      </mesh>

      {/* Starfield parallax dust */}
      <Stars
        radius={40}
        depth={30}
        count={3000}
        factor={3}
        saturation={0.4}
        fade
        speed={0.4}
      />

      {/* Lights — single off-axis warm rim + cool fill */}
      <ambientLight intensity={0.25} />
      <pointLight position={[3.5, 2.5, 4]} intensity={1.1} color="#ffb27a" />
      <pointLight position={[-4, -2.5, 2]} intensity={0.55} color="#5a7cff" />

      {/* A. Soul core — additive emissive bulb */}
      <mesh ref={soul} scale={0.35}>
        <icosahedronGeometry args={[1, 2]} />
        <meshBasicMaterial
          ref={soulMat}
          color={"#b78cff"}
          transparent
          opacity={0.6}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
        />
      </mesh>

      {/* B. Faceted shell — THE orb */}
      <mesh ref={shell} geometry={shellGeo} scale={0.95}>
        <shaderMaterial
          ref={shellMat}
          vertexShader={SHELL_VERT}
          fragmentShader={SHELL_FRAG}
          uniforms={shellUniforms}
        />
      </mesh>

      {/* C. Geodesic cage — crisp edges, pulled out, counter-rotating */}
      <lineSegments ref={cage} geometry={cageGeo} scale={1.28}>
        <lineBasicMaterial
          color={"#9fb6ff"}
          transparent
          opacity={0.07}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </lineSegments>

      {/* D. Aura — fresnel-only backside additive halo */}
      <mesh scale={1.75}>
        <icosahedronGeometry args={[1, 5]} />
        <shaderMaterial
          ref={auraMat}
          vertexShader={AURA_VERT}
          fragmentShader={AURA_FRAG}
          uniforms={auraUniforms}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
          side={THREE.BackSide}
        />
      </mesh>

      {/* E. Spark ring — orbiting Points */}
      <points geometry={sparkGeo}>
        <shaderMaterial
          ref={sparkMat}
          vertexShader={SPARK_VERT}
          fragmentShader={SPARK_FRAG}
          uniforms={sparkUniforms}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </points>

      <Driver
        shellMat={shellMat}
        auraMat={auraMat}
        sparkMat={sparkMat}
        bgMat={bgMat}
        cage={cage}
        shell={shell}
        soul={soul}
        soulMat={soulMat}
      />

      <EffectComposer>
        <Bloom
          intensity={0.9}
          luminanceThreshold={0.35}
          luminanceSmoothing={0.55}
          mipmapBlur
        />
      </EffectComposer>
    </Canvas>
  );
}
