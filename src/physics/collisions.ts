import {
  BALL_INERTIA,
  BALL_MASS,
  BALL_RADIUS,
  CROSSBAR_CENTER_Y,
  GOAL_HEIGHT,
  GOAL_WIDTH,
  GROUND_FRICTION,
  GROUND_RESTITUTION,
  GROUND_ROLLING_MU,
  GoalkeeperSkill,
  KEEPER_RESTITUTION,
  POST_FRICTION,
  POST_HALF_SPAN,
  POST_RADIUS,
  POST_RESTITUTION,
  WALL_DISTANCE,
  WALL_RESTITUTION,
} from './constants';
import { BallState } from './ballPhysics';
import {
  Vec3,
  add,
  addScaled,
  clamp,
  cloneV3,
  cross,
  dot,
  len,
  lenSq,
  normalize,
  scale,
  sub,
  v3,
} from './vec3';

export type CollisionKind = 'ground' | 'post' | 'wall' | 'keeper';

export interface CollisionEvent {
  kind: CollisionKind;
  impactSpeed: number;
  point: Vec3;
}

export interface CapsuleSegment {
  a: Vec3;
  b: Vec3;
  radius: number;
}

export interface WallDefender {
  basePos: Vec3;
  pos: Vec3;
  radius: number;
  height: number;
  jumpOffset: number;
  jumpVel: number;
  jumpDelay: number;
  hasJumped: boolean;
}

export interface WallState {
  enabled: boolean;
  count: number;
  jumpEnabled: boolean;
  defenders: WallDefender[];
  facingDir: Vec3;
}

export interface GoalkeeperState {
  skill: GoalkeeperSkill;
  homePos: Vec3;
  pos: Vec3;
  facingZ: number;
  diveActive: boolean;
  diveTime: number;
  reactionDelay: number;
  reacted: boolean;
  diveStartPos: Vec3;
  diveTargetPos: Vec3;
  interceptPos: Vec3;
  diveDuration: number;
  diveLeanAngle: number; // radians around Z axis (+ leans left, - leans right)
  pelvisBaseY: number;
  armReachDir: Vec3;
  hitboxes: CapsuleSegment[];
}

// === Goalpost & Crossbar Segments (FIFA Regulation) ===
export const GOAL_FRAME_SEGMENTS: CapsuleSegment[] = [
  // Left post
  {
    a: v3(-POST_HALF_SPAN, 0, 0),
    b: v3(-POST_HALF_SPAN, CROSSBAR_CENTER_Y, 0),
    radius: POST_RADIUS,
  },
  // Right post
  {
    a: v3(POST_HALF_SPAN, 0, 0),
    b: v3(POST_HALF_SPAN, CROSSBAR_CENTER_Y, 0),
    radius: POST_RADIUS,
  },
  // Crossbar
  {
    a: v3(-POST_HALF_SPAN, CROSSBAR_CENTER_Y, 0),
    b: v3(POST_HALF_SPAN, CROSSBAR_CENTER_Y, 0),
    radius: POST_RADIUS,
  },
];

/**
 * Closest point on segment [a, b] to point p.
 */
export function closestPointOnSegment(p: Vec3, a: Vec3, b: Vec3): Vec3 {
  const ab = sub(b, a);
  const abLenSq = lenSq(ab);
  if (abLenSq < 1e-12) return cloneV3(a);
  const t = clamp(dot(sub(p, a), ab) / abLenSq, 0, 1);
  return addScaled(a, ab, t);
}

/**
 * Swept sphere vs capsule collision using sub-sweeps along [prevPos, currPos].
 * Prevents high-speed (35+ m/s) tunneling through thin 6cm goalposts or defender capsules.
 */
