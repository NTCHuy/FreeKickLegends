import {
  BallState,
  computeDragCoefficient,
  computeKickLaunch,
  computeLiftCoefficient,
  createBallState,
  stepBallRK4,
} from '../src/physics/ballPhysics';
import {
  BALL_RADIUS,
  CROSSBAR_CENTER_Y,
  FIXED_DT,
  POST_HALF_SPAN,
  SPOT_PRESETS,
  computeAirDensity,
  createDefaultEnvironment,
} from '../src/physics/constants';
import {
  checkGoalLineCrossed,
  createGoalkeeperState,
  createWallState,
  resolveGoalkeeperCollisions,
  resolveGoalpostCollisions,
  resolveGroundCollision,
  resolveWallCollisions,
  stepGoalkeeper,
  stepWall,
} from '../src/physics/collisions';
import { VerletGoalNet } from '../src/physics/netPhysics';
import { ReplayRecorder } from '../src/sim/replay';
import { cloneV3, isFiniteVec3, len, normalize, sub, v3 } from '../src/physics/vec3';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  [PASS] ${message}${detail ? ` (${detail})` : ''}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${message}${detail ? ` (${detail})` : ''}`);
  }
}

function assertBallFinite(ball: BallState, context: string): void {
  const ok =
    isFiniteVec3(ball.pos) &&
    isFiniteVec3(ball.vel) &&
    isFiniteVec3(ball.omega) &&
    Number.isFinite(ball.quat.x) &&
    Number.isFinite(ball.quat.y) &&
    Number.isFinite(ball.quat.z) &&
    Number.isFinite(ball.quat.w);
  if (!ok) {
    throw new Error(`Non-finite ball state detected in ${context}`);
  }
}

function runFlight(
  pos0 = v3(0, BALL_RADIUS, 24),
  vel0 = v3(0, 6, -26),
  omega0 = v3(0, 0, 0),
  duration = 1.0,
  enableKnuckle = true,
  seamSeed = 0.37
): BallState {
  const env = createDefaultEnvironment();
  const state = createBallState(pos0, seamSeed);
  state.vel = cloneV3(vel0);
  state.omega = cloneV3(omega0);
  state.grounded = false;
  state.inFlight = true;

  const steps = Math.round(duration / FIXED_DT);
  for (let i = 0; i < steps; i++) {
    const prev = cloneV3(state.pos);
    stepBallRK4(state, FIXED_DT, env, enableKnuckle);
    resolveGroundCollision(state, prev, FIXED_DT, env.gravity);
    assertBallFinite(state, `runFlight step ${i}`);
  }
  return state;
}

console.log('=== Free Kick Simulator: Headless Physics Verification ===\n');

// ---------------------------------------------------------------------------
// 1. Drag Crisis & Lift Curve Sanity
// ---------------------------------------------------------------------------
console.log('1. Aerodynamic Coefficients (Drag Crisis & Magnus Lift)');
{
  const cdSub = computeDragCoefficient(8e4, 0);
  const cdCrisis = computeDragCoefficient(2.6e5, 0);
  const cdSuper = computeDragCoefficient(5.2e5, 0);
  assert(cdSub > 0.44 && cdSub < 0.50, 'Subcritical C_d ~0.47', `cd=${cdSub.toFixed(3)}`);
  assert(
    cdCrisis >= 0.18 && cdCrisis <= 0.24,
    'Drag crisis C_d drops to ~0.18–0.24 near Re=2.6e5',
    `cd=${cdCrisis.toFixed(3)}`
  );
  assert(cdSuper > cdCrisis && cdSuper < 0.28, 'Supercritical C_d slightly recovers', `cd=${cdSuper.toFixed(3)}`);

  const clZero = computeLiftCoefficient(0);
  const clMid = computeLiftCoefficient(0.3);
  const clHigh = computeLiftCoefficient(3.0);
  assert(clZero === 0, 'C_L(0) === 0');
  assert(clMid > 0.2 && clMid < 0.35, 'C_L(0.3) in realistic range', `cl=${clMid.toFixed(3)}`);
  assert(clHigh > 0.45 && clHigh <= 0.55, 'C_L saturates realistically (~0.45–0.55)', `cl=${clHigh.toFixed(3)}`);

  const rhoSea = computeAirDensity(0, 15);
  const rhoAlt = computeAirDensity(2400, 15);
  assert(Math.abs(rhoSea - 1.225) < 0.005, 'Sea-level air density ~1.225 kg/m^3', `rho=${rhoSea.toFixed(4)}`);
  assert(rhoAlt < rhoSea * 0.82, 'High-altitude air density decreases', `rho2400m=${rhoAlt.toFixed(4)}`);
}

// ---------------------------------------------------------------------------
// 2. Pure Sidespin Curl Direction (Right-Hand Rule: omega x v)
// ---------------------------------------------------------------------------
console.log('\n2. Pure Sidespin Magnus Curl Direction (omega x v)');
{
  // Moving toward goal (-Z).
  // +omega_y (CCW from above): omega x v = (0, +w, 0) x (0, 0, -V) = (-w*V, 0, 0) -> LEFT (-X).
  const ccwBall = runFlight(v3(0, 1.0, 25), v3(0, 4.5, -26), v3(0, 70, 0), 0.9, false);
  // -omega_y (CW from above): omega x v = (0, -w, 0) x (0, 0, -V) = (+w*V, 0, 0) -> RIGHT (+X).
  const cwBall = runFlight(v3(0, 1.0, 25), v3(0, 4.5, -26), v3(0, -70, 0), 0.9, false);

  assert(ccwBall.pos.x < -1.2, '+omega_y curls LEFT (-X) per right-hand rule', `x=${ccwBall.pos.x.toFixed(2)}m`);
  assert(cwBall.pos.x > 1.2, '-omega_y curls RIGHT (+X) per right-hand rule', `x=${cwBall.pos.x.toFixed(2)}m`);
  assert(
    Math.abs(ccwBall.pos.x + cwBall.pos.x) < 0.02,
    'Left/right sidespin curl is symmetric',
    `sum=${(ccwBall.pos.x + cwBall.pos.x).toFixed(4)}m`
  );
  // Spin decay check
  assert(
    len(ccwBall.omega) > 40 && len(ccwBall.omega) < 69,
    'Aerodynamic spin decay bleeds angular velocity over flight',
    `omegaEnd=${len(ccwBall.omega).toFixed(1)} rad/s`
  );
}

// ---------------------------------------------------------------------------
// 3. Pure Topspin Dip vs Zero-Spin vs Backspin
// ---------------------------------------------------------------------------
console.log('\n3. Topspin Dip vs Zero-Spin vs Backspin');
{
  // Moving along -Z: Topspin has omega_x < 0 (omega x v -> -Y down); Backspin has omega_x > 0 (+Y up).
  const zeroSpin = runFlight(v3(0, 0.2, 24), v3(0, 7.5, -26), v3(0, 0, 0), 0.85, false);
  const topspin = runFlight(v3(0, 0.2, 24), v3(0, 7.5, -26), v3(-75, 0, 0), 0.85, false);
  const backspin = runFlight(v3(0, 0.2, 24), v3(0, 7.5, -26), v3(75, 0, 0), 0.85, false);

  assert(
    topspin.pos.y < zeroSpin.pos.y - 0.8,
    'Pure topspin dips measurably faster than zero-spin at identical launch',
    `topY=${topspin.pos.y.toFixed(2)}m vs zeroY=${zeroSpin.pos.y.toFixed(2)}m`
  );
  assert(
    backspin.pos.y > zeroSpin.pos.y + 0.8,
    'Pure backspin floats measurably higher than zero-spin at identical launch',
    `backY=${backspin.pos.y.toFixed(2)}m vs zeroY=${zeroSpin.pos.y.toFixed(2)}m`
  );
}

// ---------------------------------------------------------------------------
// 4. 3D Foot Contact Coulomb Friction Cone (Low Contact Flat vs Upward Brush)
// ---------------------------------------------------------------------------
console.log('\n4. 3D Foot Contact Launch: omega0 = (r x J_total) / I');
{
  const aimDir = normalize(v3(0, 0.14, -1));
  const slightlyLow = { x: 0, y: -0.24 };

  // Shot A: Slightly low contact + flat forward push -> BACKSPIN (omega0.x > 0 for -Z flight)
  const flatPush = computeKickLaunch({
    aimDir,
    strikeOffset: slightlyLow,
    brush: { x: 0, y: 0 },
    footSurface: 'instep',
    power: 0.72,
  });

  // Shot B: EXACT same slightly low contact + upward brushing swing (instep) -> TOPSPIN (omega0.x < 0)
  const upwardBrush = computeKickLaunch({
    aimDir,
    strikeOffset: slightlyLow,
    brush: { x: 0, y: 0.65 },
    footSurface: 'instep',
    power: 0.72,
  });

  // Shot C: Dead-center laces strike -> minimal spin (knuckleball territory)
  const lacesCenter = computeKickLaunch({
    aimDir,
    strikeOffset: { x: 0, y: 0 },
    brush: { x: 0, y: 0 },
    footSurface: 'laces',
    power: 0.85,
  });

  // Shot D: Side wrap across back face with minor vertical offset -> strong sidespin curl
  const sideWrap = computeKickLaunch({
    aimDir,
    strikeOffset: { x: 0.25, y: -0.1 },
    brush: { x: 0.55, y: 0.25 },
    footSurface: 'instep',
    power: 0.72,
  });

  assert(
    flatPush.omega0.x > 15,
    'Slightly-low contact with flat forward push yields BACKSPIN (omega_x > 0)',
    `omega_x=${flatPush.omega0.x.toFixed(1)} rad/s`
  );
  assert(
    upwardBrush.omega0.x < -15,
    'Exact same slightly-low contact with upward brush (instep) yields TOPSPIN (omega_x < 0)',
    `omega_x=${upwardBrush.omega0.x.toFixed(1)} rad/s`
  );
  assert(
    len(lacesCenter.omega0) < 1e-3 && lacesCenter.launchSpeed > 30,
    'Dead-center laces strike keeps |omega0| ~0 and high speed (knuckleball entry)',
    `|omega|=${len(lacesCenter.omega0).toFixed(4)}, v=${lacesCenter.launchSpeed.toFixed(1)} m/s`
  );
  assert(
    sideWrap.omega0.y > 25,
    'Wrapping across back face yields strong sidespin curl (+omega_y -> left curl)',
    `omega_y=${sideWrap.omega0.y.toFixed(1)} rad/s`
  );
}

// ---------------------------------------------------------------------------
// 5. Low-Spin Fast Shot Knuckleball Lateral Deviation
// ---------------------------------------------------------------------------
console.log('\n5. Low-Spin Fast Shot Knuckleball Effect');
{
  const env = createDefaultEnvironment();
  const knuckleA = createBallState(v3(0, BALL_RADIUS, 28), 0.19);
  knuckleA.vel = v3(0, 6.5, -28);
  knuckleA.omega = v3(0.5, 1.2, -0.4); // |omega| < 5 rad/s, V > 20 m/s
  knuckleA.grounded = false;
  knuckleA.inFlight = true;

  const knuckleB = createBallState(v3(0, BALL_RADIUS, 28), 0.71);
  knuckleB.vel = cloneV3(knuckleA.vel);
  knuckleB.omega = cloneV3(knuckleA.omega);
  knuckleB.grounded = false;
  knuckleB.inFlight = true;

  let maxLatA = 0;
  let maxLatB = 0;
  const steps = Math.round(0.95 / FIXED_DT);
  for (let i = 0; i < steps; i++) {
    stepBallRK4(knuckleA, FIXED_DT, env, true);
    stepBallRK4(knuckleB, FIXED_DT, env, true);
    assertBallFinite(knuckleA, 'knuckleA');
    assertBallFinite(knuckleB, 'knuckleB');
    maxLatA = Math.max(maxLatA, Math.abs(knuckleA.pos.x));
    maxLatB = Math.max(maxLatB, Math.abs(knuckleB.pos.x));
  }

  assert(
    maxLatA > 0.12 && maxLatA < 2.0,
    'Low-spin fast shot exhibits believable non-zero lateral knuckleball deviation',
    `maxLatA=${maxLatA.toFixed(3)}m`
  );
  assert(
    Math.abs(knuckleA.pos.x - knuckleB.pos.x) > 0.08,
    'Different initial seam orientations produce distinct knuckleball trajectories',
    `endA=${knuckleA.pos.x.toFixed(3)}m vs endB=${knuckleB.pos.x.toFixed(3)}m`
  );
}

// ---------------------------------------------------------------------------
// 6. High-Speed (35 m/s) Anti-Tunneling: Ground Plane & Goalposts/Crossbar
// ---------------------------------------------------------------------------
console.log('\n6. High-Speed (35 m/s) Collision & Anti-Tunneling Tests');
{
  const env = createDefaultEnvironment();

  // 6a. Steep downward 35 m/s ground spike
  const spike = createBallState(v3(0, 1.2, 10));
  spike.vel = v3(0, -35, -8);
  spike.grounded = false;
  spike.inFlight = true;
  let minY = Infinity;
  let bounced = false;

  for (let i = 0; i < 60; i++) {
    const prev = cloneV3(spike.pos);
    stepBallRK4(spike, FIXED_DT, env, false);
    const ev = resolveGroundCollision(spike, prev, FIXED_DT, env.gravity);
    assertBallFinite(spike, 'ground spike');
    if (ev && ev.kind === 'ground') bounced = true;
    minY = Math.min(minY, spike.pos.y);
  }
  assert(
    bounced && minY >= BALL_RADIUS - 1e-6 && spike.vel.y > 10,
    '35 m/s downward shot bounces cleanly without tunneling through ground',
    `minY=${minY.toFixed(4)}m, vyAfter=${spike.vel.y.toFixed(1)} m/s`
  );

  // 6b. Direct 35 m/s shot aimed dead-center at left goalpost
  const postShot = createBallState(v3(-POST_HALF_SPAN, 1.2, 5.0));
  postShot.vel = v3(0, 0.35, -35.0);
  postShot.grounded = false;
  postShot.inFlight = true;
  let hitPost = false;
  let minZPost = Infinity;

  for (let i = 0; i < 80; i++) {
    const prev = cloneV3(postShot.pos);
    stepBallRK4(postShot, FIXED_DT, env, false);
    const ev = resolveGoalpostCollisions(postShot, prev);
    assertBallFinite(postShot, 'post shot');
    if (ev && ev.kind === 'post') hitPost = true;
    minZPost = Math.min(minZPost, postShot.pos.z);
  }
  assert(
    hitPost && minZPost > -0.05 && postShot.vel.z > 5,
    '35 m/s shot straight at left goalpost collides and rebounds (no tunneling)',
    `hit=${hitPost}, minZ=${minZPost.toFixed(3)}m, vzAfter=${postShot.vel.z.toFixed(1)} m/s`
  );

  // 6c. Direct 35 m/s shot aimed dead-center at crossbar
  const barShot = createBallState(v3(0, CROSSBAR_CENTER_Y, 4.0));
  barShot.vel = v3(0, 0.3, -35.0);
  barShot.grounded = false;
  barShot.inFlight = true;
  let hitBar = false;
  let minZBar = Infinity;

  for (let i = 0; i < 80; i++) {
    const prev = cloneV3(barShot.pos);
    stepBallRK4(barShot, FIXED_DT, env, false);
    const ev = resolveGoalpostCollisions(barShot, prev);
    assertBallFinite(barShot, 'crossbar shot');
    if (ev && ev.kind === 'post') hitBar = true;
    minZBar = Math.min(minZBar, barShot.pos.z);
  }
  assert(
    hitBar && minZBar > -0.05 && barShot.vel.z > 5,
    '35 m/s shot straight at crossbar collides and rebounds (no tunneling)',
    `hit=${hitBar}, minZ=${minZBar.toFixed(3)}m, vzAfter=${barShot.vel.z.toFixed(1)} m/s`
  );

  // 6d. Ground bounce spin-to-velocity transfer (topspin skips forward vs backspin checks up)
  const makeBounceTest = (wx: number) => {
    const b = createBallState(v3(0, 0.4, 15));
    b.vel = v3(0, -8, -14);
    b.omega = v3(wx, 0, 0);
    b.grounded = false;
    b.inFlight = true;
    for (let i = 0; i < 30; i++) {
      const prev = cloneV3(b.pos);
      stepBallRK4(b, FIXED_DT, env, false);
      resolveGroundCollision(b, prev, FIXED_DT, env.gravity);
    }
    return -b.vel.z; // forward speed along -Z after bounce
  };
  const fwdTop = makeBounceTest(-80);
  const fwdZero = makeBounceTest(0);
  const fwdBack = makeBounceTest(80);
  assert(
    fwdTop > fwdZero + 0.5 && fwdZero > fwdBack + 0.5,
    'Ground bounce transfers spin: topspin skips faster, backspin checks up',
    `top=${fwdTop.toFixed(2)} > zero=${fwdZero.toFixed(2)} > back=${fwdBack.toFixed(2)} m/s`
  );
}

// ---------------------------------------------------------------------------
// 7. Verlet Goal Net Under 35 m/s Direct Impact
// ---------------------------------------------------------------------------
console.log('\n7. Verlet Goal Net Stability & Pocketing Under 35 m/s Direct Impact');
{
  const env = createDefaultEnvironment();
  const net = new VerletGoalNet();
  const ball = createBallState(v3(0.4, 1.3, 1.5));
  ball.vel = v3(0.5, 0.4, -35.0);
  ball.omega = v3(-20, 15, 0);
  ball.grounded = false;
  ball.inFlight = true;

  let goalCrossed = false;
  let peakNetImpact = 0;
  let allNetFinite = true;
  let maxNetCoord = 0;

  const steps = Math.round(1.2 / FIXED_DT);
  for (let i = 0; i < steps; i++) {
    const prev = cloneV3(ball.pos);
    stepBallRK4(ball, FIXED_DT, env, false);
    resolveGoalpostCollisions(ball, prev);
    resolveGroundCollision(ball, prev, FIXED_DT, env.gravity);
    if (!goalCrossed && checkGoalLineCrossed(prev, ball.pos)) {
      goalCrossed = true;
    }
    const imp = net.step(FIXED_DT, env.gravity, env.wind, ball, prev, 6);
    if (imp > peakNetImpact) peakNetImpact = imp;
    assertBallFinite(ball, `net impact step ${i}`);

    for (let p = 0; p < net.positions.length; p++) {
      const val = net.positions[p];
      if (!Number.isFinite(val)) {
        allNetFinite = false;
        break;
      }
      if (Math.abs(val) > maxNetCoord) maxNetCoord = Math.abs(val);
    }
  }

  // Verify pinned frame vertices did not move at all
  let maxPinnedDrift = 0;
  for (let i = 0; i < net.particleCount; i++) {
    if (!net.pinned[i]) continue;
    const i3 = i * 3;
    const dx = net.positions[i3] - net.restPositions[i3];
    const dy = net.positions[i3 + 1] - net.restPositions[i3 + 1];
    const dz = net.positions[i3 + 2] - net.restPositions[i3 + 2];
    const drift = Math.hypot(dx, dy, dz);
    if (drift > maxPinnedDrift) maxPinnedDrift = drift;
  }

  assert(goalCrossed, 'Direct 35 m/s shot registers goal-line crossing');
  assert(allNetFinite && maxNetCoord < 6.0, 'All Verlet net vertices stay finite and bounded', `maxCoord=${maxNetCoord.toFixed(2)}m`);
  assert(maxPinnedDrift < 1e-6, 'Pinned frame & ground anchor vertices remain stationary', `maxDrift=${maxPinnedDrift.toExponential(2)}m`);
  assert(
    peakNetImpact > 15 && ball.pos.z < -0.1 && ball.pos.z > -2.4 && len(ball.vel) < 3.0,
    '35 m/s ball pockets into net, transfers energy, and settles cleanly inside goal',
    `peakImpact=${peakNetImpact.toFixed(1)} m/s, endZ=${ball.pos.z.toFixed(2)}m, endSpeed=${len(ball.vel).toFixed(2)} m/s`
  );
}

// ---------------------------------------------------------------------------
// 8. Wall, Goalkeeper & Environment Edge Cases
// ---------------------------------------------------------------------------
console.log('\n8. Defensive Wall, Goalkeeper & Environmental Edge Cases');
{
  const env = createDefaultEnvironment();
  const spot = v3(0, BALL_RADIUS, 20);

  // 8a. Chest-height shot hits jumping wall
  const jumpingWall = createWallState(spot, 4, true, true);
  const wallBall = createBallState(spot);
  wallBall.vel = v3(0, 5.2, -25);
  wallBall.grounded = false;
  wallBall.inFlight = true;
  let hitJumpingWall = false;

  for (let i = 0; i < 160; i++) {
    const prev = cloneV3(wallBall.pos);
    stepBallRK4(wallBall, FIXED_DT, env, false);
    stepWall(jumpingWall, true, wallBall.flightTime, FIXED_DT, env.gravity);
    const wHit = resolveWallCollisions(wallBall, prev, jumpingWall);
    resolveGroundCollision(wallBall, prev, FIXED_DT, env.gravity);
    assertBallFinite(wallBall, 'wall chest test');
    if (wHit) hitJumpingWall = true;
  }
  assert(hitJumpingWall, 'Chest-height shot into defensive wall collides with wall capsule');

  // 8b. Low shot blocked by stationary wall, slips under jumping wall
  const staticWall = createWallState(spot, 4, true, false);
  const lowBallStatic = createBallState(spot);
  lowBallStatic.vel = v3(0, 2.2, -25);
  lowBallStatic.grounded = false;
  lowBallStatic.inFlight = true;
  let hitStaticWall = false;
  for (let i = 0; i < 160; i++) {
    const prev = cloneV3(lowBallStatic.pos);
    stepBallRK4(lowBallStatic, FIXED_DT, env, false);
    stepWall(staticWall, true, lowBallStatic.flightTime, FIXED_DT, env.gravity);
    if (resolveWallCollisions(lowBallStatic, prev, staticWall)) hitStaticWall = true;
    resolveGroundCollision(lowBallStatic, prev, FIXED_DT, env.gravity);
  }
  assert(hitStaticWall, 'Low shot hits non-jumping defensive wall');

  // 8c. Pro goalkeeper dive & interception
  const keeper = createGoalkeeperState(spot, 'pro');
  const gkBall = createBallState(spot);
  gkBall.vel = v3(0.8, 3.8, -22);
  gkBall.grounded = false;
  gkBall.inFlight = true;
  let keeperDived = false;

  for (let i = 0; i < 240; i++) {
    const prev = cloneV3(gkBall.pos);
    stepBallRK4(gkBall, FIXED_DT, env, false);
    stepGoalkeeper(keeper, gkBall, FIXED_DT, env.gravity);
    resolveGoalkeeperCollisions(gkBall, prev, keeper);
    resolveGroundCollision(gkBall, prev, FIXED_DT, env.gravity);
    assertBallFinite(gkBall, 'keeper test');
    if (keeper.diveActive) keeperDived = true;
  }
  assert(keeperDived, 'Pro goalkeeper reacts after delay and executes kinematic dive arc');

  // 8d. Crosswind deflection & high-altitude reduced drag
  const windEnv = createDefaultEnvironment();
  windEnv.wind = v3(10, 0, 0); // strong crosswind blowing +X
  const windBall = createBallState(v3(0, 0.5, 25));
  windBall.vel = v3(0, 6, -26);
  windBall.grounded = false;
  windBall.inFlight = true;
  for (let i = 0; i < 220; i++) {
    stepBallRK4(windBall, FIXED_DT, windEnv, false);
    assertBallFinite(windBall, 'wind test');
  }
  assert(windBall.pos.x > 0.4, 'Crosswind (+X) pushes ball measurably downwind', `x=${windBall.pos.x.toFixed(2)}m`);

  const altEnv = createDefaultEnvironment();
  altEnv.altitudeM = 3000;
  altEnv.airDensity = computeAirDensity(3000, 15);
  const seaBall = runFlight(v3(0, 0.5, 30), v3(0, 6, -30), v3(0, 0, 0), 0.9, false);
  const altBall = createBallState(v3(0, 0.5, 30));
  altBall.vel = v3(0, 6, -30);
  altBall.grounded = false;
  altBall.inFlight = true;
  for (let i = 0; i < Math.round(0.9 / FIXED_DT); i++) {
    const prev = cloneV3(altBall.pos);
    stepBallRK4(altBall, FIXED_DT, altEnv, false);
    resolveGroundCollision(altBall, prev, FIXED_DT, altEnv.gravity);
    assertBallFinite(altBall, 'altitude test');
  }
  assert(
    altBall.pos.z < seaBall.pos.z - 0.4,
    'High altitude (lower air density) carries measurably farther than sea level',
    `altZ=${altBall.pos.z.toFixed(2)}m vs seaZ=${seaBall.pos.z.toFixed(2)}m`
  );
}

// ---------------------------------------------------------------------------
// 9. Regression & Edge-Case Coverage (Keeper Intercept, Net Outside/Corner,
//    Extreme Contact, Default Presets, Atmosphere Temp, Replay Pooling)
// ---------------------------------------------------------------------------
console.log('\n9. Regression & Edge-Case Verification');
{
  const env = createDefaultEnvironment();

  // 9a. Pro goalkeeper times high-corner dive peak at ball arrival, saves, and lands on turf
  const spot = v3(0, BALL_RADIUS, 20);
  const proGk = createGoalkeeperState(spot, 'pro');
  const cornerBall = createBallState(spot);
  cornerBall.vel = v3(3.1, 6.6, -24.5);
  cornerBall.grounded = false;
  cornerBall.inFlight = true;
  let proSaved = false;
  for (let i = 0; i < 480; i++) {
    const prev = cloneV3(cornerBall.pos);
    stepBallRK4(cornerBall, FIXED_DT, env, false);
    stepGoalkeeper(proGk, cornerBall, FIXED_DT, env.gravity);
    if (resolveGoalkeeperCollisions(cornerBall, prev, proGk)) proSaved = true;
    resolveGroundCollision(cornerBall, prev, FIXED_DT, env.gravity);
    assertBallFinite(cornerBall, `proGk step ${i}`);
  }
  const landedPelvisY = proGk.hitboxes[0].a.y;
  assert(proSaved, 'Pro goalkeeper peaks at intercept and saves reachable high-corner shot');
  assert(
    proGk.pos.y <= 1e-4 && landedPelvisY < 0.5,
    'Goalkeeper settles cleanly onto turf after horizontal dive',
    `posY=${proGk.pos.y.toFixed(3)}m, pelvisY=${landedPelvisY.toFixed(2)}m`
  );

  // 9b. Default center20 curling free kick clears jumping wall cleanly and scores
  const centerPreset = SPOT_PRESETS[0];
  const defaultLaunch = computeKickLaunch({
    aimDir: normalize(sub(centerPreset.defaultTarget, centerPreset.position)),
    strikeOffset: { x: 0.18, y: -0.15 },
    brush: { x: 0.28, y: 0.44 },
    footSurface: 'instep',
    power: 0.72,
  });
  const defBall = createBallState(centerPreset.position);
  defBall.vel = cloneV3(defaultLaunch.vel0);
  defBall.omega = cloneV3(defaultLaunch.omega0);
  defBall.grounded = false;
  defBall.inFlight = true;
  const defWall = createWallState(centerPreset.position, 4, true, true);
  let defHitWall = false;
  let defGoal = false;
  for (let i = 0; i < 500; i++) {
    const prev = cloneV3(defBall.pos);
    stepBallRK4(defBall, FIXED_DT, env, false);
    stepWall(defWall, true, defBall.flightTime, FIXED_DT, env.gravity);
    if (resolveWallCollisions(defBall, prev, defWall)) defHitWall = true;
    resolveGoalpostCollisions(defBall, prev);
    resolveGroundCollision(defBall, prev, FIXED_DT, env.gravity);
    if (!defGoal && checkGoalLineCrossed(prev, defBall.pos)) defGoal = true;
  }
  assert(
    !defHitWall && defGoal,
    'Default Center 20m instep free kick clears jumping wall and crosses goal line',
    `rpm=${defaultLaunch.spinRpm.toFixed(0)}, hitWall=${defHitWall}, goal=${defGoal}`
  );

  // 9c. 36 m/s top-corner junction simultaneous post + crossbar + Verlet net stability
  const cornerNet = new VerletGoalNet();
  const cornerMissile = createBallState(v3(-3.55, 2.33, 1.5));
  cornerMissile.vel = v3(-0.2, 0.2, -36.0);
  cornerMissile.grounded = false;
  cornerMissile.inFlight = true;
  let cornerNetFinite = true;
  let cornerMaxCoord = 0;
  for (let i = 0; i < 240; i++) {
    const prev = cloneV3(cornerMissile.pos);
    stepBallRK4(cornerMissile, FIXED_DT, env, false);
    resolveGoalpostCollisions(cornerMissile, prev);
    resolveGroundCollision(cornerMissile, prev, FIXED_DT, env.gravity);
    cornerNet.step(FIXED_DT, env.gravity, env.wind, cornerMissile, prev, 6);
    assertBallFinite(cornerMissile, `cornerMissile step ${i}`);
    for (let k = 0; k < cornerNet.positions.length; k++) {
      const val = cornerNet.positions[k];
      if (!Number.isFinite(val)) cornerNetFinite = false;
      else if (Math.abs(val) > cornerMaxCoord) cornerMaxCoord = Math.abs(val);
    }
  }
  assert(
    cornerNetFinite && cornerMaxCoord < 6.0,
    '36 m/s top-corner post/crossbar/net junction stays finite and bounded',
    `maxCoord=${cornerMaxCoord.toFixed(2)}m`
  );

  // 9d. Ball outside side net is never pulled inward into goal by interior envelope clamp
  const sideNet = new VerletGoalNet();
  const outsideBall = createBallState(v3(3.98, 1.2, -0.3));
  outsideBall.vel = v3(-8.0, 0, -10.0);
  outsideBall.grounded = false;
  outsideBall.inFlight = true;
  let enteredGoalFromOutside = false;
  for (let i = 0; i < 120; i++) {
    const prev = cloneV3(outsideBall.pos);
    stepBallRK4(outsideBall, FIXED_DT, env, false);
    resolveGoalpostCollisions(outsideBall, prev);
    resolveGroundCollision(outsideBall, prev, FIXED_DT, env.gravity);
    sideNet.step(FIXED_DT, env.gravity, env.wind, outsideBall, prev, 6);
    if (outsideBall.pos.x < 3.66 && outsideBall.pos.z < -0.1 && outsideBall.pos.z > -2.0) {
      enteredGoalFromOutside = true;
    }
  }
  assert(
    !enteredGoalFromOutside,
    'Shot hitting outside of side net stays outside goal (no interior clamp pull)',
    `endX=${outsideBall.pos.x.toFixed(2)}m`
  );

  // 9e. Extreme contact + opposite extreme brush & degenerate zero aimDir remain finite
  let extremeValid = true;
  for (const surf of ['laces', 'instep', 'outside'] as const) {
    const res = computeKickLaunch({
      aimDir: normalize(v3(0, 0.14, -1)),
      strikeOffset: { x: 0.72, y: -0.72 },
      brush: { x: -1.25, y: 1.25 },
      footSurface: surf,
      power: 1.0,
    });
    if (
      !isFiniteVec3(res.vel0) ||
      !isFiniteVec3(res.omega0) ||
      res.vel0.y < 0 ||
      res.launchSpeed < 10 ||
      res.launchSpeed > 40
    ) {
      extremeValid = false;
    }
  }
  const zeroAimRes = computeKickLaunch({
    aimDir: v3(0, 0, 0),
    strikeOffset: { x: 0.2, y: 0.2 },
    brush: { x: 0.3, y: 0.3 },
    footSurface: 'instep',
    power: 0.7,
  });
  assert(
    extremeValid && isFiniteVec3(zeroAimRes.vel0) && zeroAimRes.launchSpeed > 15,
    'Extreme grazing contact/brush & zero aimDir produce finite safe launch vectors',
    `zeroAimSpeed=${zeroAimRes.launchSpeed.toFixed(1)} m/s`
  );

  // 9f. Temperature affects air density (hotter air is less dense)
  const rhoCold = computeAirDensity(0, 0);
  const rhoHot = computeAirDensity(0, 35);
  assert(
    rhoHot < rhoCold * 0.92,
    'Higher ambient temperature reduces air density',
    `0C=${rhoCold.toFixed(3)} vs 35C=${rhoHot.toFixed(3)} kg/m^3`
  );

  // 9g. ReplayRecorder captures at 60 Hz, loops cleanly at 0.25x/1.0x, and reuses pooled Float32Arrays
  const recorder = new ReplayRecorder();
  const netForReplay = new VerletGoalNet();
  const wallForReplay = createWallState(spot, 4, true, true);
  const gkForReplay = createGoalkeeperState(spot, 'normal');
  const repBall = createBallState(spot);
  for (let i = 0; i < 120; i++) {
    repBall.pos.z = 20 - i * 0.1;
    repBall.flightTime = i * FIXED_DT;
    recorder.recordStep(
      FIXED_DT,
      repBall.flightTime,
      repBall.pos,
      repBall.vel,
      repBall.quat,
      repBall.lastForces,
      wallForReplay.defenders,
      gkForReplay.hitboxes,
      netForReplay.positions
    );
  }
  assert(
    recorder.hasRecording() && recorder.getFrameCount() >= 25 && recorder.getFrameCount() <= 35,
    'ReplayRecorder captures ~60 Hz frames from 240 Hz substeps',
    `frames=${recorder.getFrameCount()}`
  );
  recorder.startPlayback();
  const firstBufRef = recorder.advance(0.0, 0.25)?.netPositions;
  const secondFrame = recorder.advance(1.5, 1.0); // exceeds duration -> loops back cleanly
  recorder.clear();
  recorder.recordStep(
    FIXED_DT,
    0,
    repBall.pos,
    repBall.vel,
    repBall.quat,
    repBall.lastForces,
    wallForReplay.defenders,
    gkForReplay.hitboxes,
    netForReplay.positions
  );
  // Record two more to enable playback & check pooled buffer identity for slot 0
  recorder.recordStep(1 / 60, 1 / 60, repBall.pos, repBall.vel, repBall.quat, repBall.lastForces, wallForReplay.defenders, gkForReplay.hitboxes, netForReplay.positions);
  recorder.recordStep(1 / 60, 2 / 60, repBall.pos, repBall.vel, repBall.quat, repBall.lastForces, wallForReplay.defenders, gkForReplay.hitboxes, netForReplay.positions);
  recorder.startPlayback();
  const reusedBufRef = recorder.advance(0.0, 1.0)?.netPositions;
  assert(
    Boolean(secondFrame) && firstBufRef !== undefined && firstBufRef === reusedBufRef,
    'ReplayRecorder loops cleanly and reuses pooled net Float32Array buffers across shots'
  );
}

console.log(`\n=== Verification Complete: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  throw new Error(`Physics verification failed: ${failed} assertion(s) failed`);
}
