import * as THREE from 'three';
import {
  PENALTY_ARC_RADIUS,
  PENALTY_BOX_DEPTH,
  PENALTY_BOX_WIDTH,
  PENALTY_SPOT_Z,
  SIX_YARD_DEPTH,
  SIX_YARD_WIDTH,
} from '../physics/constants';
import { KitPattern } from '../data/scenarios';

// Pitch plane dimensions mapped to world space:
// x in [-40, 40] (80m wide), z in [-12, 60] (72m long, goal line at z = 0)
export const PITCH_WORLD_WIDTH = 80;
export const PITCH_WORLD_LENGTH = 72;
export const PITCH_CENTER_Z = 24; // [-12, 60]

/**
 * Generates a crisp procedural turf CanvasTexture with mowing stripes, fine grass texture,
 * and regulation FIFA chalk lines (goal line, 6-yard box, 18-yard penalty area, spot, D-arc).
 */
export function createPitchTexture(maxAnisotropy = 4): THREE.CanvasTexture {
  const w = 2048;
  const h = 2048;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // Helper converting world (x, z) meters to canvas pixels
  // World x in [-40, 40] -> u in [0, w]
  // World z in [-12, 60] -> v in [0, h] (z = -12 is top y=0, z = 60 is bottom y=h)
  const wx = (x: number) => ((x + PITCH_WORLD_WIDTH / 2) / PITCH_WORLD_WIDTH) * w;
  const wz = (z: number) => ((z - (PITCH_CENTER_Z - PITCH_WORLD_LENGTH / 2)) / PITCH_WORLD_LENGTH) * h;
  const pxPerMeterX = w / PITCH_WORLD_WIDTH;
  const pxPerMeterZ = h / PITCH_WORLD_LENGTH;

  // Base deep pitch green
  ctx.fillStyle = '#246c36';
  ctx.fillRect(0, 0, w, h);

  // Alternating horizontal mowing bands (every 5.5 m)
  const stripeWidthM = 5.5;
  for (let z = -12; z < 60; z += stripeWidthM) {
    const idx = Math.floor((z + 12) / stripeWidthM);
    ctx.fillStyle = idx % 2 === 0 ? '#2b7a3f' : '#246b36';
    const y0 = wz(z);
    const y1 = wz(z + stripeWidthM);
    ctx.fillRect(0, y0, w, y1 - y0 + 1);
  }

  // Subtle vertical cross-mow sheen
  ctx.globalAlpha = 0.06;
  for (let x = -40; x < 40; x += 6.0) {
    const idx = Math.floor((x + 40) / 6.0);
    if (idx % 2 === 0) {
      ctx.fillStyle = '#a3e635';
      const x0 = wx(x);
      const x1 = wx(x + 6.0);
      ctx.fillRect(x0, 0, x1 - x0, h);
    }
  }
  ctx.globalAlpha = 1.0;

  // Subtle darker apron behind the goal line
  ctx.fillStyle = 'rgba(15, 48, 24, 0.25)';
  ctx.fillRect(0, 0, w, wz(0));

  // Fine grass grain noise (fast deterministic PRNG)
  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  ctx.fillStyle = 'rgba(255, 255, 255, 0.032)';
  for (let i = 0; i < 16000; i++) {
    ctx.fillRect(rand() * w, rand() * h, 2, 3);
  }
  ctx.fillStyle = 'rgba(0, 0, 0, 0.045)';
  for (let i = 0; i < 16000; i++) {
    ctx.fillRect(rand() * w, rand() * h, 2, 3);
  }

  // === Regulation FIFA Chalk Lines ===
  ctx.strokeStyle = 'rgba(246, 250, 247, 0.92)';
  ctx.fillStyle = 'rgba(246, 250, 247, 0.94)';
  const lineWidth = Math.max(3, 0.12 * pxPerMeterX);
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'square';

  const pitchHalfWidth = 34.0; // FIFA 68m wide pitch

  // Goal line (z = 0)
  ctx.beginPath();
  ctx.moveTo(wx(-pitchHalfWidth), wz(0));
  ctx.lineTo(wx(pitchHalfWidth), wz(0));
  ctx.stroke();

  // Touchlines
  ctx.beginPath();
  ctx.moveTo(wx(-pitchHalfWidth), wz(0));
  ctx.lineTo(wx(-pitchHalfWidth), wz(60));
  ctx.moveTo(wx(pitchHalfWidth), wz(0));
  ctx.lineTo(wx(pitchHalfWidth), wz(60));
  ctx.stroke();

  // Halfway line (52.5 m from goal line)
  ctx.beginPath();
  ctx.moveTo(wx(-pitchHalfWidth), wz(52.5));
  ctx.lineTo(wx(pitchHalfWidth), wz(52.5));
  ctx.stroke();

  // Center circle arc
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(
    wx(0),
    wz(52.5),
    9.15 * pxPerMeterX,
    9.15 * pxPerMeterZ,
    0,
    Math.PI,
    Math.PI * 2
  );
  ctx.stroke();
  ctx.restore();

  // Penalty area (40.32m x 16.5m)
  ctx.strokeRect(
    wx(-PENALTY_BOX_WIDTH / 2),
    wz(0),
    PENALTY_BOX_WIDTH * pxPerMeterX,
    PENALTY_BOX_DEPTH * pxPerMeterZ
  );

  // Six-yard goal area (18.32m x 5.5m)
  ctx.strokeRect(
    wx(-SIX_YARD_WIDTH / 2),
    wz(0),
    SIX_YARD_WIDTH * pxPerMeterX,
    SIX_YARD_DEPTH * pxPerMeterZ
  );

  // Penalty spot (z = 11.0m)
  ctx.beginPath();
  ctx.ellipse(wx(0), wz(PENALTY_SPOT_Z), 0.16 * pxPerMeterX, 0.16 * pxPerMeterZ, 0, 0, Math.PI * 2);
  ctx.fill();

  // Penalty arc ("D") outside z = 16.5m, radius 9.15m from (0, 11.0)
  const cosAngle = (PENALTY_BOX_DEPTH - PENALTY_SPOT_Z) / PENALTY_ARC_RADIUS; // 5.5 / 9.15
  const halfArc = Math.acos(cosAngle);
  ctx.beginPath();
  ctx.ellipse(
    wx(0),
    wz(PENALTY_SPOT_Z),
    PENALTY_ARC_RADIUS * pxPerMeterX,
    PENALTY_ARC_RADIUS * pxPerMeterZ,
    0,
    Math.PI / 2 - halfArc,
    Math.PI / 2 + halfArc
  );
  ctx.stroke();

  // Corner arcs
  const cornerR = 1.0;
  ctx.beginPath();
  ctx.ellipse(wx(-pitchHalfWidth), wz(0), cornerR * pxPerMeterX, cornerR * pxPerMeterZ, 0, 0, Math.PI / 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(wx(pitchHalfWidth), wz(0), cornerR * pxPerMeterX, cornerR * pxPerMeterZ, 0, Math.PI / 2, Math.PI);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(8, maxAnisotropy);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates an unmistakable procedural Telstar-inspired truncated-icosahedron ball texture
 * (12 dark pentagons + 20 white hexagonal panels + crisp seams + accent stripe)
 * projected directly in spherical coordinates so spin is crystal-clear in flight & slow-mo.
 */
export function createBallTexture(): THREE.CanvasTexture {
  const w = 1024;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(w, h);
  const data = img.data;

  // 12 vertices of a regular icosahedron = centers of the 12 black pentagons
  const phi = (1 + Math.sqrt(5)) / 2;
  const rawVerts: [number, number, number][] = [
    [0, 1, phi],
    [0, -1, phi],
    [0, 1, -phi],
    [0, -1, -phi],
    [1, phi, 0],
    [-1, phi, 0],
    [1, -phi, 0],
    [-1, -phi, 0],
    [phi, 0, 1],
    [-phi, 0, 1],
    [phi, 0, -1],
    [-phi, 0, -1],
  ];
  const pentCenters = rawVerts.map(([x, y, z]) => {
    const l = Math.hypot(x, y, z);
    return [x / l, y / l, z / l] as [number, number, number];
  });

  // Angular radius of pentagon on truncated icosahedron: ~0.375 rad -> cos ≈ 0.930
  const pentCos = Math.cos(0.378);
  const pentSeamCos = Math.cos(0.398);

  for (let py = 0; py < h; py++) {
    const v = (py + 0.5) / h;
    const theta = v * Math.PI; // 0 (north pole) to pi (south pole)
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);

    for (let px = 0; px < w; px++) {
      const u = (px + 0.5) / w;
      const az = u * Math.PI * 2;
      const nx = sinT * Math.cos(az);
      const ny = cosT;
      const nz = sinT * Math.sin(az);

      // Find nearest two pentagon centers (for Voronoi hexagon-hexagon seam lines)
      let d1 = -2;
      let d2 = -2;
      let idx1 = 0;
      for (let i = 0; i < 12; i++) {
        const c = pentCenters[i];
        const d = nx * c[0] + ny * c[1] + nz * c[2];
        if (d > d1) {
          d2 = d1;
          d1 = d;
          idx1 = i;
        } else if (d > d2) {
          d2 = d;
        }
      }

      let r = 246;
      let g = 248;
      let b = 250;

      if (d1 > pentCos) {
        // Dark matte pentagon (give two opposite pentagons a crisp crimson/cyan accent for instant axis readability)
        if (idx1 === 0 || idx1 === 3) {
          r = 215;
          g = 46;
          b = 58;
        } else {
          r = 24;
          g = 28;
          b = 34;
        }
      } else if (d1 > pentSeamCos) {
        // Pentagon border seam
        r = 120;
        g = 128;
        b = 136;
      } else if (d1 - d2 < 0.017) {
        // Hexagon-to-hexagon panel seam
        r = 165;
        g = 172;
        b = 180;
      } else {
        // Subtle leather panel shading
        const shade = 242 + Math.round((d1 - 0.5) * 14);
        r = Math.min(252, Math.max(228, shade));
        g = Math.min(253, Math.max(230, shade + 1));
        b = Math.min(255, Math.max(232, shade + 2));
      }

      const off = (py * w + px) * 4;
      data[off] = r;
      data[off + 1] = g;
      data[off + 2] = b;
      data[off + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

const jerseyCache = new Map<string, THREE.CanvasTexture>();

export interface JerseyTextureSpec {
  primary: string;
  secondary: string;
  numberColor: string;
  pattern: KitPattern;
  squadNumber?: number;
}

/**
 * Generates a crisp procedural team jersey CanvasTexture with kit pattern, collar trim,
 * and squad number (cached by kit + number).
 */
export function createJerseyTexture(spec: JerseyTextureSpec): THREE.CanvasTexture {
  const key = `${spec.primary}|${spec.secondary}|${spec.numberColor}|${spec.pattern}|${spec.squadNumber ?? ''}`;
  const cached = jerseyCache.get(key);
  if (cached) return cached;

  const w = 256;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // Base jersey primary
  ctx.fillStyle = spec.primary;
  ctx.fillRect(0, 0, w, h);

  if (spec.pattern === 'stripes') {
    ctx.fillStyle = spec.secondary;
    const stripeW = w / 8;
    for (let i = 0; i < 8; i += 2) {
      ctx.fillRect(i * stripeW, 0, stripeW, h);
    }
  } else if (spec.pattern === 'hoops') {
    ctx.fillStyle = spec.secondary;
    const hoopH = h / 7;
    for (let i = 1; i < 7; i += 2) {
      ctx.fillRect(0, i * hoopH, w, hoopH);
    }
  } else if (spec.pattern === 'shoulders') {
    ctx.fillStyle = spec.secondary;
    ctx.fillRect(0, 0, w, 46);
    // Subtle chest accent band
    ctx.globalAlpha = 0.9;
    ctx.fillRect(0, 46, w, 6);
    ctx.globalAlpha = 1;
  }

  // Collar trim & hem
  ctx.fillStyle = spec.secondary;
  ctx.fillRect(0, 0, w, 16);
  ctx.fillRect(0, h - 10, w, 10);

  // Subtle fabric shading gradient
  const shade = ctx.createLinearGradient(0, 0, 0, h);
  shade.addColorStop(0, 'rgba(255,255,255,0.12)');
  shade.addColorStop(0.5, 'rgba(0,0,0,0)');
  shade.addColorStop(1, 'rgba(0,0,0,0.20)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, w, h);

  // Squad number on back & small crest/number on chest (Cylinder/Capsule UV wraps around Y)
  if (spec.squadNumber !== undefined) {
    const numStr = String(spec.squadNumber);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Back number (u ~ 0.75 or 0.25 depending on facing; render bold on both front-chest & back)
    ctx.font = '800 72px Inter, Arial, sans-serif';
    ctx.lineWidth = 6;
    ctx.strokeStyle = 'rgba(0,0,0,0.45)';
    ctx.strokeText(numStr, w * 0.75, h * 0.52);
    ctx.fillStyle = spec.numberColor;
    ctx.fillText(numStr, w * 0.75, h * 0.52);

    // Chest small number + subtle sponsor stripe
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(w * 0.12, h * 0.48, w * 0.26, 22);
    ctx.font = '700 28px Inter, Arial, sans-serif';
    ctx.lineWidth = 3;
    ctx.strokeText(numStr, w * 0.25, h * 0.34);
    ctx.fillStyle = spec.numberColor;
    ctx.fillText(numStr, w * 0.25, h * 0.34);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  jerseyCache.set(key, tex);
  return tex;
}