function sweptSphereVsCapsule(
  prevPos: Vec3,
  currPos: Vec3,
  sphereRadius: number,
  cap: CapsuleSegment
): { hit: boolean; toi: number; normal: Vec3; contactPoint: Vec3; penetration: number } {
  const sumR = sphereRadius + cap.radius;
  const sumRSq = sumR * sumR;
  const move = sub(currPos, prevPos);
  const moveDist = len(move);
  const samples = Math.max(1, Math.ceil(moveDist / (sphereRadius * 0.45)));

  for (let i = 1; i <= samples; i++) {
    const t = i / samples;
    const samplePos = addScaled(prevPos, move, t);
    const closest = closestPointOnSegment(samplePos, cap.a, cap.b);
    const diff = sub(samplePos, closest);
    const dSq = lenSq(diff);
    if (dSq < sumRSq) {
      const dist = Math.sqrt(dSq);
      let normal: Vec3;
      if (dist > 1e-8) {
        normal = scale(diff, 1 / dist);
      } else {
        normal = moveDist > 1e-8 ? scale(move, -1 / moveDist) : v3(0, 0, 1);
      }
      const penetration = sumR - dist;
      const contactPoint = addScaled(closest, normal, cap.radius);
      return { hit: true, toi: t, normal, contactPoint, penetration };
    }
  }
  return {
    hit: false,
    toi: 1,
    normal: v3(0, 1, 0),
    contactPoint: v3(),
    penetration: 0,
  };
}

/**
 * Resolves rigid-body sphere bounce against a static surface with restitution + tangential friction + spin transfer.
 */
function resolveSphereBounce(
  ball: BallState,
  normal: Vec3,
  contactPoint: Vec3,
  restitution: number,
  friction: number
): number {
  const vn = dot(ball.vel, normal);
  if (vn >= 0) return 0;

  const impactSpeed = -vn;
  const rContact = scale(normal, -BALL_RADIUS);

  // Relative velocity of contact patch on ball surface
  const vContact = add(ball.vel, cross(ball.omega, rContact));
  const vTan = sub(vContact, scale(normal, dot(vContact, normal)));
  const vTanMag = len(vTan);

  // Normal impulse
  const jn = BALL_MASS * (1 + restitution) * impactSpeed;
  ball.vel = addScaled(ball.vel, normal, jn / BALL_MASS);

  // Tangential friction impulse with spin coupling
  if (vTanMag > 1e-5) {
    const mEff = 1 / (1 / BALL_MASS + (BALL_RADIUS * BALL_RADIUS) / BALL_INERTIA);
    const jtIdeal = mEff * vTanMag;
    const jtMag = Math.min(jtIdeal, friction * jn);
    const tDir = scale(vTan, -1 / vTanMag);
    const jtVec = scale(tDir, jtMag);

    ball.vel = addScaled(ball.vel, jtVec, 1 / BALL_MASS);
    const dOmega = scale(cross(rContact, jtVec), 1 / BALL_INERTIA);
    ball.omega = add(ball.omega, dOmega);
  }

  // Clamp tiny normal penetration jitter
  void contactPoint;
  return impactSpeed;
}

/**
 * Ground plane (y = 0) bounce with spin-to-velocity transfer and rolling transition.
 */
export function resolveGroundCollision(
  ball: BallState,
  prevPos: Vec3,
  dt: number,
  gravity: number
): CollisionEvent | null {
  if (ball.pos.y > BALL_RADIUS) {
    ball.grounded = false;
    return null;
  }

  // Prevent tunneling below ground even at extreme downward speed
  ball.pos.y = BALL_RADIUS;
  const impactSpeed = -ball.vel.y;

  if (impactSpeed > 0.35) {
    ball.grounded = false;
    const e = clamp(GROUND_RESTITUTION - 0.0012 * impactSpeed, 0.68, 0.78);
    const normal = v3(0, 1, 0);
    const contactPoint = v3(ball.pos.x, 0, ball.pos.z);

    // Rigid-body spin-coupled ground bounce:
    // Topspin (wx < 0 moving -Z) reduces backward slip -> skips forward.
    // Backspin (wx > 0 moving -Z) increases backward slip -> checks up.
    // Sidespin/rifle spin (wz) kicks laterally.
    resolveSphereBounce(ball, normal, contactPoint, e, GROUND_FRICTION);

    // Subtle turf twist damping on vertical spin axis omega_y
    ball.omega.y *= 0.85;

    return {
      kind: 'ground',
      impactSpeed,
      point: contactPoint,
    };
  }

  // Rolling regime when vertical velocity has settled
  ball.vel.y = 0;
  ball.grounded = true;
  const horizSpeed = Math.hypot(ball.vel.x, ball.vel.z);

  if (horizSpeed > 0.03) {
    const decel = GROUND_ROLLING_MU * gravity * dt;
    const newSpeed = Math.max(0, horizSpeed - decel);
    const ratio = newSpeed / horizSpeed;
    ball.vel.x *= ratio;
    ball.vel.z *= ratio;

    // Blend angular velocity toward pure rolling condition (omega_x = vz/R, omega_z = -vx/R)
    const targetWx = ball.vel.z / BALL_RADIUS;
    const targetWz = -ball.vel.x / BALL_RADIUS;
    const blend = Math.min(1, dt * 16);
    ball.omega.x += (targetWx - ball.omega.x) * blend;
    ball.omega.z += (targetWz - ball.omega.z) * blend;
    ball.omega.y *= Math.max(0, 1 - dt * 4);
  } else {
    ball.vel.x = 0;
    ball.vel.z = 0;
    ball.omega.x = 0;
    ball.omega.y *= Math.max(0, 1 - dt * 8);
    ball.omega.z = 0;
  }

  void prevPos;
  return null;
}

