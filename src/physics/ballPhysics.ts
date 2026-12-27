import {
  BALL_AREA,
  BALL_DIAMETER,
  BALL_INERTIA,
  BALL_MASS,
  BALL_RADIUS,
  EnvironmentConfig,
  FIXED_DT,
  FOOT_SURFACES,
  FootSurfaceId,
} from './constants';
import {
  Quat,
  Vec3,
  add,
  addScaled,
  clamp,
  cloneQuat,
  cloneV3,
  cross,
  dot,
  len,
  normalize,
  quatIdentity,
  quatIntegrate,
  quatRotateVec,
  scale,
  smoothstep,
  sub,
  v3,
} from './vec3';

export interface ForceBreakdown {
  gravity: Vec3;
  drag: Vec3;
  magnus: Vec3;
  knuckle: Vec3;
  total: Vec3;
}

export interface BallState {
  pos: Vec3;
  vel: Vec3;
  omega: Vec3;
  quat: Quat;
  flightTime: number;
  seamSeed: number;
  grounded: boolean;
  inFlight: boolean;
  lastForces: ForceBreakdown;
}

export interface KickParameters {
  /** World-space unit aim direction (e.g., from ball toward aim target) */
  aimDir: Vec3;
  /** Normalized back-face contact coordinates in disk (x: right, y: up; |offset| <= 0.72) */
  strikeOffset: { x: number; y: number };
  /** Tangential foot swing/brush vector across the back face (x: right, y: up) */
  brush: { x: number; y: number };
  /** Foot surface preset controlling Coulomb friction mu_foot and power transfer */
  footSurface: FootSurfaceId;
  /** Power ratio in [0, 1], producing ~18–36 m/s launch speeds */
  power: number;
}

export interface KickLaunchResult {
  vel0: Vec3;
  omega0: Vec3;
  contactPointLocal: Vec3;
  impulseNormal: Vec3;
  impulseTangential: Vec3;
  impulseTotal: Vec3;
  slipped: boolean;
  launchSpeed: number;
  spinRpm: number;
}

export function createBallState(pos: Vec3, seamSeed = 0.73): BallState {
  return {
    pos: cloneV3(pos),
    vel: v3(0, 0, 0),
    omega: v3(0, 0, 0),
    quat: quatIdentity(),
    flightTime: 0,
    seamSeed,
    grounded: true,
    inFlight: false,
    lastForces: {
      gravity: v3(0, -BALL_MASS * 9.81, 0),
      drag: v3(),
      magnus: v3(),
      knuckle: v3(),
      total: v3(0, -BALL_MASS * 9.81, 0),
    },
  };
}

/**
 * Smooth soccer-ball drag crisis curve C_d(Re, S).
 * Transitions from ~0.47 (subcritical) down to ~0.19 near Re ~ 2.4e5,
 * with mild supercritical recovery to ~0.225 and spin-induced drag increment.
 */
export function computeDragCoefficient(reynolds: number, spinRatio: number): number {
  const reCrit = 2.05e5 - 3.5e4 * clamp(spinRatio, 0, 0.6);
  // Smooth drop through the drag crisis
  const crisisDrop = 1 / (1 + Math.exp(-(reynolds - reCrit) / 2.2e4));
  // Mild supercritical boundary-layer thickening recovery
  const recovery = 1 / (1 + Math.exp(-(reynolds - 3.6e5) / 6.0e4));
  const cdBase = 0.47 - 0.28 * crisisDrop + 0.035 * recovery;
  const cdSpin = 0.06 * Math.min(spinRatio, 0.8);
  return cdBase + cdSpin;
}

/**
 * Smooth saturating lift coefficient C_L(S) for Magnus force.
 */
export function computeLiftCoefficient(spinRatio: number): number {
  if (spinRatio <= 0) return 0;
  return 0.50 * (1 - Math.exp(-2.3 * spinRatio));
}

/**
 * Computes the tracked seam orientation angle relative to the flight velocity vector.
 */
function computeSeamAngle(quat: Quat, vHat: Vec3): number {
  const worldUp = Math.abs(vHat.y) > 0.96 ? v3(1, 0, 0) : v3(0, 1, 0);
  const latHat = normalize(cross(vHat, worldUp));
  const vertHat = cross(latHat, vHat);
  // Fixed reference seam axis on the ball's body frame
  const seamWorld = quatRotateVec(quat, v3(1, 0, 0));
  return Math.atan2(dot(seamWorld, latHat), dot(seamWorld, vertHat));
}

/**
 * Evaluates aerodynamic + gravitational forces and rotational drag torque.
 */
