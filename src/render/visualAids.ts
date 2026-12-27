import * as THREE from 'three';
import { ForceBreakdown } from '../physics/ballPhysics';
import { Vec3, clamp, len } from '../physics/vec3';

export type RibbonColorMode = 'speed' | 'lateral';

export interface RibbonSample {
  t?: number;
  pos: Vec3;
  speed: number;
  lateralAccel: number;
}

const MAX_PREVIEW_POINTS = 200;
const MAX_RIBBON_SAMPLES = 900;

interface CachedSplitRibbon {
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  positions: Float32Array;
  colors: Float32Array;
  times: Float32Array;
  count: number;
}

/**
 * Manages all toggleable 3D visual aids with pre-allocated GPU buffers:
 * - Live dotted predicted preview arc
 * - Persistent 3D trajectory ribbon colored by speed or lateral acceleration
 * - 3D force-vector arrows (Gravity, Drag, Magnus, Knuckle)
 * - Clean aim reticle on the goal plane
 */
export class VisualAids {
  readonly group = new THREE.Group();

  // Dotted preview arc
  private previewPoints: THREE.Points;
  private previewPositions: Float32Array;
  private previewGeo: THREE.BufferGeometry;

  // Persistent trajectory ribbon
  private ribbonMesh: THREE.Mesh;
  private ribbonGeo: THREE.BufferGeometry;
  private ribbonPositions: Float32Array;
  private ribbonColors: Float32Array;
  private ribbonSamples: RibbonSample[] = [];
  private ribbonColorMode: RibbonColorMode = 'speed';
  private ribbonVisible = true;

  // Cached split-screen ribbons (uploaded once per comparison session, animated via setDrawRange)
  private splitRefRibbon: CachedSplitRibbon;
  private splitPlayerRibbon: CachedSplitRibbon;

  // 3D Force Vector Arrows
  private forceGroup = new THREE.Group();
  private gravityArrow: THREE.ArrowHelper;
  private dragArrow: THREE.ArrowHelper;
  private magnusArrow: THREE.ArrowHelper;
  private knuckleArrow: THREE.ArrowHelper;
  private forcesVisible = false;

  // Aim reticle
  private reticleGroup = new THREE.Group();
  private reticleRingMat: THREE.MeshBasicMaterial;

  // Golden Real-Life Goal Star Target + burst particles
  private starGroup = new THREE.Group();
  private starMesh: THREE.Mesh;
  private starOuterRing: THREE.Mesh;
  private starInnerHalo: THREE.Mesh;
  private starTime = 0;

  private readonly burstCount = 28;
  private burstPoints: THREE.Points;
  private burstPositions: Float32Array;
  private burstVelocities: Float32Array;
  private burstActive = false;
  private burstAge = 0;

  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpOrigin = new THREE.Vector3();

