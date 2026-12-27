import {
  computeKickLaunch,
  createBallState,
  KickParameters,
  stepBallRK4,
} from '../physics/ballPhysics';
import { resolveGroundCollision } from '../physics/collisions';
import {
  BALL_RADIUS,
  EnvironmentConfig,
  FootSurfaceId,
  GOAL_WIDTH,
} from '../physics/constants';

const GOAL_HALF_WIDTH = GOAL_WIDTH * 0.5;
import { Vec3, clamp, cloneV3, normalize, sub, v3 } from '../physics/vec3';
import { ContactWidgetState } from '../ui/contactWidget';

export interface SwipePoint {
  x: number;
  y: number;
  t: number; // ms timestamp
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface GoalScreenProjection {
  ball: { x: number; y: number };
  goalCenter: { x: number; y: number };
  leftPost: { x: number; y: number };
  rightPost: { x: number; y: number };
  crossbarY: number;
  groundY: number;
}

export type SwipeShotStyle = 'CURL L' | 'CURL R' | 'KNUCKLE' | 'DIP' | 'LOW';

export interface SwipeAnalysis {
  valid: boolean;
  cancelled: boolean;
  goalTarget: Vec3;
  curl: number; // [-1, 1]: +1 bends LEFT (-X), -1 bends RIGHT (+X)
  power: number; // [0.35, 1.0]
  shotStyle: SwipeShotStyle;
  contact: ContactWidgetState;
  rawBowPx: number;
  upwardPx: number;
  peakSpeedPxS: number;
}

export interface SolvedSwipeKick {
  analysis: SwipeAnalysis;
  aimTarget: Vec3;
  previewLanding: Vec3;
  converged: boolean;
}

function isFinitePoint(p: SwipePoint): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.t);
}

/**
 * Strips tiny Android touchscreen lift-off jitter from the tail of a swipe path.
 */
function sanitizeSwipePoints(raw: SwipePoint[]): SwipePoint[] {
  const clean: SwipePoint[] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    if (!p || !isFinitePoint(p)) continue;
    if (clean.length > 0) {
      const prev = clean[clean.length - 1];
      if (Math.hypot(p.x - prev.x, p.y - prev.y) < 0.5 && p.t - prev.t < 4) {
        continue;
      }
    }
    clean.push(p);
  }

  // Trim Android finger-lift micro-rollback jitter in the final 16ms (only when tiny AND reversing)
  if (clean.length >= 4) {
    const lastT = clean[clean.length - 1].t;
    while (clean.length >= 4) {
      const prev = clean[clean.length - 3];
      const a = clean[clean.length - 2];
      const b = clean[clean.length - 1];
      const v1x = a.x - prev.x;
      const v1y = a.y - prev.y;
      const v2x = b.x - a.x;
      const v2y = b.y - a.y;
      const stepDist = Math.hypot(v2x, v2y);
      const reverses = v1x * v2x + v1y * v2y < 0;
      if (lastT - a.t <= 16 && stepDist < 5.0 && reverses) {
        clean.pop();
      } else {
        break;
      }
    }
  }

  return clean;
}

/**
 * Converts a 2D touch/mouse swipe path into intuitive, physics-authentic free-kick parameters:
 * - Swipe endpoint X -> horizontal spot on the goal line (aligned to projected posts)
 * - Swipe upward travel -> ergonomic target height on goal plane (generous vertical travel!)
 * - Swipe curvature (bow right -> curve left; bow left -> curve right) -> real sidespin + foot surface
 * - Straight fast swipe -> dead-center laces Knuckleball (low spin, drag-crisis wobble)
 * - Short low swipe -> low driven / under-wall strike
 * - Dragging back down toward start -> cleanly cancels without firing
 */
