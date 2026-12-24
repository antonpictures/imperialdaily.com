"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { mouthAt, type MouthSpan } from "@companion/shared/speech/mouth";
import type { WaveOrbMood, WaveOrbState } from "@/lib/waveOrb";

// A character's fitted GNM head (GNM Prediction), drawn inside their orb: the
// 3D mesh from public/<slug>-head/ looks out of the glass, mouths their words
// and wears the call's feelings (brows, blinks, smile). Everything it needs
// lives in public/<slug>-head/; deleting that folder and this file removes it.
// `slug` picks the pack: "alice" -> /alice-head/alice-*, "radius" -> /radius-head/radius-*.

/** Her tracked performance, fitted from the GIF: morph influences (the same
 *  channels as the head's morph targets) plus the head's axis-angle rotation,
 *  one row per frame, looping. Missing file = the procedural face as before. */
interface HeadTrack { fps: number; duration: number; frames: number[][] }

/** How much of the fitted head turn is shown: 0 locks her gaze straight at the
 *  caller (only the live sway stays); 0.15–0.25 is faint life. Left high, the
 *  track's off-axis turns read as scanning past the camera. */
const TRACK_WEIGHT = 0.2;
/** Largest turn the track may add around forward, radians (~5.7°): a deadband
 *  clamp so she stays locked on the viewer instead of drifting into profile. */
const TRACK_MAX_TURN = 0.1;

/** Vertex indices of the under-chin fold in the shared GNM head topology
 *  (every character's fitted pack uses this same template indexing). */
const UNDER_CHIN_RANGES: readonly (readonly [number, number])[] = [
  [1901, 1905], [1908, 1908], [3467, 3502], [3511, 3512], [3519, 3521], [3523, 3533], [3535, 3540],
  [3547, 3547], [3549, 3549], [3562, 3574], [3584, 3585], [3590, 3593], [3612, 3612], [3618, 3619],
  [3626, 3626], [3844, 3845], [3847, 3847], [3849, 3852], [3854, 3858], [3860, 3861], [3871, 3871],
  [3959, 3965], [3971, 3976], [4110, 4111], [4232, 4232], [4250, 4251], [4271, 4274], [4276, 4294],
  [4298, 4298], [4320, 4333], [4336, 4336], [8030, 8031], [9595, 9630], [9639, 9640], [9647, 9649],
  [9651, 9661], [9664, 9668], [9677, 9677], [9690, 9702], [9712, 9713], [9718, 9721], [9740, 9740],
  [9746, 9747], [9754, 9754], [9972, 9973], [9975, 9975], [9977, 9980], [9982, 9986], [9988, 9989],
  [10088, 10093], [10099, 10104], [10238, 10239], [10360, 10360], [10378, 10379], [10399, 10402],
  [10404, 10421], [10448, 10461], [10464, 10464], [12256, 12257], [12340, 12343], [12345, 12346],
  [12369, 12374],
];

/** Sample the loop at time t (seconds), linearly between frames, ping-ponged:
 *  the GIF turns one way, so playing it back and then in reverse loops without
 *  the 3-second snap a jump from the last frame to the first would give. */
function sampleTrack(track: HeadTrack, t: number): number[] {
  const n = track.frames.length;
  const period = track.duration * 2;
  const phase = ((t % period) + period) % period;
  const time = phase < track.duration ? phase : period - phase;
  const ft = time * track.fps;
  const i = Math.min(n - 1, Math.floor(ft)) % n;
  const j = (i + 1) % n;
  const f = ft - Math.floor(ft);
  const a = track.frames[i]!;
  const b = track.frames[j]!;
  return a.map((v, k) => v + ((b[k] ?? v) - v) * f);
}

/** Feelings per mood: the face's resting shape.
 *  smile/browsUp/browDown are morph influences (0..1). */