/**
 * Checks and resolves swept collisions against both goalposts and the crossbar.
 */
export function resolveGoalpostCollisions(
  ball: BallState,
  prevPos: Vec3
): CollisionEvent | null {
  let bestHit: {
    toi: number;
    normal: Vec3;
    contactPoint: Vec3;
    penetration: number;
  } | null = null;

  for (const seg of GOAL_FRAME_SEGMENTS) {
    const res = sweptSphereVsCapsule(prevPos, ball.pos, BALL_RADIUS, seg);
    if (res.hit && (!bestHit || res.toi < bestHit.toi)) {
      bestHit = res;
    }
  }

  if (!bestHit) return null;

  // Move ball to exact non-penetrating impact surface
  const impactPos = addScaled(prevPos, sub(ball.pos, prevPos), bestHit.toi);
  ball.pos = addScaled(impactPos, bestHit.normal, bestHit.penetration + 0.002);

  const impactSpeed = resolveSphereBounce(
    ball,
    bestHit.normal,
    bestHit.contactPoint,
    POST_RESTITUTION,
    POST_FRICTION
  );

  return {
    kind: 'post',
    impactSpeed,
    point: bestHit.contactPoint,
  };
}

// === Defensive Wall ===
export function createWallState(
  ballPos: Vec3,
  count: number,
  enabled: boolean,
  jumpEnabled: boolean
): WallState {
  const defenders: WallDefender[] = [];
  // Aim wall to shield the near-post half of the goal from the ball spot
  const nearPostBiasX = clamp(ballPos.x * 0.28, -2.0, 2.0);
  const goalAnchor = v3(nearPostBiasX, 0, 0);
  const toGoal = normalize(v3(goalAnchor.x - ballPos.x, 0, goalAnchor.z - ballPos.z));
  const right = normalize(cross(toGoal, v3(0, 1, 0)));
  const wallCenter = addScaled(v3(ballPos.x, 0, ballPos.z), toGoal, WALL_DISTANCE);

  const spacing = 0.54;
  const clampedCount = clamp(Math.round(count), 0, 5);

  for (let i = 0; i < clampedCount; i++) {
    const offsetIndex = i - (clampedCount - 1) * 0.5;
    // Slight offset so wall covers near post intelligently
    const sideShift = offsetIndex * spacing + (ballPos.x >= 0 ? -0.15 : 0.15);
    const p = addScaled(wallCenter, right, sideShift);
    defenders.push({
      basePos: cloneV3(p),
      pos: cloneV3(p),
      radius: 0.24,
      height: 1.82,
      jumpOffset: 0,
      jumpVel: 0,
      jumpDelay: 0.11 + (i % 2) * 0.025,
      hasJumped: false,
    });
  }

  return {
    enabled,
    count: clampedCount,
    jumpEnabled,
    defenders,
    facingDir: scale(toGoal, -1),
  };
}

export function stepWall(wall: WallState, ballInFlight: boolean, flightTime: number, dt: number, gravity: number): void {
  if (!wall.enabled) return;
  for (const d of wall.defenders) {
    if (wall.jumpEnabled && ballInFlight && !d.hasJumped && flightTime >= d.jumpDelay) {
      d.hasJumped = true;
      d.jumpVel = 3.15; // peak height ~0.50m
    }
    if (d.hasJumped || d.jumpOffset > 0) {
      d.jumpVel -= gravity * dt;
      d.jumpOffset += d.jumpVel * dt;
      if (d.jumpOffset <= 0) {
        d.jumpOffset = 0;
        d.jumpVel = 0;
      }
    }
    d.pos.x = d.basePos.x;
    d.pos.y = d.jumpOffset;
    d.pos.z = d.basePos.z;
  }
}