export function analyzeSwipeGesture(
  rawPoints: SwipePoint[],
  viewport: ViewportSize,
  proj: GoalScreenProjection,
  spotPos: Vec3,
  preferredFoot: 'right' | 'left'
): SwipeAnalysis {
  const fallbackContact: ContactWidgetState = {
    strikeOffset: { x: 0, y: 0 },
    brush: { x: 0, y: 0.005 },
    footSurface: 'laces',
  };

  const invalidResult = (cancelled: boolean): SwipeAnalysis => ({
    valid: false,
    cancelled,
    goalTarget: v3(0, 1.2, 0),
    curl: 0,
    power: 0.72,
    shotStyle: 'DIP',
    contact: fallbackContact,
    rawBowPx: 0,
    upwardPx: 0,
    peakSpeedPxS: 0,
  });

  const points = sanitizeSwipePoints(rawPoints);
  if (points.length < 2) {
    return invalidResult(false);
  }

  const start = points[0];
  const end = points[points.length - 1];
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const upwardPx = -dy;
  const chordLen = Math.hypot(dx, dy);

  // Measure path length, active motion speed (ignoring stationary aim-hold pauses),
  // max upward excursion (for drag-back cancel), and peak swipe speed
  let pathLen = 0;
  let activeDist = 0;
  let activeTimeS = 0;
  let maxUpward = 0;
  let peakSpeedPxS = 0;

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    pathLen += segLen;
    const up = start.y - b.y;
    if (up > maxUpward) maxUpward = up;

    const dtMs = b.t - a.t;
    if (dtMs >= 6 && segLen >= 2) {
      const spd = segLen / (dtMs / 1000);
      if (spd > peakSpeedPxS && spd < 6500) {
        peakSpeedPxS = spd;
      }
      if (dtMs <= 160 && spd >= 65) {
        activeDist += segLen;
        activeTimeS += dtMs / 1000;
      }
    }
  }

  // Drag-back-to-cancel check: user swiped up, then pulled finger back down
  if (maxUpward >= 64 && upwardPx < maxUpward * 0.48) {
    return invalidResult(true);
  }

  // Minimum upward gesture threshold prevents accidental taps from shooting
  if (upwardPx < 34 || chordLen < 40) {
    return invalidResult(false);
  }

  const totalDurationS = clamp((end.t - start.t) / 1000, 0.05, 2.5);
  const avgSpeedPxS = activeTimeS >= 0.025 ? activeDist / activeTimeS : pathLen / totalDurationS;
  if (peakSpeedPxS <= 0) peakSpeedPxS = avgSpeedPxS;

  // --- 1. Horizontal goal-plane target aligned directly with projected goalposts ---
  const signedPostSpan = proj.rightPost.x - proj.leftPost.x;
  const postSpanPx = Math.max(44, Math.abs(signedPostSpan));
  const goalCenterX = 0.5 * (proj.leftPost.x + proj.rightPost.x);
  const postSign = signedPostSpan < -1 ? -1 : 1;
  const normGoalX = ((end.x - goalCenterX) * postSign) / (postSpanPx * 0.5);
  const targetX = clamp(normGoalX * GOAL_HALF_WIDTH, -8.5, 8.5);

  // --- 2. Ball-anchored ergonomic vertical target (consistent even when thumb starts below/near ball) ---
  const safeH = Math.max(240, viewport.height);
  const refSpanPx = clamp(safeH * 0.44, 145, 275);
  let heightAnchorY = start.y;
  if (Number.isFinite(proj.ball.y) && proj.ball.y > 80 && proj.ball.y <= safeH + 80) {
    const aboveBallPx = proj.ball.y - start.y;
    if (aboveBallPx <= 50) {
      heightAnchorY = proj.ball.y;
    } else {
      const blend = clamp((aboveBallPx - 50) / 80, 0, 1);
      heightAnchorY = proj.ball.y * (1 - blend) + start.y * blend;
    }
  }
  const heightUpwardPx = Math.max(0, heightAnchorY - end.y);
  const heightRatio = clamp((heightUpwardPx - 36) / refSpanPx, 0, 1.48);
  const targetY = clamp(0.20 + heightRatio * 2.28, 0.18, 4.1);

  // --- 3. Signed curvature (bow) relative to chord start -> end ---
  // Screen coords: +X right, +Y down. For upward chord u = (ux, uy) with uy < 0,
  // right-hand normal is n = (-uy, ux) pointing right (+X).
  const ux = dx / chordLen;
  const uy = dy / chordLen;
  const nx = -uy;
  const ny = ux;

  let maxAbsPerp = 0;
  let signedMaxPerp = 0;
  let sumPerp = 0;
  let countPerp = 0;

  for (let i = 1; i < points.length - 1; i++) {
    const rx = points[i].x - start.x;
    const ry = points[i].y - start.y;
    const along = (rx * ux + ry * uy) / chordLen;
    if (along < 0.06 || along > 0.94) continue;
    const perp = rx * nx + ry * ny;
    sumPerp += perp;
    countPerp++;
    const absP = Math.abs(perp);
    if (absP > maxAbsPerp) {
      maxAbsPerp = absP;
      signedMaxPerp = perp;
    }
  }

  const meanPerp = countPerp > 0 ? sumPerp / countPerp : 0;
  const rawBowPx = 0.65 * signedMaxPerp + 0.35 * meanPerp;
  const bowRatio = rawBowPx / Math.max(chordLen, 100);

  // Clean deadzone so intentional straight swipes produce genuine low-spin knuckleballs
  const deadzone = 0.055;
  let curl = 0;
  if (Math.abs(bowRatio) > deadzone) {
    curl = Math.sign(bowRatio) * clamp((Math.abs(bowRatio) - deadzone) / 0.27, 0, 1);
  }

  // --- 4. Viewport-normalized power calculation (handles fast flicks AND careful drag-and-aim) ---
  const distM = Math.hypot(spotPos.x, spotPos.z);
  const distNorm = clamp((distM - 18) / 18, 0, 1);
  const baseDistPower = 0.67 + distNorm * 0.22; // ~0.67 at 18m -> ~0.89 at 36m

  // Normalize swipe speed by ergonomic vertical span so power feels identical across phone sizes & orientations
  const effectiveSpeed = 0.55 * peakSpeedPxS + 0.45 * avgSpeedPxS;
  const speedSpansPerS = effectiveSpeed / refSpanPx;
  const speedNorm = clamp((speedSpansPerS - 1.4) / 6.8, 0, 1);

  let power: number;
  if (targetY < 0.62) {
    // Low under-wall / grass-cutter shot: brisk enough to slip under jumping boots
    power = clamp(0.38 + speedNorm * 0.22 + distNorm * 0.14, 0.38, 0.72);
  } else {
    // Sweet-spot baseline modulated gently by swipe energy & distance
    const speedDelta = (speedNorm - 0.42) * 0.22;
    const curveBoost = Math.abs(curl) > 0.75 && distM > 29 ? 0.06 : 0;
    const knuckleBoost = Math.abs(curl) < 0.04 && (speedNorm > 0.34 || distM >= 24) ? 0.06 : 0;
    power = clamp(baseDistPower + speedDelta + curveBoost + knuckleBoost, 0.44, 0.96);
  }

  // --- 5. Map (curl, power, targetY, preferredFoot) -> real 3D foot contact ---
  let footSurface: FootSurfaceId;
  let strikeOffset: { x: number; y: number };
  let brush: { x: number; y: number };
  let shotStyle: SwipeShotStyle;

  const absCurl = Math.abs(curl);

  if (targetY < 0.62 && absCurl < 0.65) {
    // Cheeky low driven / under-wall strike
    footSurface = 'instep';
    strikeOffset = { x: curl * 0.24, y: 0.05 };
    brush = { x: curl * 0.36, y: 0.095 };
    shotStyle = 'LOW';
  } else if (absCurl < 0.04) {
    // Straight swipe: fast or mid/long range = Knuckleball rocket, gentle close = Topspin dipper
    if (power >= 0.70 || distM >= 23.5) {
      footSurface = 'laces';
      strikeOffset = { x: 0, y: 0 };
      brush = { x: 0, y: 0.005 };
      shotStyle = 'KNUCKLE';
    } else {
      footSurface = 'instep';
      strikeOffset = { x: 0, y: -0.14 };
      brush = { x: 0, y: 0.44 };
      shotStyle = 'DIP';
    }
  } else {
    // Curved free kick!
    // Outside-boot trivela when bending away from kicker's natural instep side (e.g. Roberto Carlos!)
    const isOutsideBend =
      (preferredFoot === 'left' && curl > 0.38) ||
      (preferredFoot === 'right' && curl < -0.38);

    // Concave curl curve makes moderate finger curves feel immediately responsive & whippy
    const shapedCurl = Math.sign(curl) * Math.pow(absCurl, 0.8);
    const absShaped = Math.abs(shapedCurl);

    footSurface = isOutsideBend ? 'outside' : 'instep';
    strikeOffset = {
      x: clamp(shapedCurl * 0.33, -0.34, 0.34),
      y: targetY < 0.65 ? 0.03 : isOutsideBend ? -0.10 : -0.14,
    };

    const brushY =
      targetY < 0.65
        ? 0.09
        : isOutsideBend
          ? 0.20 + (1 - absShaped) * 0.12
          : 0.34 + (1 - absShaped * 0.35) * 0.12;

    brush = {
      x: clamp(shapedCurl * 0.56, -0.58, 0.58),
      y: clamp(brushY, 0.08, 0.46),
    };
    shotStyle = curl > 0 ? 'CURL L' : 'CURL R';
  }

  return {
    valid: true,
    cancelled: false,
    goalTarget: v3(targetX, targetY, 0),
    curl,
    power,
    shotStyle,
    contact: {
      strikeOffset,
      brush,
      footSurface,
    },
    rawBowPx,
    upwardPx,
    peakSpeedPxS,
  };
}