function moodFace(mood: WaveOrbMood | null) {
  switch (mood) {
    case "warm": return { smile: 0.5, browsUp: 0.15, browDown: 0 };
    case "playful": return { smile: 0.6, browsUp: 0.3, browDown: 0 };
    case "serious": return { smile: 0.05, browsUp: 0, browDown: 0.55 };
    case "curious": return { smile: 0.2, browsUp: 0.65, browDown: 0 };
    case "excited": return { smile: 0.7, browsUp: 0.5, browDown: 0 };
    case "tired": return { smile: 0.1, browsUp: 0, browDown: 0.25 };
    default: return { smile: 0.25, browsUp: 0.1, browDown: 0 };
  }
}

export function AliceHead({
  slug = "alice",
  size,
  phase = "idle",
  mood = null,
  getLevels,
  mouthSpans,
  mouthStart = 0,
  lipSync = false,
  paused = false,
  onFail,
}: {
  /** Pack prefix under public/: <slug>-head/<slug>-head.{bin,json}, <slug>-photo.jpg. */
  slug?: string;
  size: number;
  phase?: WaveOrbState;
  mood?: WaveOrbMood | null;
  getLevels?: () => { mic: number; agent: number };
  mouthSpans?: MouthSpan[];
  mouthStart?: number;
  lipSync?: boolean;
  paused?: boolean;
  /** Called when the mesh or WebGL cannot come up: the orb falls back to the portrait. */
  onFail?: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // The live inputs, read by the render loop without re-running the effect.
  const live = useRef({ getLevels, mouthSpans, mouthStart, lipSync, phase, mood });
  live.current = { getLevels, mouthSpans, mouthStart, lipSync, phase, mood };

  useEffect(() => {
    if (paused) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const DATA = `/${slug}-head`;
    let disposed = false;
    let raf = 0;
    let renderer: THREE.WebGLRenderer | null = null;
    let geometry: THREE.BufferGeometry | null = null;
    let material: THREE.MeshStandardMaterial | null = null;

    const load = async () => {
      const [meta, bin, trackJson] = await Promise.all([
        fetch(`${DATA}/${slug}-head.json`).then((r) => r.json()),
        fetch(`${DATA}/${slug}-head.bin`).then((r) => r.arrayBuffer()),
        fetch(`${DATA}/${slug}-head-track.json`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      if (disposed) return;
      const track: HeadTrack | null = trackJson && Array.isArray(trackJson.frames) && trackJson.frames.length > 1
        && trackJson.fps > 0 && trackJson.duration > 0 ? (trackJson as HeadTrack) : null;
      const { vertexCount: V, triangleCount: T, morphNames, hasColors, hasUV, hasOpenUV, rawMorphs } = meta as { vertexCount: number; triangleCount: number; morphNames: string[]; hasColors?: boolean; hasUV?: boolean; hasOpenUV?: boolean; rawMorphs?: string[] };
      // The binary: float32 positions, uint32 indices, float32 morph deltas, colours.
      let offset = 0;
      const take = (Ctor: typeof Float32Array | typeof Uint32Array, length: number) => {
        const arr = new Ctor(bin, offset, length);
        offset += length * Ctor.BYTES_PER_ELEMENT;
        return arr;
      };
      const positions = take(Float32Array, V * 3) as Float32Array;
      const indices = take(Uint32Array, T * 3) as Uint32Array;
      const morphs = Array.from({ length: morphNames.length }, () => take(Float32Array, V * 3) as Float32Array);
      const colors = hasColors ? take(Float32Array, V * 3) as Float32Array : null;
      const photoUV = hasUV ? take(Float32Array, V * 2) as Float32Array : null;
      // The open-mouth photo's own UVs, for its texture swap while she talks.
      const openUV = hasOpenUV ? take(Float32Array, V * 2) as Float32Array : null;
      // Influence 1 is a visible 2 cm of movement (the raw PCA deltas are tiny).
      // Morphs listed in rawMorphs are kept as fitted: their delta is already
      // real geometry from a photo (mouthOpen's open pose, a smile, raised
      // brows), so influence 1 means exactly what the photo shows. Packs
      // without the field only keep mouthOpen raw, as before.
      const RAW = new Set([...rawMorphs ?? [], "mouthOpen"]);
      for (let mi = 0; mi < morphs.length; mi++) {
        if (RAW.has(morphNames[mi]!)) continue;
        const m = morphs[mi]!;
        let max = 0;
        for (const v of m) max = Math.max(max, Math.abs(v));
        if (max > 0) { const k = 0.02 / max; for (let i = 0; i < m.length; i++) m[i] = (m[i] ?? 0) * k; }
      }

      const width = Math.round(size / 1.18);
      const height = Math.round(size);
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(width, height, false);
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(30, width / height, 0.01, 100);

      geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      // The photo texture uses its own UVs; vertex colours stay as the tint and
      // the fallback for pixels that land outside the photo.
      if (photoUV) geometry.setAttribute("uv", new THREE.BufferAttribute(photoUV, 2));
      if (openUV) geometry.setAttribute("aUvOpen", new THREE.BufferAttribute(openUV, 2));
      if (colors) geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      geometry.morphAttributes.position = morphs.map((m) => new THREE.BufferAttribute(m, 3));
      geometry.morphTargetsRelative = true;
      geometry.computeVertexNormals();
      if (photoUV) {
        // The fitted chin overhangs the neck in a tight fold whose normals
        // point almost straight down — no key/fill light reaches it, so the
        // fold draws a hard bent line under her chin on every character.
        // Tilt those normals forward toward the neck's own normal so the
        // crease catches the same light and shades out softly.
        const nrmAttr = geometry.getAttribute("normal") as THREE.BufferAttribute;
        const nrm = nrmAttr.array as Float32Array;
        for (const [from, to] of UNDER_CHIN_RANGES) {
          for (let i = from; i <= to; i++) {
            const ny0 = nrm[i * 3 + 1]!;
            const down = Math.max(0, Math.min(1, (-ny0 - 0.25) / 0.6));
            if (down <= 0) continue;
            const tx = nrm[i * 3]! * 0.45, ty = -0.12, tz = 0.96;
            const tl = Math.hypot(tx, ty, tz) || 1;
            const nx = nrm[i * 3]! * (1 - down) + (tx / tl) * down;
            const ny = ny0 * (1 - down) + (ty / tl) * down;
            const nz = nrm[i * 3 + 2]! * (1 - down) + (tz / tl) * down;
            const len = Math.hypot(nx, ny, nz) || 1;
            nrm[i * 3] = nx / len; nrm[i * 3 + 1] = ny / len; nrm[i * 3 + 2] = nz / len;
          }
        }
        nrmAttr.needsUpdate = true;
      }
      geometry.computeBoundingBox();
      const box = geometry.boundingBox!;
      const center = box.getCenter(new THREE.Vector3());
      const extent = box.getSize(new THREE.Vector3());
      // Frame the head (the top of the bust), not the neck and shoulders.
      const headBox = new THREE.Box3();
      const pos = geometry.getAttribute("position");
      const yCut = box.max.y - extent.y * 0.32;
      for (let i = 0; i < pos.count; i++) {
        if (pos.getY(i) >= yCut) headBox.expandByPoint(new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
      }
      const focus = headBox.getCenter(new THREE.Vector3()).sub(center);
      const headRadius = headBox.getSize(new THREE.Vector3()).length() / 2;
      // The head hinge: at the top of the neck, just under the jaw — not the
      // bottom of the bust. The neck waist is located from the mesh itself and
      // the pivot sits slightly behind its centre.
      let neckX = 0, neckZ = 0, neckN = 0;
      for (let i = 0; i < pos.count; i++) {
        const f = (pos.getY(i) - box.min.y) / extent.y;
        if (f > 0.28 && f < 0.48) { neckX += pos.getX(i); neckZ += pos.getZ(i); neckN++; }
      }
      if (neckN === 0) neckN = 1;
      neckX /= neckN; neckZ /= neckN;
      const pivot = new THREE.Vector3(neckX, box.min.y + extent.y * 0.47, neckZ - extent.z * 0.04);
      // Head/neck/chest split, per vertex: 0 below the mid-neck (shoulders and
      // chest stay put), 1 above the jaw (the head turns in full), smooth in
      // between. One mesh, but the turn twists the neck instead of swinging
      // the whole bust as a block.
      const headWeight = new Float32Array(pos.count);
      for (let i = 0; i < pos.count; i++) {
        const f = (pos.getY(i) - box.min.y) / extent.y;
        const w = Math.max(0, Math.min(1, (f - 0.4) / 0.16));
        headWeight[i] = w * w * (3 - 2 * w);
      }
      geometry.setAttribute("aHeadWeight", new THREE.BufferAttribute(headWeight, 1));

      // Rotation reaches the vertex shader as a uniform; the material is
      // decorated so every vertex is turned about the hinge by its own weight.
      const headUniforms = {
        uHeadRot: { value: new THREE.Matrix3() },
        uHeadPivot: { value: pivot },
        // The open-mouth photo's texture and how far it is blended in.
        uOpenMap: { value: null as THREE.Texture | null },
        uMouthOpen: { value: 0 },
      };
      const decorate = (mat: THREE.MeshStandardMaterial, withOpen = false) => {
        mat.onBeforeCompile = (shader) => {
          shader.uniforms.uHeadRot = headUniforms.uHeadRot;
          shader.uniforms.uHeadPivot = headUniforms.uHeadPivot;
          let vs = shader.vertexShader
            .replace("#include <common>", "#include <common>\nattribute float aHeadWeight;\nuniform mat3 uHeadRot;\nuniform vec3 uHeadPivot;")
            .replace("#include <morphnormal_vertex>", "#include <morphnormal_vertex>\nobjectNormal = normalize(mix(objectNormal, uHeadRot * objectNormal, aHeadWeight));")
            .replace("#include <morphtarget_vertex>", "#include <morphtarget_vertex>\nvec3 hRel = transformed - uHeadPivot;\ntransformed = uHeadPivot + mix(hRel, uHeadRot * hRel, aHeadWeight);");
          let fs = shader.fragmentShader;
          if (withOpen) {
            // Cross-fade the closed portrait's texture to the open-mouth
            // photo's while the mouth morph opens, so the lips, teeth and
            // chin read as her real open expression instead of stretched skin.
            shader.uniforms.uOpenMap = headUniforms.uOpenMap;
            shader.uniforms.uMouthOpen = headUniforms.uMouthOpen;
            vs = vs
              .replace("#include <common>", "#include <common>\nattribute vec2 aUvOpen;\nvarying vec2 vOpenUv;")
              .replace("#include <beginnormal_vertex>", "vOpenUv = aUvOpen;\n#include <beginnormal_vertex>");
            fs = fs
              .replace("#include <common>", "#include <common>\nuniform sampler2D uOpenMap;\nuniform float uMouthOpen;\nvarying vec2 vOpenUv;")
              .replace("#include <map_fragment>", "#include <map_fragment>\nif ( uMouthOpen > 0.001 ) { diffuseColor.rgb = mix( diffuseColor.rgb, texture2D( uOpenMap, vOpenUv ).rgb, clamp( uMouthOpen, 0.0, 1.0 ) ); }");
          }
          shader.vertexShader = vs;
          shader.fragmentShader = fs;
        };
        mat.customProgramCacheKey = () => (withOpen ? "alice-head-neck-open" : "alice-head-neck");
        return mat;
      };

      // Aim well BELOW the head's centre: the view then centres under her, so
      // she rides high in the oval with her chin clear of the bottom rim.
      const aimY = focus.y - headRadius * 0.9;
      camera.position.set(focus.x, aimY, focus.z + headRadius / Math.tan((30 * Math.PI) / 360) * 1.55);
      camera.lookAt(focus.x, aimY, focus.z);

      const baseMaterial = decorate(new THREE.MeshStandardMaterial({
        color: colors ? 0xffffff : 0xd9a98e,
        vertexColors: !!colors,
        roughness: 0.62,
        metalness: 0,
      }));
      material = baseMaterial;
      const mesh = new THREE.Mesh(geometry, baseMaterial);
      mesh.position.copy(center).multiplyScalar(-1);
      mesh.rotation.order = "YXZ";
      scene.add(mesh);

      // The actual photo as a texture: load the jpg, then build the material
      // once it's ready (the vertex-colour material renders first otherwise).
      const buildMaterial = (texture: THREE.Texture | null, withOpen = false) => {
        // The photo already carries the colour detail; multiplying by vertex
        // colours (sampled from that same photo twice darkens the face.
        material = decorate(new THREE.MeshStandardMaterial({
          color: 0xffffff,
          map: texture,
          vertexColors: !texture && !!colors,
          roughness: 0.62,
          metalness: 0,
        }), withOpen);
        mesh.material = material;
      };
      // The lady's portrait is the head's texture: her own face on the fitted
      // mesh, so the orb shows HER, not a mannequin.
      const PHOTO_TEXTURE = true;
      if (PHOTO_TEXTURE && photoUV) {
        const loader = new THREE.TextureLoader();
        loader.load(`${DATA}/${slug}-photo.jpg`, (tex) => {
          if (disposed) { tex.dispose(); return; }
          tex.colorSpace = THREE.SRGBColorSpace;
          if (!openUV) { buildMaterial(tex); return; }
          // The open-mouth frame, used only while the fitted mouthOpen morph
          // opens: her real lips and teeth there instead of a stretched smile.
          loader.load(`${DATA}/${slug}-photo-open.jpg`, (openTex) => {
            if (disposed) { openTex.dispose(); return; }
            openTex.colorSpace = THREE.SRGBColorSpace;
            headUniforms.uOpenMap.value = openTex;
            buildMaterial(tex, true);
          }, undefined, () => buildMaterial(tex));
        }, undefined, () => { /* keep the vertex-colour look */ });
      }

      scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x2a2036, 1.1));
      const key = new THREE.DirectionalLight(0xffffff, 2.2); key.position.set(2, 3, 4); scene.add(key);
      const fill = new THREE.DirectionalLight(0x8fa8ff, 0.7); fill.position.set(-3, 0.5, -2); scene.add(fill);
      const rim = new THREE.DirectionalLight(0xffd9b0, 0.9); rim.position.set(0, -1, -3); scene.add(rim);

      const influences = mesh.morphTargetInfluences!;
      const at = (name: string) => morphNames.indexOf(name);
      const MOUTH_OPEN = at("mouthOpen"), MOUTH_WIDE = at("mouthWide"), MOUTH_SPREAD = at("mouthSpread");
      const SMILE = at("smile"), BLINK = at("blink"), BROWS_UP = at("browsUp"), BROW_DOWN = at("browDown");
      const set = (i: number, v: number) => { if (i >= 0 && influences) influences[i] = Math.max(0, Math.min(1, v)); };

      // Eased face state, one field per morph.
      const cur = { open: 0, wide: 0, spread: 0, smile: 0.25, blink: 0, browsUp: 0.1, browDown: 0 };
      let nextBlink = 2 + Math.random() * 2;
      let blinkAt = -1;
      const timer = new THREE.Timer();
      let level = 0;
      // Scratch objects for the tracked head rotation, reused every frame.
      const trackQ = new THREE.Quaternion();
      const swayQ = new THREE.Quaternion();
      const turnTarget = new THREE.Quaternion();
      const turnSmooth = new THREE.Quaternion();
      let turnReady = false;
      const swayE = new THREE.Euler();
      const turnE = new THREE.Euler();
      const trackAxis = new THREE.Vector3();
      const turnMat = new THREE.Matrix4();

      const frame = () => {
        if (disposed) return;
        timer.update();
        const t = timer.getElapsed();
        const dt = Math.min(timer.getDelta(), 0.1);
        const { phase: ph, mood: md, getLevels: levels, mouthSpans: spans, mouthStart: start, lipSync: sync } = live.current;
        // Her tracked performance from the GIF fit: a 3 s loop of blinks,
        // smiles, mouth shape and head turn. Live voice layers on top.
        const tr = track ? sampleTrack(track, t) : null;

        // ── Mouth: word spans when lip-sync has them, else the voice's level ──
        const read = levels?.();
        const voice = read ? Math.min(1, read.agent * 6) : 0;
        level += (voice - level) * 0.35;
        let open = 0, wide = 0;
        if (sync && spans?.length && start) {
          const pose = mouthAt(spans, performance.now() - start, { mouthOpen: level, mouthWidth: 0.4 + level * 0.4 });
          open = pose.mouthOpen;
          wide = pose.mouthWidth;
        } else if (ph === "speaking") {
          const chatter = 0.5 + 0.5 * Math.sin(t * 17);
          open = level;
          wide = 0.3 + level * 0.5 * chatter;
        } else if (tr) {
          // At rest her mouth is the tracked one, softly.
          open = Math.max(0, tr[0] ?? 0) * 0.35;
          wide = tr[1] ?? 0;
        }
        let spread = open * (1 - wide) * 0.6;
        if (tr && open === 0) spread = tr[2] ?? 0;

        // ── Feelings: the mood's face, shaped by what the call is doing ─────
        const face = moodFace(md);
        let smile = face.smile, browsUp = face.browsUp, browDown = face.browDown;
        if (tr) {
          // Half mood, half her tracked resting face.
          smile = smile * 0.5 + Math.max(0, tr[3] ?? 0) * 0.5;
          browsUp = browsUp * 0.5 + Math.max(0, tr[5] ?? 0) * 0.5;
          browDown = browDown * 0.5 + Math.max(0, tr[6] ?? 0) * 0.5;
        }
        if (ph === "thinking") { browDown = Math.max(browDown, 0.3); smile *= 0.4; browsUp *= 0.3; }
        else if (ph === "speaking") {
          // Brows ride the emphasis of her voice a little.
          browsUp = Math.min(1, browsUp + level * 0.25);
          smile = Math.min(1, smile + level * 0.15);
        } else if (ph === "listening") { smile = Math.min(1, smile + 0.1); }

        // Blinks: natural ones at rest, a slow one while thinking, and the
        // tracked ones from her GIF on top of both.
        if (t > nextBlink) { blinkAt = t; nextBlink = t + (ph === "thinking" ? 5 + Math.random() * 2 : 2.5 + Math.random() * 2.5); }
        const blinkT = blinkAt >= 0 ? (t - blinkAt) / 0.18 : 2;
        const procBlink = blinkT >= 0 && blinkT < 1 ? Math.sin(Math.PI * blinkT) : 0;
        const trackBlink = tr ? Math.max(0, Math.min(1, tr[4] ?? 0)) : 0;
        const blink = Math.max(procBlink, trackBlink);
        if (blinkT >= 1) blinkAt = -1;

        const ease = (from: number, to: number) => from + (to - from) * Math.min(1, dt * 10);
        cur.open = ease(cur.open, open);
        cur.wide = ease(cur.wide, wide);
        cur.spread = ease(cur.spread, spread);
        cur.smile = ease(cur.smile, smile);
        cur.browsUp = ease(cur.browsUp, browsUp);
        cur.browDown = ease(cur.browDown, browDown);
        cur.blink = blink;
        // The fitted open mouth (mouthOpen) is the real open pose: the old PCA
        // mouth shapes (smile, wide, spread) fight it and gave her a second
        // upper lip. They get out of its way as the mouth opens.
        const closedness = 1 - Math.min(1, cur.open);
        set(MOUTH_OPEN, cur.open);
        // The texture follows the same opening: closed photo at rest, the
        // open-mouth photo's lips and teeth as the mouth opens. It leads the
        // geometry slightly so the two lip sets don't double-expose mid-open.
        const tx = Math.max(0, Math.min(1, (cur.open - 0.05) / 0.35));
        headUniforms.uMouthOpen.value = tx * tx * (3 - 2 * tx);
        set(MOUTH_WIDE, cur.wide * 0.4 * closedness);
        set(MOUTH_SPREAD, cur.spread * closedness);
        set(SMILE, cur.smile * closedness);
        set(BLINK, blink);
        set(BROWS_UP, cur.browsUp);
        set(BROW_DOWN, cur.browDown);

        // ── Head: gaze-locked forward, with a little tracked life and sway ──
        const swayX = ph === "speaking" ? Math.sin(t * 2.2) * level * 0.03 : Math.sin(t * 0.8) * 0.01;
        const swayY = Math.sin(t * 0.4) * 0.03;
        const swayZ = Math.sin(t * 0.6) * 0.012 + (ph === "thinking" ? 0.04 : 0);
        {
          const rx = tr && TRACK_WEIGHT > 0 ? (tr[7] ?? 0) : 0;
          const ry = tr && TRACK_WEIGHT > 0 ? (tr[8] ?? 0) : 0;
          const rz = tr && TRACK_WEIGHT > 0 ? (tr[9] ?? 0) : 0;
          const angle = Math.min(Math.hypot(rx, ry, rz), 0.6); // tracking jitter never spins her
          if (angle > 1e-6) trackQ.setFromAxisAngle(trackAxis.set(rx, ry, rz).normalize(), angle);
          else trackQ.identity();
          // Split per axis and weight the fit down to a small, forward window:
          // yaw attends to the caller, roll is cut harder, everything clamped.
          turnE.setFromQuaternion(trackQ, "YXZ");
          const clamp = (v: number) => Math.max(-TRACK_MAX_TURN, Math.min(TRACK_MAX_TURN, v));
          turnE.set(
            clamp(turnE.x * TRACK_WEIGHT * 0.6),
            clamp(turnE.y * TRACK_WEIGHT),
            clamp(turnE.z * TRACK_WEIGHT * 0.35),
            "YXZ",
          );
          trackQ.setFromEuler(turnE);
          swayE.set(swayX, swayY, swayZ, "YXZ");
          turnTarget.copy(trackQ).multiply(swayQ.setFromEuler(swayE));
          // Low-pass the turn: the fit's per-frame jitter would otherwise
          // lurch the head around between beats.
          if (!turnReady) { turnSmooth.copy(turnTarget); turnReady = true; }
          else turnSmooth.slerp(turnTarget, 1 - Math.exp(-dt / 0.12));
          // The vertex shader turns the head about the neck hinge; vertices
          // below it (shoulders, chest) never move.
          turnMat.makeRotationFromQuaternion(turnSmooth);
          headUniforms.uHeadRot.value.setFromMatrix4(turnMat);
        }

        renderer!.render(scene, camera);
        raf = requestAnimationFrame(frame);
      };
      raf = requestAnimationFrame(frame);
    };
    load().catch(() => { if (!disposed && onFail) onFail(); });

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      geometry?.dispose();
      material?.dispose();
      renderer?.dispose();
    };
    // onFail is a stable callback from the caller; the live inputs ride `live`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size, paused, slug]);

  // The bottom edge feathers into the glass so the neck/shoulder cut never
  // reads as a hinge pinched against the oval's rim.
  return (
    <canvas ref={canvasRef} aria-hidden className="block h-full w-full"
      style={{ maskImage: "linear-gradient(to bottom, #000 82%, transparent 100%)", WebkitMaskImage: "linear-gradient(to bottom, #000 82%, transparent 100%)" }} />
  );
}