export function evaluateForces(
  vel: Vec3,
  omega: Vec3,
  quat: Quat,
  flightTime: number,
  seamSeed: number,
  env: EnvironmentConfig,
  enableKnuckle = true
): { forces: ForceBreakdown; torque: Vec3 } {
  const gravity = v3(0, -BALL_MASS * env.gravity, 0);

  const vRel = sub(vel, env.wind);
  const speed = len(vRel);
  const omegaMag = len(omega);

  let drag = v3(0, 0, 0);
  let magnus = v3(0, 0, 0);
  let knuckle = v3(0, 0, 0);

  if (speed > 1e-4) {
    const vHat = scale(vRel, 1 / speed);
    const reynolds = (env.airDensity * speed * BALL_DIAMETER) / env.airViscosity;
    const spinRatio = (BALL_RADIUS * omegaMag) / Math.max(speed, 0.1);
    const qDynA = 0.5 * env.airDensity * BALL_AREA * speed * speed;

    // 1. Drag force: F_d = -0.5 * rho * A * C_d(Re, S) * V * v_rel
    const cd = computeDragCoefficient(reynolds, spinRatio);
    drag = scale(vHat, -qDynA * cd);

    // 2. Magnus force: F_M = 0.5 * rho * A * C_L(S) * |v_rel|^2 * (omega x v_rel)/|omega x v_rel|
    const omegaCrossV = cross(omega, vRel);
    const crossMag = len(omegaCrossV);
    if (crossMag > 1e-8) {
      const cl = computeLiftCoefficient(spinRatio);
      magnus = scale(omegaCrossV, (qDynA * cl) / crossMag);
    }

    // 3. Knuckleball perturbation (low spin in critical/supercritical drag-crisis regime)
    if (enableKnuckle && speed > 15.5) {
      const lowOmegaGate = smoothstep(7.2, 2.0, omegaMag);
      const lowRatioGate = smoothstep(0.072, 0.02, spinRatio);
      const spinGate = Math.max(lowOmegaGate, lowRatioGate);
      const speedGate = smoothstep(16.0, 21.0, speed);
      const flightRamp = smoothstep(0.0, 0.08, flightTime);
      const gate = spinGate * speedGate * flightRamp;

      if (gate > 1e-4) {
        const worldUp = Math.abs(vHat.y) > 0.96 ? v3(1, 0, 0) : v3(0, 1, 0);
        const latHat = normalize(cross(vHat, worldUp));
        const vertHat = cross(latHat, vHat);
        const seamAngle = computeSeamAngle(quat, vHat);

        const p1 = seamSeed * 6.2831853;
        const p2 = seamSeed * 11.4159265 + 1.3;
        const p3 = seamSeed * 8.7182818 + 2.1;
        const p4 = seamSeed * 13.14159 + 0.7;

        const twoPi = 2 * Math.PI;
        const latWave =
          0.65 * Math.sin(twoPi * 1.85 * flightTime + seamAngle + p1) +
          0.35 * Math.sin(twoPi * 3.05 * flightTime - 0.7 * seamAngle + p2);
        const vertWave =
          0.60 * Math.cos(twoPi * 2.15 * flightTime + 1.15 * seamAngle + p3) +
          0.40 * Math.sin(twoPi * 3.25 * flightTime + p4);

        const cLat = 0.145 * gate * latWave;
        const cVert = 0.065 * gate * vertWave;
        knuckle = add(scale(latHat, qDynA * cLat), scale(vertHat, qDynA * cVert));
      }
    }
  }

  // 4. Spin decay torque opposing omega (dimensionally consistent skin-friction model)
  const cRot = 0.02;
  const torqueScale =
    -cRot *
    env.airDensity *
    BALL_AREA *
    BALL_RADIUS *
    BALL_RADIUS *
    (speed + 2.0 * BALL_RADIUS * omegaMag);
  const torque = scale(omega, torqueScale);

  const total = add(add(gravity, drag), add(magnus, knuckle));
  return {
    forces: { gravity, drag, magnus, knuckle, total },
    torque,
  };
}

/**
 * Advances ball state over dt using 4th-order Runge-Kutta (RK4) integration.
 */
