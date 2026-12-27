import { BALL_RADIUS, GOAL_DEPTH, GOAL_HEIGHT, GOAL_WIDTH } from './constants';
import { BallState } from './ballPhysics';
import { Vec3, clamp } from './vec3';

/**
 * Headless Verlet particle-constraint goal net simulation (zero Three.js dependencies).
 * Covers top, back, left, and right panels welded seamlessly at shared edges.
 * Uses flat typed arrays so Three.js can bind directly with zero per-frame allocations.
 */
export class VerletGoalNet {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly particleCount: number;

  // Flat XYZ arrays for zero-allocation GPU upload
  readonly positions: Float32Array;
  readonly prevPositions: Float32Array;
  readonly restPositions: Float32Array;
  readonly pinned: Uint8Array;

  // Constraint arrays (structural + light shear)
  readonly constraintA: Uint16Array;
  readonly constraintB: Uint16Array;
  readonly constraintRest: Float32Array;
  readonly constraintStiffness: Float32Array;
  readonly constraintCount: number;

  // Precomputed rendering index buffers (cords + subtle cloth triangles)
  readonly lineIndices: Uint16Array;
  readonly triIndices: Uint16Array;

  readonly halfWidth = GOAL_WIDTH / 2;
  readonly height = GOAL_HEIGHT;
  readonly depth = GOAL_DEPTH;