export function resolveWallCollisions(
  ball: BallState,
  prevPos: Vec3,
  wall: WallState
): CollisionEvent | null {
  if (!wall.enabled || wall.defenders.length === 0) return null;

  for (const d of wall.defenders) {
    const cap: CapsuleSegment = {
      a: v3(d.pos.x, d.pos.y + d.radius, d.pos.z),
      b: v3(d.pos.x, d.pos.y + d.height - d.radius, d.pos.z),
      radius: d.radius,
    };
    const res = sweptSphereVsCapsule(prevPos, ball.pos, BALL_RADIUS, cap);
    if (res.hit) {
      const impactPos = addScaled(prevPos, sub(ball.pos, prevPos), res.toi);
      ball.pos = addScaled(impactPos, res.normal, res.penetration + 0.003);
      const impactSpeed = resolveSphereBounce(
        ball,
        res.normal,
        res.contactPoint,
        WALL_RESTITUTION,
        0.35
      );
      return {
        kind: 'wall',
        impactSpeed,
        point: res.contactPoint,
      };
    }
  }
  return null;
}

// === Goalkeeper (Articulated Capsule Silhouette + Kinematic Dive) ===
export function createGoalkeeperState(ballPos: Vec3, skill: GoalkeeperSkill): GoalkeeperState {
  // Keeper shifts slightly toward the far side opposite the wall, guarding the open side
  const homeX = clamp(-ballPos.x * 0.14, -1.25, 1.25);
  const homePos = v3(homeX, 0, 0.42);
  const gk: GoalkeeperState = {
    skill,
    homePos: cloneV3(homePos),
    pos: cloneV3(homePos),
    facingZ: 1,
    diveActive: false,
    diveTime: 0,
    reactionDelay: skill === 'pro' ? 0.10 : 0.22,
    reacted: false,
    diveStartPos: cloneV3(homePos),
    diveTargetPos: cloneV3(homePos),
    interceptPos: v3(homeX, 1.4, homePos.z),
    diveDuration: 0.65,
    diveLeanAngle: 0,
    pelvisBaseY: 0.92,
    armReachDir: v3(0, 1, 0),
    hitboxes: [],
  };
  updateGoalkeeperHitboxes(gk);
  return gk;
}

export function updateGoalkeeperHitboxes(gk: GoalkeeperState): void {
  const cx = gk.pos.x;
  const cy = gk.pos.y;
  const cz = gk.pos.z;
  const ang = gk.diveLeanAngle;
  // Local up axis rotated around Z (positive ang leans toward -X, negative toward +X)
  const ux = -Math.sin(ang);
  const uy = Math.cos(ang);
  const rx = Math.cos(ang);
  const ry = Math.sin(ang);

  const pelvis = v3(cx, Math.max(0.24, cy + gk.pelvisBaseY), cz);
  const shoulder = v3(pelvis.x + ux * 0.56, Math.max(0.22, pelvis.y + uy * 0.56), cz);
  const head = v3(pelvis.x + ux * 0.78, Math.max(0.20, pelvis.y + uy * 0.78), cz);
  const feet = v3(pelvis.x - ux * 0.82, Math.max(0.12, pelvis.y - uy * 0.82), cz);

  // Arms stretch toward ball intercept when diving, otherwise ready stance
  let leftHand: Vec3;
  let rightHand: Vec3;
  if (gk.diveActive) {
    const reach = 0.88;
    const armDir = gk.armReachDir;
    leftHand = v3(
      shoulder.x + armDir.x * reach - rx * 0.12,
      Math.max(0.14, shoulder.y + armDir.y * reach - ry * 0.12),
      cz + 0.08
    );
    rightHand = v3(
      shoulder.x + armDir.x * reach + rx * 0.12,
      Math.max(0.14, shoulder.y + armDir.y * reach + ry * 0.12),
      cz + 0.08
    );
  } else {
    leftHand = v3(shoulder.x - rx * 0.45, shoulder.y - 0.12, cz + 0.22);
    rightHand = v3(shoulder.x + rx * 0.45, shoulder.y - 0.12, cz + 0.22);
  }

  gk.hitboxes = [
    // Torso
    { a: pelvis, b: shoulder, radius: 0.22 },
    // Head
    { a: head, b: add(head, v3(0, 0.04, 0)), radius: 0.14 },
    // Legs
    { a: feet, b: pelvis, radius: 0.17 },
    // Left arm + glove
    { a: add(shoulder, v3(-rx * 0.2, -ry * 0.2, 0)), b: leftHand, radius: 0.13 },
    // Right arm + glove
    { a: add(shoulder, v3(rx * 0.2, ry * 0.2, 0)), b: rightHand, radius: 0.13 },
  ];
}