/**
 * Simulates a single fast RK4 flight until the ball crosses z = 0 (goal plane),
 * with knuckleball wobble disabled (so real flight still retains authentic knuckle unpredictability).
 */
function predictGoalPlaneCrossing(
  spotPos: Vec3,
  aimTarget: Vec3,
  contact: ContactWidgetState,
  power: number,
  calmEnv: EnvironmentConfig
): { x: number; y: number; reachedGoal: boolean } {
  const aimDir = normalize(sub(aimTarget, spotPos));
  const params: KickParameters = {
    aimDir,
    strikeOffset: contact.strikeOffset,
    brush: contact.brush,
    footSurface: contact.footSurface,
    power,
  };
  const launch = computeKickLaunch(params);
  const ball = createBallState(spotPos, 0);
  ball.vel = cloneV3(launch.vel0);
  ball.omega = cloneV3(launch.omega0);
  ball.grounded = false;
  ball.inFlight = true;

  // 1/90s RK4 step is super fast (<0.03ms per rollout) and accurate to <2cm vs 240Hz
  const dt = 1 / 90;
  const maxSteps = 340;

  for (let i = 0; i < maxSteps; i++) {
    const prev = cloneV3(ball.pos);
    stepBallRK4(ball, dt, calmEnv, false);
    resolveGroundCollision(ball, prev, dt, calmEnv.gravity);

    if (prev.z > 0 && ball.pos.z <= 0) {
      const denom = prev.z - ball.pos.z;
      const frac = denom > 1e-6 ? prev.z / denom : 1;
      return {
        x: prev.x + (ball.pos.x - prev.x) * frac,
        y: prev.y + (ball.pos.y - prev.y) * frac,
        reachedGoal: true,
      };
    }

    if (ball.vel.z >= 0 && ball.flightTime > 0.3) {
      break;
    }
  }

  return { x: ball.pos.x, y: ball.pos.y, reachedGoal: false };
}