  constructor() {
    // 1. Dotted preview arc
    this.previewPositions = new Float32Array(MAX_PREVIEW_POINTS * 3);
    this.previewGeo = new THREE.BufferGeometry();
    this.previewGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.previewPositions, 3).setUsage(THREE.DynamicDrawUsage)
    );
    this.previewGeo.setDrawRange(0, 0);

    const previewMat = new THREE.PointsMaterial({
      color: 0xf8fafc,
      size: 0.14,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    });
    this.previewPoints = new THREE.Points(this.previewGeo, previewMat);
    this.previewPoints.frustumCulled = false;
    this.group.add(this.previewPoints);

    // 2. Persistent 3D trajectory ribbon (triangle strip via indexed quads)
    this.ribbonPositions = new Float32Array(MAX_RIBBON_SAMPLES * 2 * 3);
    this.ribbonColors = new Float32Array(MAX_RIBBON_SAMPLES * 2 * 3);
    const indices = new Uint16Array((MAX_RIBBON_SAMPLES - 1) * 6);
    for (let i = 0; i < MAX_RIBBON_SAMPLES - 1; i++) {
      const base = i * 2;
      const idx = i * 6;
      indices[idx] = base;
      indices[idx + 1] = base + 1;
      indices[idx + 2] = base + 2;
      indices[idx + 3] = base + 1;
      indices[idx + 4] = base + 3;
      indices[idx + 5] = base + 2;
    }

    this.ribbonGeo = new THREE.BufferGeometry();
    this.ribbonGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.ribbonPositions, 3).setUsage(THREE.DynamicDrawUsage)
    );
    this.ribbonGeo.setAttribute(
      'color',
      new THREE.BufferAttribute(this.ribbonColors, 3).setUsage(THREE.DynamicDrawUsage)
    );
    this.ribbonGeo.setIndex(new THREE.BufferAttribute(indices, 1));
    this.ribbonGeo.setDrawRange(0, 0);

    const ribbonMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
    });
    this.ribbonMesh = new THREE.Mesh(this.ribbonGeo, ribbonMat);
    this.ribbonMesh.frustumCulled = false;
    this.group.add(this.ribbonMesh);

    this.splitRefRibbon = this.createSplitRibbon(indices, ribbonMat);
    this.splitPlayerRibbon = this.createSplitRibbon(indices, ribbonMat);
    this.group.add(this.splitRefRibbon.mesh, this.splitPlayerRibbon.mesh);

    // 3. 3D Force Vector Arrows (Gravity = amber, Drag = red, Magnus = cyan, Knuckle = violet)
    const origin = new THREE.Vector3();
    this.gravityArrow = new THREE.ArrowHelper(new THREE.Vector3(0, -1, 0), origin, 1, 0xf59e0b, 0.22, 0.14);
    this.dragArrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), origin, 1, 0xef4444, 0.22, 0.14);
    this.magnusArrow = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), origin, 1, 0x22d3ee, 0.22, 0.14);
    this.knuckleArrow = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), origin, 1, 0xc084fc, 0.20, 0.13);

    this.forceGroup.add(this.gravityArrow, this.dragArrow, this.magnusArrow, this.knuckleArrow);
    this.forceGroup.visible = false;
    this.group.add(this.forceGroup);

    // 4. Minimalist aim reticle on goal plane
    this.reticleRingMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
    });
    const outerRing = new THREE.Mesh(
      new THREE.RingGeometry(0.25, 0.32, 32),
      this.reticleRingMat
    );
    const centerDot = new THREE.Mesh(
      new THREE.CircleGeometry(0.055, 16),
      new THREE.MeshBasicMaterial({
        color: 0xf8fafc,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.96,
        depthWrite: false,
      })
    );
    this.reticleGroup.add(outerRing, centerDot);
    this.group.add(this.reticleGroup);

    // 5. Glowing 5-point Golden Star Target inside the goal (real-life strike spot hint)
    const starShape = new THREE.Shape();
    const spikes = 5;
    const outerR = 0.30;
    const innerR = 0.13;
    for (let i = 0; i < spikes * 2; i++) {
      const r = i % 2 === 0 ? outerR : innerR;
      const a = Math.PI / 2 + (i * Math.PI) / spikes;
      const sx = Math.cos(a) * r;
      const sy = Math.sin(a) * r;
      if (i === 0) starShape.moveTo(sx, sy);
      else starShape.lineTo(sx, sy);
    }
    starShape.closePath();

    const starGeo = new THREE.ShapeGeometry(starShape);
    const starMat = new THREE.MeshBasicMaterial({
      color: 0xfacc15,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.98,
      depthWrite: false,
    });
    this.starMesh = new THREE.Mesh(starGeo, starMat);

    this.starInnerHalo = new THREE.Mesh(
      new THREE.CircleGeometry(0.38, 24),
      new THREE.MeshBasicMaterial({
        color: 0xfef08a,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.25,
        depthWrite: false,
      })
    );
    this.starInnerHalo.position.z = -0.005;

    this.starOuterRing = new THREE.Mesh(
      new THREE.RingGeometry(0.40, 0.47, 32),
      new THREE.MeshBasicMaterial({
        color: 0xf59e0b,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.78,
        depthWrite: false,
      })
    );
    this.starOuterRing.position.z = -0.003;

    this.starGroup.add(this.starInnerHalo, this.starOuterRing, this.starMesh);
    this.starGroup.visible = false;
    this.group.add(this.starGroup);

    // 6. Star-hit golden burst particles
    this.burstPositions = new Float32Array(this.burstCount * 3);
    this.burstVelocities = new Float32Array(this.burstCount * 3);
    const burstGeo = new THREE.BufferGeometry();
    burstGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.burstPositions, 3).setUsage(THREE.DynamicDrawUsage)
    );
    const burstMat = new THREE.PointsMaterial({
      color: 0xfde047,
      size: 0.22,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
    });
    this.burstPoints = new THREE.Points(burstGeo, burstMat);
    this.burstPoints.frustumCulled = false;
    this.burstPoints.visible = false;
    this.group.add(this.burstPoints);
  }

  setStarTarget(pos: Vec3 | null, visible: boolean): void {
    if (!pos || !visible) {
      this.starGroup.visible = false;
      return;
    }
    this.starGroup.visible = true;
    this.starGroup.position.set(pos.x, pos.y, pos.z + 0.03);
  }

  triggerStarBurst(pos: Vec3): void {
    this.burstActive = true;
    this.burstAge = 0;
    this.burstPoints.visible = true;
    for (let i = 0; i < this.burstCount; i++) {
      const i3 = i * 3;
      this.burstPositions[i3] = pos.x;
      this.burstPositions[i3 + 1] = pos.y;
      this.burstPositions[i3 + 2] = pos.z + 0.04;

      const angle = (i / this.burstCount) * Math.PI * 2 + (i % 3) * 0.22;
      const spd = 2.4 + (i % 5) * 0.85;
      this.burstVelocities[i3] = Math.cos(angle) * spd;
      this.burstVelocities[i3 + 1] = Math.sin(angle) * spd + 1.2;
      this.burstVelocities[i3 + 2] = ((i % 4) - 1.5) * 0.8;
    }
    (this.burstPoints.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.burstPoints.material as THREE.PointsMaterial).opacity = 0.98;
  }

  updateAnimations(dt: number): void {
    if (this.starGroup.visible) {
      this.starTime += dt;
      const pulse = 1 + 0.09 * Math.sin(this.starTime * 4.2);
      this.starMesh.rotation.z = Math.sin(this.starTime * 1.6) * 0.22;
      this.starMesh.scale.setScalar(pulse);
      const ringPulse = 1 + 0.14 * Math.sin(this.starTime * 3.0);
      this.starOuterRing.scale.setScalar(ringPulse);
      (this.starOuterRing.material as THREE.MeshBasicMaterial).opacity =
        0.5 + 0.28 * Math.sin(this.starTime * 3.0);
    }

    if (this.burstActive) {
      this.burstAge += dt;
      if (this.burstAge >= 0.95) {
        this.burstActive = false;
        this.burstPoints.visible = false;
      } else {
        for (let i = 0; i < this.burstCount; i++) {
          const i3 = i * 3;
          this.burstVelocities[i3 + 1] -= 6.5 * dt;
          this.burstPositions[i3] += this.burstVelocities[i3] * dt;
          this.burstPositions[i3 + 1] += this.burstVelocities[i3 + 1] * dt;
          this.burstPositions[i3 + 2] += this.burstVelocities[i3 + 2] * dt;
        }
        (this.burstPoints.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
        (this.burstPoints.material as THREE.PointsMaterial).opacity = clamp(
          1 - this.burstAge / 0.95,
          0,
          1
        );
      }
    }
  }

  private createSplitRibbon(indices: Uint16Array, mat: THREE.MeshBasicMaterial): CachedSplitRibbon {
    const positions = new Float32Array(MAX_RIBBON_SAMPLES * 2 * 3);
    const colors = new Float32Array(MAX_RIBBON_SAMPLES * 2 * 3);
    const times = new Float32Array(MAX_RIBBON_SAMPLES);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.setDrawRange(0, 0);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    mesh.visible = false;
    return { mesh, geo, positions, colors, times, count: 0 };
  }

  private uploadCachedSplitRibbon(target: CachedSplitRibbon, samples: RibbonSample[]): void {
    const count = Math.min(samples.length, MAX_RIBBON_SAMPLES);
    target.count = count;
    if (count < 2) {
      target.geo.setDrawRange(0, 0);
      return;
    }

    const prevMode = this.ribbonColorMode;
    this.ribbonColorMode = 'speed';
    const halfWidth = 0.06;

    for (let i = 0; i < count; i++) {
      const cur = samples[i];
      target.times[i] = cur.t ?? i * (1 / 60);
      const prev = samples[Math.max(0, i - 1)].pos;
      const next = samples[Math.min(count - 1, i + 1)].pos;
      let sx = -(next.z - prev.z);
      let sz = next.x - prev.x;
      const sLen = Math.hypot(sx, sz);
      if (sLen > 1e-5) {
        sx /= sLen;
        sz /= sLen;
      } else {
        sx = 1;
        sz = 0;
      }
      const vIdx = i * 6;
      target.positions[vIdx] = cur.pos.x - sx * halfWidth;
      target.positions[vIdx + 1] = cur.pos.y;
      target.positions[vIdx + 2] = cur.pos.z - sz * halfWidth;
      target.positions[vIdx + 3] = cur.pos.x + sx * halfWidth;
      target.positions[vIdx + 4] = cur.pos.y;
      target.positions[vIdx + 5] = cur.pos.z + sz * halfWidth;

      const [r, g, b] = this.sampleColor(cur.speed, cur.lateralAccel);
      target.colors[vIdx] = r;
      target.colors[vIdx + 1] = g;
      target.colors[vIdx + 2] = b;
      target.colors[vIdx + 3] = r;
      target.colors[vIdx + 4] = g;
      target.colors[vIdx + 5] = b;
    }

    this.ribbonColorMode = prevMode;
    (target.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (target.geo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    target.geo.setDrawRange(0, (count - 1) * 6);
  }

  /**
   * Uploads both side-by-side comparison ribbons once per session (zero per-frame buffer rebuilds).
   */
  setSplitRibbons(refSamples: RibbonSample[], playerSamples: RibbonSample[]): void {
    this.uploadCachedSplitRibbon(this.splitRefRibbon, refSamples);
    this.uploadCachedSplitRibbon(this.splitPlayerRibbon, playerSamples);
    this.splitRefRibbon.mesh.visible = false;
    this.splitPlayerRibbon.mesh.visible = false;
  }

  /**
   * Selects which cached split ribbon is rendered and progressively reveals it up to maxTime.
   */
  setSplitRibbonActive(side: 'ref' | 'player' | 'none', maxTime?: number): void {
    if (side === 'none') {
      this.splitRefRibbon.mesh.visible = false;
      this.splitPlayerRibbon.mesh.visible = false;
      this.ribbonMesh.visible = this.ribbonVisible;
      return;
    }
    this.ribbonMesh.visible = false;
    const active = side === 'ref' ? this.splitRefRibbon : this.splitPlayerRibbon;
    const other = side === 'ref' ? this.splitPlayerRibbon : this.splitRefRibbon;
    other.mesh.visible = false;

    if (active.count < 2) {
      active.mesh.visible = false;
      return;
    }

    let visibleCount = active.count;
    if (maxTime !== undefined) {
      let lo = 0;
      let hi = active.count;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (active.times[mid] <= maxTime + 0.012) lo = mid + 1;
        else hi = mid;
      }
      visibleCount = lo;
    }

    if (visibleCount < 2) {
      active.mesh.visible = false;
      active.geo.setDrawRange(0, 0);
    } else {
      active.mesh.visible = true;
      active.geo.setDrawRange(0, (visibleCount - 1) * 6);
    }
  }

  setRibbonSamples(samples: RibbonSample[]): void {
    this.ribbonSamples.length = 0;
    const count = Math.min(samples.length, MAX_RIBBON_SAMPLES);
    for (let i = 0; i < count; i++) {
      this.ribbonSamples.push(samples[i]);
    }
    this.rebuildRibbonBuffers();
  }

  setReticle(pos: Vec3, visible: boolean, nearStar = false): void {
    this.reticleGroup.visible = visible;
    this.reticleGroup.position.set(pos.x, pos.y, pos.z + 0.04);
    this.reticleRingMat.color.setHex(nearStar ? 0xfacc15 : 0x38bdf8);
    this.reticleGroup.scale.setScalar(nearStar ? 1.14 : 1.0);
  }

  setPreviewArc(points: Vec3[], visible: boolean): void {
    this.previewPoints.visible = visible && points.length > 1;
    if (!this.previewPoints.visible) {
      this.previewGeo.setDrawRange(0, 0);
      return;
    }
    const count = Math.min(points.length, MAX_PREVIEW_POINTS);
    for (let i = 0; i < count; i++) {
      const p = points[i];
      const o = i * 3;
      this.previewPositions[o] = p.x;
      this.previewPositions[o + 1] = p.y;
      this.previewPositions[o + 2] = p.z;
    }
    (this.previewGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.previewGeo.setDrawRange(0, count);
  }

  clearRibbon(): void {
    this.ribbonSamples.length = 0;
    this.ribbonGeo.setDrawRange(0, 0);
  }

  setRibbonVisible(visible: boolean): void {
    this.ribbonVisible = visible;
    this.ribbonMesh.visible = visible;
  }

  setRibbonColorMode(mode: RibbonColorMode): void {
    this.ribbonColorMode = mode;
    this.rebuildRibbonBuffers();
  }

  pushRibbonSample(pos: Vec3, speed: number, lateralAccel: number): void {
    if (this.ribbonSamples.length >= MAX_RIBBON_SAMPLES) return;
    if (this.ribbonSamples.length > 0) {
      const last = this.ribbonSamples[this.ribbonSamples.length - 1].pos;
      const dx = pos.x - last.x;
      const dy = pos.y - last.y;
      const dz = pos.z - last.z;
      if (dx * dx + dy * dy + dz * dz < 0.015) return;
    }
    this.ribbonSamples.push({
      pos: { x: pos.x, y: pos.y, z: pos.z },
      speed,
      lateralAccel,
    });
    const count = this.ribbonSamples.length;
    if (count < 2) return;

    // Incrementally update only the affected tail vertices (O(1) per sample)
    const startIdx = Math.max(0, count - 2);
    for (let i = startIdx; i < count; i++) {
      this.writeRibbonVertex(i, count);
    }
    (this.ribbonGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.ribbonGeo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    this.ribbonGeo.setDrawRange(0, (count - 1) * 6);
    this.ribbonMesh.visible = this.ribbonVisible;
  }

  private sampleColor(speed: number, lateralAccel: number): [number, number, number] {
    if (this.ribbonColorMode === 'speed') {
      // Speed ramp: 10 m/s (cyan) -> 22 m/s (emerald) -> 30 m/s (amber) -> 36 m/s (red)
      const t = clamp((speed - 10) / 26, 0, 1);
      if (t < 0.35) {
        const u = t / 0.35;
        return [0.15 * (1 - u) + 0.2 * u, 0.78 * (1 - u) + 0.92 * u, 0.95 * (1 - u) + 0.55 * u];
      } else if (t < 0.7) {
        const u = (t - 0.35) / 0.35;
        return [0.2 * (1 - u) + 0.98 * u, 0.92 * (1 - u) + 0.72 * u, 0.55 * (1 - u) + 0.14 * u];
      } else {
        const u = (t - 0.7) / 0.3;
        return [0.98, 0.72 * (1 - u) + 0.22 * u, 0.14 * (1 - u) + 0.24 * u];
      }
    } else {
      // Lateral acceleration ramp: 0 m/s^2 (cool slate) -> 4 m/s^2 (cyan) -> 10+ m/s^2 (hot magenta)
      const t = clamp(lateralAccel / 10.5, 0, 1);
      if (t < 0.45) {
        const u = t / 0.45;
        return [0.55 * (1 - u) + 0.14 * u, 0.65 * (1 - u) + 0.85 * u, 0.78 * (1 - u) + 0.98 * u];
      } else {
        const u = (t - 0.45) / 0.55;
        return [0.14 * (1 - u) + 0.96 * u, 0.85 * (1 - u) + 0.25 * u, 0.98 * (1 - u) + 0.72 * u];
      }
    }
  }

  private writeRibbonVertex(i: number, count: number): void {
    const halfWidth = 0.055;
    const cur = this.ribbonSamples[i];
    const prev = this.ribbonSamples[Math.max(0, i - 1)].pos;
    const next = this.ribbonSamples[Math.min(count - 1, i + 1)].pos;

    // Tangent direction -> horizontal side normal for clean ribbon cross-section
    const tx = next.x - prev.x;
    const tz = next.z - prev.z;
    // Side = cross(tangent, up)
    let sx = -tz;
    let sz = tx;
    const sLen = Math.hypot(sx, sz);
    if (sLen > 1e-5) {
      sx /= sLen;
      sz /= sLen;
    } else {
      sx = 1;
      sz = 0;
    }

    const vIdx = i * 2 * 3;
    this.ribbonPositions[vIdx] = cur.pos.x - sx * halfWidth;
    this.ribbonPositions[vIdx + 1] = cur.pos.y;
    this.ribbonPositions[vIdx + 2] = cur.pos.z - sz * halfWidth;

    this.ribbonPositions[vIdx + 3] = cur.pos.x + sx * halfWidth;
    this.ribbonPositions[vIdx + 4] = cur.pos.y;
    this.ribbonPositions[vIdx + 5] = cur.pos.z + sz * halfWidth;

    const [r, g, b] = this.sampleColor(cur.speed, cur.lateralAccel);
    this.ribbonColors[vIdx] = r;
    this.ribbonColors[vIdx + 1] = g;
    this.ribbonColors[vIdx + 2] = b;
    this.ribbonColors[vIdx + 3] = r;
    this.ribbonColors[vIdx + 4] = g;
    this.ribbonColors[vIdx + 5] = b;
  }

  private rebuildRibbonBuffers(): void {
    const count = this.ribbonSamples.length;
    if (count < 2) {
      this.ribbonGeo.setDrawRange(0, 0);
      return;
    }

    for (let i = 0; i < count; i++) {
      this.writeRibbonVertex(i, count);
    }

    (this.ribbonGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.ribbonGeo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    this.ribbonGeo.setDrawRange(0, (count - 1) * 6);
    this.ribbonMesh.visible = this.ribbonVisible;
  }

  setForcesVisible(visible: boolean): void {
    this.forcesVisible = visible;
    if (!visible) {
      this.forceGroup.visible = false;
    }
  }

  updateForceArrows(ballPos: Vec3, forces: ForceBreakdown, active: boolean): void {
    if (!this.forcesVisible || !active) {
      this.forceGroup.visible = false;
      return;
    }
    this.forceGroup.visible = true;
    this.tmpOrigin.set(ballPos.x, ballPos.y, ballPos.z);

    // Scale: ~0.24m per Newton, clamped for readability
    const updateArrow = (arrow: THREE.ArrowHelper, f: Vec3, minN: number) => {
      const mag = len(f);
      if (mag < minN) {
        arrow.visible = false;
        return;
      }
      arrow.visible = true;
      arrow.position.copy(this.tmpOrigin);
      this.tmpDir.set(f.x / mag, f.y / mag, f.z / mag);
      arrow.setDirection(this.tmpDir);
      const arrowLen = clamp(mag * 0.24, 0.28, 2.8);
      arrow.setLength(arrowLen, Math.min(0.24, arrowLen * 0.28), Math.min(0.14, arrowLen * 0.16));
    };

    updateArrow(this.gravityArrow, forces.gravity, 0.2);
    updateArrow(this.dragArrow, forces.drag, 0.25);
    updateArrow(this.magnusArrow, forces.magnus, 0.20);
    updateArrow(this.knuckleArrow, forces.knuckle, 0.18);
  }
}