  constructor(nx = 32, ny = 12, nz = 10) {
    this.nx = nx;
    this.ny = ny;
    this.nz = nz;

    const posList: number[] = [];
    const pinList: number[] = [];
    const vertexMap = new Map<string, number>();

    const getOrAddVertex = (ix: number, iy: number, iz: number, isPinned: boolean): number => {
      const key = `${ix},${iy},${iz}`;
      const existing = vertexMap.get(key);
      if (existing !== undefined) {
        if (isPinned) pinList[existing] = 1;
        return existing;
      }
      const x = -this.halfWidth + (ix / nx) * GOAL_WIDTH;
      const y = (iy / ny) * this.height;
      const z = -(iz / nz) * this.depth;
      const idx = posList.length / 3;
      posList.push(x, y, z);
      pinList.push(isPinned ? 1 : 0);
      vertexMap.set(key, idx);
      return idx;
    };

    const constraintsA: number[] = [];
    const constraintsB: number[] = [];
    const constraintsStiff: number[] = [];
    const constraintSeen = new Set<number>();

    const addConstraint = (a: number, b: number, stiffness: number): void => {
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = lo * 65536 + hi;
      if (constraintSeen.has(key)) return;
      constraintSeen.add(key);
      constraintsA.push(lo);
      constraintsB.push(hi);
      constraintsStiff.push(stiffness);
    };

    const lines: number[] = [];
    const lineSeen = new Set<number>();
    const addLine = (a: number, b: number): void => {
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = lo * 65536 + hi;
      if (lineSeen.has(key)) return;
      lineSeen.add(key);
      lines.push(lo, hi);
    };

    const tris: number[] = [];

    const buildPanel = (
      uCount: number,
      vCount: number,
      gridIdx: (iu: number, iv: number) => [number, number, number],
      isPinnedFn: (ix: number, iy: number, iz: number) => boolean
    ): void => {
      const grid: number[][] = [];
      for (let iu = 0; iu <= uCount; iu++) {
        const col: number[] = [];
        for (let iv = 0; iv <= vCount; iv++) {
          const [ix, iy, iz] = gridIdx(iu, iv);
          col.push(getOrAddVertex(ix, iy, iz, isPinnedFn(ix, iy, iz)));
        }
        grid.push(col);
      }

      for (let iu = 0; iu <= uCount; iu++) {
        for (let iv = 0; iv <= vCount; iv++) {
          const v00 = grid[iu][iv];
          if (iu < uCount) {
            const v10 = grid[iu + 1][iv];
            addConstraint(v00, v10, 0.92);
            addLine(v00, v10);
          }
          if (iv < vCount) {
            const v01 = grid[iu][iv + 1];
            addConstraint(v00, v01, 0.92);
            addLine(v00, v01);
          }
          if (iu < uCount && iv < vCount) {
            const v10 = grid[iu + 1][iv];
            const v01 = grid[iu][iv + 1];
            const v11 = grid[iu + 1][iv + 1];
            // Light shear constraints
            addConstraint(v00, v11, 0.35);
            addConstraint(v10, v01, 0.35);
            tris.push(v00, v10, v11, v00, v11, v01);
          }
        }
      }
    };

    const isPinnedVertex = (ix: number, iy: number, iz: number): boolean => {
      // Front frame (left post, right post, crossbar)
      if (iz === 0 && (ix === 0 || ix === nx || iy === ny)) return true;
      // Ground anchor line behind and along sides of goal
      if (iy === 0 && (iz === nz || ix === 0 || ix === nx)) return true;
      // Top rear stanchion corners (holds box-net shape cleanly)
      if (iy === ny && iz === nz && (ix === 0 || ix === nx || ix === Math.floor(nx / 2))) {
        return true;
      }
      return false;
    };

    // 1. Back panel (iz = nz)
    buildPanel(nx, ny, (iu, iv) => [iu, iv, nz], isPinnedVertex);
    // 2. Top panel (iy = ny)
    buildPanel(nx, nz, (iu, iv) => [iu, ny, iv], isPinnedVertex);
    // 3. Left side panel (ix = 0)
    buildPanel(nz, ny, (iu, iv) => [0, iv, iu], isPinnedVertex);
    // 4. Right side panel (ix = nx)
    buildPanel(nz, ny, (iu, iv) => [nx, iv, iu], isPinnedVertex);

    this.particleCount = posList.length / 3;
    this.positions = new Float32Array(posList);
    this.prevPositions = new Float32Array(posList);
    this.restPositions = new Float32Array(posList);
    this.pinned = new Uint8Array(pinList);

    this.constraintCount = constraintsA.length;
    this.constraintA = new Uint16Array(constraintsA);
    this.constraintB = new Uint16Array(constraintsB);
    this.constraintStiffness = new Float32Array(constraintsStiff);
    this.constraintRest = new Float32Array(this.constraintCount);

    for (let c = 0; c < this.constraintCount; c++) {
      const a3 = this.constraintA[c] * 3;
      const b3 = this.constraintB[c] * 3;
      const dx = this.restPositions[b3] - this.restPositions[a3];
      const dy = this.restPositions[b3 + 1] - this.restPositions[a3 + 1];
      const dz = this.restPositions[b3 + 2] - this.restPositions[a3 + 2];
      this.constraintRest[c] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    this.lineIndices = new Uint16Array(lines);
    this.triIndices = new Uint16Array(tris);
  }

  reset(): void {
    this.positions.set(this.restPositions);
    this.prevPositions.set(this.restPositions);
  }

  /**
   * Steps Verlet cloth integration, solves constraints (6 iterations), and resolves
   * ball-to-net collision inside the substep loop with momentum transfer & damping.
   * Returns peak impact speed against the net (0 if no contact) for net swish audio.
   */
  step(
    dt: number,
    gravity: number,
    wind: Vec3,
    ball: BallState,
    prevBallPos: Vec3,
    iterations = 6
  ): number {
    const n = this.particleCount;
    const pos = this.positions;
    const prev = this.prevPositions;
    const rest = this.restPositions;
    const pinned = this.pinned;

    const damping = 0.974;
    const dtSq = dt * dt;
    const windAccX = wind.x * 0.25;
    const windAccZ = wind.z * 0.25;
    const netGravity = -gravity * 0.48; // lightweight nylon cord feel
    const maxDisp = 0.22; // hard numerical stability bound per substep

    // 1. Verlet integration
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      if (pinned[i]) {
        pos[i3] = rest[i3];
        pos[i3 + 1] = rest[i3 + 1];
        pos[i3 + 2] = rest[i3 + 2];
        prev[i3] = rest[i3];
        prev[i3 + 1] = rest[i3 + 1];
        prev[i3 + 2] = rest[i3 + 2];
        continue;
      }

      const x = pos[i3];
      const y = pos[i3 + 1];
      const z = pos[i3 + 2];

      let vx = (x - prev[i3]) * damping;
      let vy = (y - prev[i3 + 1]) * damping;
      let vz = (z - prev[i3 + 2]) * damping;

      // Clamp particle velocity per step to guarantee boundedness on 35+ m/s hits
      const vLenSq = vx * vx + vy * vy + vz * vz;
      if (vLenSq > maxDisp * maxDisp) {
        const s = maxDisp / Math.sqrt(vLenSq);
        vx *= s;
        vy *= s;
        vz *= s;
      }

      prev[i3] = x;
      prev[i3 + 1] = y;
      prev[i3 + 2] = z;

      pos[i3] = x + vx + windAccX * dtSq;
      pos[i3 + 1] = Math.max(0.0, y + vy + netGravity * dtSq);
      pos[i3 + 2] = z + vz + windAccZ * dtSq;
    }

    // 2. Quick broad-phase check around goal box before detailed ball-net interaction
    const margin = 0.75;
    const ballNearGoal =
      ball.pos.z < margin &&
      ball.pos.z > -(this.depth + margin + 0.8) &&
      Math.abs(ball.pos.x) < this.halfWidth + margin &&
      ball.pos.y < this.height + margin;

    let netImpactSpeed = 0;

    // 3. Constraint relaxation + substep ball collision
    const cCount = this.constraintCount;
    const cA = this.constraintA;
    const cB = this.constraintB;
    const cRest = this.constraintRest;
    const cStiff = this.constraintStiffness;

    // Effective collision radius exceeds half cell diagonal (~0.16m) so the ball never slips through mesh holes
    const collideRadius = BALL_RADIUS + 0.085;
    const collideRadiusSq = collideRadius * collideRadius;

    let totalPushX = 0;
    let totalPushY = 0;
    let totalPushZ = 0;
    let hitCount = 0;

    // Pre-sweep ball segment against net particles once per substep, then reinforce inside relaxation
    const segDx = ball.pos.x - prevBallPos.x;
    const segDy = ball.pos.y - prevBallPos.y;
    const segDz = ball.pos.z - prevBallPos.z;
    const segLenSq = segDx * segDx + segDy * segDy + segDz * segDz;

    for (let iter = 0; iter < iterations; iter++) {
      if (ballNearGoal) {
        for (let i = 0; i < n; i++) {
          const i3 = i * 3;
          const px = pos[i3];
          const py = pos[i3 + 1];
          const pz = pos[i3 + 2];

          // Closest point on ball sweep segment [prevBallPos, ball.pos]
          let t = 1;
          if (segLenSq > 1e-9) {
            t = clamp(
              ((px - prevBallPos.x) * segDx +
                (py - prevBallPos.y) * segDy +
                (pz - prevBallPos.z) * segDz) /
                segLenSq,
              0,
              1
            );
          }
          const bx = prevBallPos.x + segDx * t;
          const by = prevBallPos.y + segDy * t;
          const bz = prevBallPos.z + segDz * t;

          const dx = px - bx;
          const dy = py - by;
          const dz = pz - bz;
          const dSq = dx * dx + dy * dy + dz * dz;

          if (dSq < collideRadiusSq) {
            const dist = Math.sqrt(dSq);
            let nx: number;
            let ny: number;
            let nz: number;
            if (dist > 1e-6) {
              nx = dx / dist;
              ny = dy / dist;
              nz = dz / dist;
            } else {
              // Push particle along ball travel direction if nearly coincident
              const vMag = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
              if (vMag > 1e-4) {
                nx = ball.vel.x / vMag;
                ny = ball.vel.y / vMag;
                nz = ball.vel.z / vMag;
              } else {
                nx = 0;
                ny = 0;
                nz = -1;
              }
            }

            const overlap = collideRadius - dist;
            if (!pinned[i]) {
              // Particle yields outward to pocket the ball smoothly and propagate a ripple
              const nodeMove = overlap * 0.82;
              pos[i3] = px + nx * nodeMove;
              pos[i3 + 1] = Math.max(0.0, py + ny * nodeMove);
              pos[i3 + 2] = pz + nz * nodeMove;
              if (iter === 0) {
                // Inject slight momentum into Verlet velocity so ripple waves travel across mesh
                prev[i3] -= ball.vel.x * dt * 0.18;
                prev[i3 + 1] -= ball.vel.y * dt * 0.18;
                prev[i3 + 2] -= ball.vel.z * dt * 0.18;
              }
            }

            // Accumulate opposing reaction force on ball
            if (iter === 0) {
              totalPushX -= nx * overlap;
              totalPushY -= ny * overlap;
              totalPushZ -= nz * overlap;
              hitCount++;
            }
          }
        }
      }

      // Distance constraints
      for (let c = 0; c < cCount; c++) {
        const ia = cA[c];
        const ib = cB[c];
        const pinA = pinned[ia];
        const pinB = pinned[ib];
        if (pinA && pinB) continue;

        const a3 = ia * 3;
        const b3 = ib * 3;
        const dx = pos[b3] - pos[a3];
        const dy = pos[b3 + 1] - pos[a3 + 1];
        const dz = pos[b3 + 2] - pos[a3 + 2];
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist < 1e-7) continue;

        const diff = ((dist - cRest[c]) / dist) * cStiff[c];
        const ox = dx * diff;
        const oy = dy * diff;
        const oz = dz * diff;

        if (!pinA && !pinB) {
          pos[a3] += ox * 0.5;
          pos[a3 + 1] = Math.max(0.0, pos[a3 + 1] + oy * 0.5);
          pos[a3 + 2] += oz * 0.5;
          pos[b3] -= ox * 0.5;
          pos[b3 + 1] = Math.max(0.0, pos[b3 + 1] - oy * 0.5);
          pos[b3 + 2] -= oz * 0.5;
        } else if (!pinA) {
          pos[a3] += ox;
          pos[a3 + 1] = Math.max(0.0, pos[a3 + 1] + oy);
          pos[a3 + 2] += oz;
        } else {
          pos[b3] -= ox;
          pos[b3 + 1] = Math.max(0.0, pos[b3 + 1] - oy);
          pos[b3 + 2] -= oz;
        }
      }
    }