export function stepGoalkeeper(
  gk: GoalkeeperState,
  ball: BallState,
  dt: number,
  gravity: number
): void {
  if (gk.skill === 'off') return;

  if (ball.inFlight && !gk.reacted && ball.flightTime >= gk.reactionDelay && ball.vel.z < -2.0) {
    gk.reacted = true;
    // Predict where ball crosses keeper's plane (z = homePos.z), accounting for average air drag slowdown
    const dz = gk.homePos.z - ball.pos.z; // negative when ball is in front
    const tEst = clamp((dz / ball.vel.z) * 1.12, 0.08, 1.55);

    // Pro reads spin curl much better than Normal
    const curlReadFactor = gk.skill === 'pro' ? 0.72 : 0.28;
    const magnusAccel = scale(ball.lastForces.magnus, (1 / BALL_MASS) * curlReadFactor);

    const predX = ball.pos.x + ball.vel.x * tEst + 0.5 * magnusAccel.x * tEst * tEst;
    const predY =
      ball.pos.y +
      ball.vel.y * tEst +
      0.5 * (-gravity + magnusAccel.y) * tEst * tEst;

    // Dive for any shot near/on target, including low bouncing shots (predY < 0 -> bounces before goal)
    if (Math.abs(predX) < GOAL_WIDTH * 0.72 && predY < GOAL_HEIGHT + 1.4) {
      const effectivePredY = predY < 0.15 ? clamp(Math.abs(predY) * 0.45, 0.25, 1.05) : predY;
      gk.diveActive = true;
      gk.diveTime = 0;
      gk.diveStartPos = cloneV3(gk.pos);
      gk.interceptPos = v3(
        clamp(predX, -GOAL_WIDTH / 2, GOAL_WIDTH / 2),
        clamp(effectivePredY, 0.18, GOAL_HEIGHT + 0.2),
        gk.homePos.z
      );

      const maxDiveSpeed = gk.skill === 'pro' ? 7.6 : 5.4;
      const maxLateralReach = Math.min(2.8, maxDiveSpeed * tEst);
      const rawDx = predX - gk.homePos.x;
      // Offset pelvis short of predX so outstretched torso + gloves intercept predX cleanly
      const armOffset = Math.min(Math.abs(rawDx), 0.75) * Math.sign(rawDx);
      const desiredPelvisDx = rawDx - armOffset;
      const dxTarget = clamp(desiredPelvisDx, -maxLateralReach, maxLateralReach);
      const targetX = clamp(gk.homePos.x + dxTarget, -3.1, 3.1);
      const targetY = clamp(effectivePredY - 1.2, 0, 1.15);

      gk.diveTargetPos = v3(targetX, targetY, gk.homePos.z);
      gk.diveDuration = clamp(tEst, 0.26, 1.35);
    }
  }

  if (gk.diveActive) {
    gk.diveTime += dt;
    const u = clamp(gk.diveTime / gk.diveDuration, 0, 1);
    const rawInterceptDx = gk.interceptPos.x - gk.diveStartPos.x;
    const dx = gk.diveTargetPos.x - gk.diveStartPos.x;

    // Smooth ease-out lunge horizontally, peaking near intercept (u ~ 0.9..1.0)
    const horizEase = 1 - Math.pow(1 - u, 2.2);
    gk.pos.x = gk.diveStartPos.x + dx * horizEase;
    gk.pos.z = gk.homePos.z;

    const peakArc = Math.sin(Math.PI * 0.56);
    const leanTarget = Math.abs(rawInterceptDx) > 0.28 ? clamp(-rawInterceptDx * 0.44, -1.28, 1.28) : 0;

    if (gk.diveTime <= gk.diveDuration) {
      const jumpArc = Math.sin(u * Math.PI * 0.56);
      gk.pos.y = gk.diveTargetPos.y * jumpArc;
      gk.diveLeanAngle = leanTarget * Math.sin(Math.min(1, u * 1.1) * (Math.PI / 2));
      // Lower pelvis slightly when diving low & wide
      const lowDiveFactor = gk.diveTargetPos.y < 0.25 ? Math.min(1, Math.abs(gk.diveLeanAngle)) : 0;
      gk.pelvisBaseY = 0.92 - 0.36 * lowDiveFactor * u;
    } else {
      // Ballistic descent after intercept and grounded landing on turf
      const postT = gk.diveTime - gk.diveDuration;
      const startY = gk.diveTargetPos.y * peakArc;
      gk.pos.y = Math.max(0, startY - 0.5 * gravity * postT * postT);
      const settle = clamp(postT / 0.45, 0, 1);
      const leanMag = Math.min(1, Math.abs(leanTarget));
      gk.diveLeanAngle = leanTarget * (1 - 0.15 * settle);
      // Settle pelvis down toward turf when landing from a horizontal dive
      const landedTargetPelvis = 0.92 - 0.62 * leanMag;
      gk.pelvisBaseY = 0.92 + (landedTargetPelvis - 0.92) * settle;
    }

    // Aim arms directly from shoulder toward predicted intercept point
    const ang = gk.diveLeanAngle;
    const shoulderX = gk.pos.x - Math.sin(ang) * 0.56;
    const shoulderY = Math.max(0.22, gk.pos.y + gk.pelvisBaseY + Math.cos(ang) * 0.56);
    const aimVec = normalize(
      v3(
        gk.interceptPos.x - shoulderX,
        gk.interceptPos.y - shoulderY,
        0
      )
    );
    gk.armReachDir = len(aimVec) > 0.1 ? aimVec : v3(0, 1, 0);
  }

  updateGoalkeeperHitboxes(gk);
}