export function stepBallRK4(
  state: BallState,
  dt: number,
  env: EnvironmentConfig,
  enableKnuckle = true
): void {
  const invMass = 1 / BALL_MASS;
  const invInertia = 1 / BALL_INERTIA;

  const p0 = state.pos;
  const v0 = state.vel;
  const w0 = state.omega;
  const q0 = state.quat;
  const t0 = state.flightTime;
  const seed = state.seamSeed;

  // Stage 1
  const e1 = evaluateForces(v0, w0, q0, t0, seed, env, enableKnuckle);
  const kv1 = scale(e1.forces.total, invMass);
  const kw1 = scale(e1.torque, invInertia);
  const kp1 = v0;

  // Stage 2
  const v2 = addScaled(v0, kv1, 0.5 * dt);
  const w2 = addScaled(w0, kw1, 0.5 * dt);
  const q2 = quatIntegrate(q0, w0, 0.5 * dt);
  const e2 = evaluateForces(v2, w2, q2, t0 + 0.5 * dt, seed, env, enableKnuckle);
  const kv2 = scale(e2.forces.total, invMass);
  const kw2 = scale(e2.torque, invInertia);
  const kp2 = v2;

  // Stage 3
  const v3s = addScaled(v0, kv2, 0.5 * dt);
  const w3s = addScaled(w0, kw2, 0.5 * dt);
  const q3 = quatIntegrate(q0, w2, 0.5 * dt);
  const e3 = evaluateForces(v3s, w3s, q3, t0 + 0.5 * dt, seed, env, enableKnuckle);
  const kv3 = scale(e3.forces.total, invMass);
  const kw3 = scale(e3.torque, invInertia);
  const kp3 = v3s;

  // Stage 4
  const v4 = addScaled(v0, kv3, dt);
  const w4 = addScaled(w0, kw3, dt);
  const q4 = quatIntegrate(q0, w3s, dt);
  const e4 = evaluateForces(v4, w4, q4, t0 + dt, seed, env, enableKnuckle);
  const kv4 = scale(e4.forces.total, invMass);
  const kw4 = scale(e4.torque, invInertia);
  const kp4 = v4;

  const dt6 = dt / 6;
  state.pos = {
    x: p0.x + dt6 * (kp1.x + 2 * kp2.x + 2 * kp3.x + kp4.x),
    y: p0.y + dt6 * (kp1.y + 2 * kp2.y + 2 * kp3.y + kp4.y),
    z: p0.z + dt6 * (kp1.z + 2 * kp2.z + 2 * kp3.z + kp4.z),
  };
  state.vel = {
    x: v0.x + dt6 * (kv1.x + 2 * kv2.x + 2 * kv3.x + kv4.x),
    y: v0.y + dt6 * (kv1.y + 2 * kv2.y + 2 * kv3.y + kv4.y),
    z: v0.z + dt6 * (kv1.z + 2 * kv2.z + 2 * kv3.z + kv4.z),
  };
  state.omega = {
    x: w0.x + dt6 * (kw1.x + 2 * kw2.x + 2 * kw3.x + kw4.x),
    y: w0.y + dt6 * (kw1.y + 2 * kw2.y + 2 * kw3.y + kw4.y),
    z: w0.z + dt6 * (kw1.z + 2 * kw2.z + 2 * kw3.z + kw4.z),
  };

  const wMid = scale(add(w0, state.omega), 0.5);
  state.quat = quatIntegrate(q0, wMid, dt);
  state.flightTime = t0 + dt;
  state.lastForces = e1.forces;
}

/**
 * Physics-driven 3D foot contact launch using a Coulomb friction cone.
 *
 * Frame aligned with aimDir:
 *   f = normalize(aimDir)            (forward toward target)
 *   s = normalize(f x worldUp)       (right from kicker's perspective)
 *   u = s x f                        (local up, perpendicular to f)
 *   b = -f                           (back face toward kicker; right-handed: s x u = b)
 *
 * Strike point r on back hemisphere: r = R * (ox * s + oy * u + rz * b), where rz > 0
 * (equivalently r_forward = -rz < 0).
 * Incoming foot swing impulse J_raw = J_mag * normalize(f + brush.x * s + brush.y * u).
 * Decomposed on contact surface normal n = -r / R into J_n and tangent J_t,
 * clamped by |J_t| <= mu_foot * |J_n|, then omega0 = (r x J_total) / I.
 */