    // 4. Energy transfer & damping back onto the ball so it pockets and settles cleanly inside the goal
    if (hitCount > 0) {
      const speed = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
      netImpactSpeed = speed;

      const avgX = totalPushX / hitCount;
      const avgY = totalPushY / hitCount;
      const avgZ = totalPushZ / hitCount;
      const pushMag = Math.hypot(avgX, avgY, avgZ);

      if (pushMag > 1e-6) {
        const pnx = avgX / pushMag;
        const pny = avgY / pushMag;
        const pnz = avgZ / pushMag;

        // Gentle positional separation + highly inelastic nylon cord absorption
        const corr = Math.min(pushMag * 0.25, 0.015);
        ball.pos.x += pnx * corr;
        ball.pos.y = Math.max(BALL_RADIUS, ball.pos.y + pny * corr);
        ball.pos.z += pnz * corr;

        const vn = ball.vel.x * pnx + ball.vel.y * pny + ball.vel.z * pnz;
        if (vn < 0) {
          // Highly inelastic nylon pocket: absorbs almost all normal velocity with subtle drop-back
          const rebound = Math.min(-vn * 0.035, 0.65);
          const deltaVn = -vn + rebound;
          ball.vel.x += pnx * deltaVn;
          ball.vel.y += pny * deltaVn;
          ball.vel.z += pnz * deltaVn;
        }
      }

      // Strong cord drag damping on linear & angular velocity so ball settles cleanly inside goal
      const linDamp = Math.pow(0.004, dt * 12);
      ball.vel.x *= linDamp;
      ball.vel.y *= linDamp;
      ball.vel.z *= linDamp;
      ball.omega.x *= 0.82;
      ball.omega.y *= 0.82;
      ball.omega.z *= 0.82;

      // Hard outer net envelope clamp ONLY when the ball entered the goal interior so extreme 35+ m/s
      // shots pocket deep without bursting out, while balls outside the net are never pulled inward.
      const ballInsideGoalMouth =
        prevBallPos.z < -0.05 &&
        Math.abs(prevBallPos.x) < this.halfWidth &&
        prevBallPos.y < this.height;
      if (ballInsideGoalMouth) {
        const maxBackZ = -(this.depth + 0.32);
        if (ball.pos.z < maxBackZ) {
          ball.pos.z = maxBackZ;
          if (ball.vel.z < 0) ball.vel.z *= -0.06;
        }
        const maxSideX = this.halfWidth + 0.24;
        if (ball.pos.x < -maxSideX) {
          ball.pos.x = -maxSideX;
          if (ball.vel.x < 0) ball.vel.x *= -0.06;
        } else if (ball.pos.x > maxSideX) {
          ball.pos.x = maxSideX;
          if (ball.vel.x > 0) ball.vel.x *= -0.06;
        }
        const maxTopY = this.height + 0.2;
        if (ball.pos.y > maxTopY) {
          ball.pos.y = maxTopY;
          if (ball.vel.y > 0) ball.vel.y *= -0.06;
        }
      }
    }

    return netImpactSpeed;
  }
}