export function resolveGoalkeeperCollisions(
  ball: BallState,
  prevPos: Vec3,
  gk: GoalkeeperState
): CollisionEvent | null {
  if (gk.skill === 'off') return null;

  for (const cap of gk.hitboxes) {
    const res = sweptSphereVsCapsule(prevPos, ball.pos, BALL_RADIUS, cap);
    if (res.hit) {
      const impactPos = addScaled(prevPos, sub(ball.pos, prevPos), res.toi);
      ball.pos = addScaled(impactPos, res.normal, res.penetration + 0.004);
      const impactSpeed = resolveSphereBounce(
        ball,
        res.normal,
        res.contactPoint,
        KEEPER_RESTITUTION,
        0.38
      );
      // Slight parry outward toward pitch (+Z) if deflecting a shot from the front
      if (ball.pos.z >= gk.pos.z - 0.12 && ball.vel.z < 1.5) {
        ball.vel.z = Math.abs(ball.vel.z) * 0.45 + 2.2;
      }
      return {
        kind: 'keeper',
        impactSpeed,
        point: res.contactPoint,
      };
    }
  }
  return null;
}

/**
 * Returns the exact (x, y, 0) crossing point if the ball cleanly crossed the FIFA goal line
 * between the posts and under the crossbar, otherwise null.
 */
export function getGoalLineCrossingPoint(prevPos: Vec3, currPos: Vec3): Vec3 | null {
  if (prevPos.z >= -BALL_RADIUS && currPos.z < -BALL_RADIUS) {
    const dz = currPos.z - prevPos.z;
    const t = Math.abs(dz) > 1e-8 ? clamp((-BALL_RADIUS - prevPos.z) / dz, 0, 1) : 1;
    const crossX = prevPos.x + (currPos.x - prevPos.x) * t;
    const crossY = prevPos.y + (currPos.y - prevPos.y) * t;
    const halfW = GOAL_WIDTH / 2 - 0.01;
    if (Math.abs(crossX) <= halfW && crossY >= 0 && crossY <= GOAL_HEIGHT - 0.01) {
      return v3(crossX, crossY, 0);
    }
  }
  return null;
}

/**
 * Checks whether the ball cleanly crossed the FIFA goal line (z = 0) between the posts and under the crossbar.
 */
export function checkGoalLineCrossed(prevPos: Vec3, currPos: Vec3): boolean {
  return getGoalLineCrossingPoint(prevPos, currPos) !== null;
}