export function computeKickLaunch(params: KickParameters): KickLaunchResult {
  const preset = FOOT_SURFACES[params.footSurface];
  const rawAim = normalize(params.aimDir);
  const f = len(rawAim) > 1e-6 ? rawAim : v3(0, 0, -1);
  const worldUp = Math.abs(f.y) > 0.96 ? v3(0, 0, 1) : v3(0, 1, 0);
  const s = normalize(cross(f, worldUp));
  const u = cross(s, f);
  const b = scale(f, -1);

  // Clamp strike offset onto the back hemisphere (keep grazing angle physically realistic)
  let ox = params.strikeOffset.x;
  let oy = params.strikeOffset.y;
  const oLen = Math.hypot(ox, oy);
  const maxOffset = 0.72;
  if (oLen > maxOffset) {
    const k = maxOffset / oLen;
    ox *= k;
    oy *= k;
  }
  const rz = Math.sqrt(Math.max(0.05, 1 - ox * ox - oy * oy));

  // Contact vector r from ball center to strike point on back face
  const r = scale(
    add(add(scale(s, ox), scale(u, oy)), scale(b, rz)),
    BALL_RADIUS
  );

  // Clamp brush vector magnitude to physical foot swing limits
  let bx = params.brush.x;
  let by = params.brush.y;
  const bLen = Math.hypot(bx, by);
  const maxBrush = 1.25;
  if (bLen > maxBrush) {
    const k = maxBrush / bLen;
    bx *= k;
    by *= k;
  }

  // Incoming foot impulse vector
  const power = clamp(params.power, 0, 1);
  const baseSpeed = (18 + 18 * power) * preset.powerTransfer; // ~16.2–36 m/s
  const jMag = BALL_MASS * baseSpeed;
  const swingDir = normalize(add(add(f, scale(s, bx)), scale(u, by)));
  const jRaw = scale(swingDir, jMag);

  // Coulomb friction cone decomposition on the contact plane
  const inwardNormal = scale(r, -1 / BALL_RADIUS);
  const jnMag = Math.max(0, dot(jRaw, inwardNormal));
  const jNormal = scale(inwardNormal, jnMag);
  const jtRaw = sub(jRaw, jNormal);
  const jtRawMag = len(jtRaw);
  const jtLimit = preset.muFoot * jnMag;

  let jTangential: Vec3;
  let slipped = false;
  if (jtRawMag > jtLimit && jtRawMag > 1e-9) {
    jTangential = scale(jtRaw, jtLimit / jtRawMag);
    slipped = true;
  } else {
    jTangential = jtRaw;
  }

  const jTotal = add(jNormal, jTangential);

  // Exact 3D rigid-body angular impulse: omega0 = (r x J_total) / I
  const omega0 = scale(cross(r, jTotal), 1 / BALL_INERTIA);

  // Linear launch velocity: speed from |J_total| / m, direction blends aim with J_total
  // so contact height naturally influences loft while preserving responsive aiming.
  const vFromImpulse = scale(jTotal, 1 / BALL_MASS);
  const launchSpeed = len(vFromImpulse);
  const impulseDir = launchSpeed > 1e-6 ? scale(vFromImpulse, 1 / launchSpeed) : f;
  const blendedDir = normalize(add(scale(f, 0.74), scale(impulseDir, 0.26)));
  // Ensure ball never launches downward into the turf from ground spot
  const safeDir =
    blendedDir.y < 0.02
      ? normalize(v3(blendedDir.x, Math.max(blendedDir.y, 0.02), blendedDir.z))
      : blendedDir;
  const vel0 = scale(safeDir, launchSpeed);

  const spinRpm = (len(omega0) * 60) / (2 * Math.PI);

  return {
    vel0,
    omega0,
    contactPointLocal: v3(ox * BALL_RADIUS, oy * BALL_RADIUS, -rz * BALL_RADIUS),
    impulseNormal: jNormal,
    impulseTangential: jTangential,
    impulseTotal: jTotal,
    slipped,
    launchSpeed,
    spinRpm,
  };
}

/**
 * Runs a lightweight headless rollout for the dotted preview arc.
 * Disables knuckleball wobble in preview so the live dotted arc stays stable and realistic.
 */
export function simulatePreviewArc(
  startPos: Vec3,
  params: KickParameters,
  env: EnvironmentConfig,
  maxTimeSeconds: number,
  sampleEverySteps = 4
): Vec3[] {
  const launch = computeKickLaunch(params);
  const state: BallState = {
    pos: cloneV3(startPos),
    vel: cloneV3(launch.vel0),
    omega: cloneV3(launch.omega0),
    quat: cloneQuat(quatIdentity()),
    flightTime: 0,
    seamSeed: 0,
    grounded: false,
    inFlight: true,
    lastForces: {
      gravity: v3(),
      drag: v3(),
      magnus: v3(),
      knuckle: v3(),
      total: v3(),
    },
  };

  const pts: Vec3[] = [cloneV3(startPos)];
  const totalSteps = Math.ceil(maxTimeSeconds / FIXED_DT);

  for (let i = 1; i <= totalSteps; i++) {
    stepBallRK4(state, FIXED_DT, env, false);
    if (i % sampleEverySteps === 0) {
      pts.push(cloneV3(state.pos));
    }
    if (state.pos.y <= BALL_RADIUS || state.pos.z < -2.2) {
      if (i % sampleEverySteps !== 0) {
        pts.push(cloneV3(state.pos));
      }
      break;
    }
  }
  return pts;
}