/**
 * Solves the physical launch `aimTarget` on z = 0 so that under real RK4 gravity,
 * aerodynamic drag, and Magnus curve, the ball crosses the goal plane at `desiredGoal`.
 *
 * Uses zero wind inside the solver so scenario wind genuinely deflects shots and stays a real skill factor.
 */
export function solveAimTargetForGoalPoint(
  spotPos: Vec3,
  desiredGoal: Vec3,
  contact: ContactWidgetState,
  power: number,
  env: EnvironmentConfig,
  curlHint = 0
): { aimTarget: Vec3; previewLanding: Vec3; converged: boolean } {
  const calmEnv: EnvironmentConfig = {
    ...env,
    wind: v3(0, 0, 0),
  };

  const dist = Math.hypot(desiredGoal.x - spotPos.x, desiredGoal.z - spotPos.z);
  const estSpeed = Math.max(15, (18 + 18 * clamp(power, 0, 1)) * 0.92);
  const tEst = dist / estSpeed;

  // Good physical initial guess speeds convergence to 4-6 iterations.
  // For low under-wall strikes, stay in the low grass-skimmer branch rather than a high lob.
  const minAimX = spotPos.x - 24.0;
  const maxAimX = spotPos.x + 24.0;
  const maxAimY = desiredGoal.y < 0.58 ? 3.8 : 22.0;
  let aimX = clamp(desiredGoal.x + curlHint * dist * 0.24, minAimX, maxAimX);
  let aimY =
    desiredGoal.y < 0.58
      ? clamp(desiredGoal.y * 2.2 + 1.85 + Math.max(0, dist - 20) * 0.14, 1.4, 3.6)
      : clamp(
          desiredGoal.y + 0.5 * calmEnv.gravity * tEst * tEst * (1.05 + Math.max(0, contact.brush.y) * 0.75),
          0.45,
          16.5
        );

  let lastCross = { x: desiredGoal.x, y: desiredGoal.y, reachedGoal: false };
  let prevAimX: number | null = null;
  let prevAimY: number | null = null;
  let prevCrossX = 0;
  let prevCrossY = 0;
  let converged = false;

  for (let iter = 0; iter < 10; iter++) {
    const cross = predictGoalPlaneCrossing(spotPos, v3(aimX, aimY, 0), contact, power, calmEnv);
    lastCross = cross;

    if (!cross.reachedGoal) {
      // Ball did not reach goal line: if launch angle is still low, lift it;
      // if already very steep, lower it so forward horizontal speed carries to goal.
      prevAimX = null;
      prevAimY = null;
      aimY = aimY < 13.5 ? clamp(aimY + 2.0, 0.45, maxAimY) : clamp(aimY - 2.2, 0.45, maxAimY);
      continue;
    }

    const errX = cross.x - desiredGoal.x;
    const errY = cross.y - desiredGoal.y;
    if (Math.hypot(errX, errY) < 0.035) {
      converged = true;
      break;
    }

    // Damped secant slope estimation handles nonlinear topspin dip & high-loft drag cleanly
    let slopeX = 0.85;
    let slopeY = 0.58;
    if (prevAimX !== null && Math.abs(aimX - prevAimX) > 0.12) {
      slopeX = clamp((cross.x - prevCrossX) / (aimX - prevAimX), 0.35, 1.6);
    }
    if (prevAimY !== null && Math.abs(aimY - prevAimY) > 0.12) {
      slopeY = clamp((cross.y - prevCrossY) / (aimY - prevAimY), 0.18, 1.6);
    }

    prevAimX = aimX;
    prevAimY = aimY;
    prevCrossX = cross.x;
    prevCrossY = cross.y;

    const damp = iter < 5 ? 0.88 : 0.75;
    const stepX = clamp((errX / slopeX) * damp, -6.5, 6.5);
    const stepY = clamp((errY / slopeY) * damp, -4.5, 4.5);

    aimX = clamp(aimX - stepX, minAimX, maxAimX);
    aimY = clamp(aimY - stepY, 0.35, maxAimY);
  }

  return {
    aimTarget: v3(aimX, aimY, 0),
    previewLanding: v3(
      clamp(lastCross.x, -12, 12),
      clamp(lastCross.y, BALL_RADIUS, 6.5),
      0
    ),
    converged,
  };
}

/**
 * Full pipeline: analyzes a 2D swipe path and solves the corresponding real 3D KickParameters aimTarget.
 */
export function solveSwipeKick(
  points: SwipePoint[],
  viewport: ViewportSize,
  proj: GoalScreenProjection,
  spotPos: Vec3,
  preferredFoot: 'right' | 'left',
  env: EnvironmentConfig
): SolvedSwipeKick {
  const analysis = analyzeSwipeGesture(points, viewport, proj, spotPos, preferredFoot);
  if (!analysis.valid) {
    return {
      analysis,
      aimTarget: v3(0, 4.5, 0),
      previewLanding: analysis.goalTarget,
      converged: false,
    };
  }

  const solved = solveAimTargetForGoalPoint(
    spotPos,
    analysis.goalTarget,
    analysis.contact,
    analysis.power,
    env,
    analysis.curl
  );

  return {
    analysis,
    aimTarget: solved.aimTarget,
    previewLanding: solved.previewLanding,
    converged: solved.converged,
  };
}

/**
 * Projects a real-life reference trajectory into a clean 2D screen-space ghost guide curve
 * (starting at the ball, bowing along the real curve, and finishing at the golden star)
 * so the player sees the exact swipe gesture to trace for iconic free kicks.
 */
export function buildGhostSwipePoints(
  spotPos: Vec3,
  targetStarPos: Vec3,
  refRibbon: { pos: Vec3 }[],
  viewport: ViewportSize,
  proj: GoalScreenProjection,
  project3D: (p: Vec3) => { x: number; y: number; visible: boolean }
): { x: number; y: number }[] {
  const startPt = proj.ball;
  const postSpanPx = Math.max(44, Math.abs(proj.rightPost.x - proj.leftPost.x));
  const goalCenterX = 0.5 * (proj.leftPost.x + proj.rightPost.x);

  // Target screen point matching our ergonomic swipe mapping so tracing the ghost nails the star!
  const endX = goalCenterX + (targetStarPos.x / GOAL_HALF_WIDTH) * (postSpanPx * 0.5);
  const safeH = Math.max(240, viewport.height);
  const refSpanPx = clamp(safeH * 0.44, 145, 275);
  const desiredHeightRatio = clamp((targetStarPos.y - 0.20) / 2.28, 0.015, 1.1);
  const desiredUpwardPx = 36 + desiredHeightRatio * refSpanPx;
  const endY = clamp(startPt.y - desiredUpwardPx, 42, startPt.y - 38);

  // Estimate lateral bow direction & amplitude directly from the real 3D reference ribbon
  let maxSignedBow3D = 0;
  const dx3 = targetStarPos.x - spotPos.x;
  const dz3 = targetStarPos.z - spotPos.z;
  const horizLen = Math.hypot(dx3, dz3) || 1;
  // Rightward normal to shot line (spot -> star) in XZ plane:
  // forward = (dx3/L, dz3/L) with dz3 < 0 -> right = (-dz3/L, dx3/L)
  const rx3 = -dz3 / horizLen;
  const rz3 = dx3 / horizLen;

  for (const sample of refRibbon) {
    if (sample.pos.z < 0) break;
    const px = sample.pos.x - spotPos.x;
    const pz = sample.pos.z - spotPos.z;
    const side = px * rx3 + pz * rz3;
    if (Math.abs(side) > Math.abs(maxSignedBow3D)) {
      maxSignedBow3D = side;
    }
  }

  // Fallback check with 3D projection to keep bow nicely scaled on screen
  const start2 = project3D(spotPos);
  const originX = start2.visible ? start2.x : startPt.x;
  const originY = start2.visible ? start2.y : startPt.y;

  const chordX = endX - originX;
  const chordY = endY - originY;
  const chordLen = Math.hypot(chordX, chordY) || 1;
  const nx = -chordY / chordLen;
  const ny = chordX / chordLen;

  // Distance-normalized 3D chord sagitta (sagitta scales as ~dist^1.65 for constant spin rate)
  const sagittaRef = 1.38 * Math.pow(clamp(horizLen / 25, 0.72, 1.5), 1.65);
  const isLowUnderWall = targetStarPos.y < 0.62;
  const bowPx =
    Math.abs(maxSignedBow3D) < 0.26
      ? 0
      : isLowUnderWall
        ? Math.sign(maxSignedBow3D) *
          clamp((Math.abs(maxSignedBow3D) / sagittaRef) * 0.24, 0.09, 0.125) *
          Math.max(chordLen, 100)
        : Math.sign(maxSignedBow3D) *
          clamp((Math.abs(maxSignedBow3D) / sagittaRef) * 0.30, 0.12, 0.35) *
          chordLen;

  const ctrlX = (originX + endX) * 0.5 + nx * bowPx * 2.15;
  const ctrlY = (originY + endY) * 0.5 + ny * bowPx * 2.15;

  const out: { x: number; y: number }[] = [];
  const steps = 22;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    out.push({
      x: mt * mt * originX + 2 * mt * t * ctrlX + t * t * endX,
      y: mt * mt * originY + 2 * mt * t * ctrlY + t * t * endY,
    });
  }
  return out;
}
