import * as THREE from 'three';
import { PLAYERS, PLAYERS_BY_ID } from '../src/data/players';
import {
  SCENARIOS,
  getBroadcastTitle,
  getScoreAfterGoal,
} from '../src/data/scenarios';
import {
  createEnvironmentForScenario,
  evaluateReplicationScore,
  simulateScenarioShot,
} from '../src/sim/scenarioPhysics';
import { ProgressStore, parseProgressJson } from '../src/sim/storage';
import { computeKickLaunch, createBallState, stepBallRK4 } from '../src/physics/ballPhysics';
import { FIXED_DT } from '../src/physics/constants';
import { clamp, cloneV3, len, normalize, sub, v3 } from '../src/physics/vec3';
import { buildJerseySvg } from '../src/ui/playerCard';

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

console.log('=== Free Kick Legends: Catalog, Physics & Collection Verification ===\n');

// ---------------------------------------------------------------------------
// 1. Player Profiles Integrity
// ---------------------------------------------------------------------------
console.log('1. Famous Player Free-Kick Profiles (18 Legends)');
{
  const ids = new Set(PLAYERS.map((p) => p.id));
  assert(PLAYERS.length >= 18, 'At least 18 famous player profiles exist', `count=${PLAYERS.length}`);
  assert(ids.size === PLAYERS.length, 'All player profile IDs are unique');

  let allStatsValid = true;
  let allRepresented = true;
  for (const p of PLAYERS) {
    const vals = Object.values(p.stats);
    if (vals.some((v) => v < 50 || v > 99) || p.ovr < 80 || p.ovr > 99) {
      allStatsValid = false;
    }
    const hasScenario = SCENARIOS.some((s) => s.playerId === p.id);
    if (!hasScenario) allRepresented = false;
  }
  assert(allStatsValid, 'All player FIFA OVR and 6 FK stats sit in realistic bounds');
  assert(allRepresented, 'Every player profile has at least one playable iconic scenario');
}

// ---------------------------------------------------------------------------
// 2. Scenario Spatial Variety & Broadcast Metadata
// ---------------------------------------------------------------------------
console.log('\n2. Iconic Free-Kick Situations Spatial Variety & Broadcast Metadata');
{
  const ids = new Set(SCENARIOS.map((s) => s.id));
  assert(SCENARIOS.length >= 20, 'At least 20 iconic free-kick situations exist', `count=${SCENARIOS.length}`);
  assert(ids.size === SCENARIOS.length, 'All scenario IDs are unique');

  let minX = Infinity;
  let maxX = -Infinity;
  let minDist = Infinity;
  let maxDist = -Infinity;
  let allLinksValid = true;
  let allBroadcastStringsValid = true;

  for (const s of SCENARIOS) {
    const dist = Math.hypot(s.spotPos.x, s.spotPos.z);
    minX = Math.min(minX, s.spotPos.x);
    maxX = Math.max(maxX, s.spotPos.x);
    minDist = Math.min(minDist, dist);
    maxDist = Math.max(maxDist, dist);

    if (!PLAYERS_BY_ID[s.playerId]) allLinksValid = false;
    const title = getBroadcastTitle(s);
    const after = getScoreAfterGoal(s);
    const sumBefore = s.scoreBefore[0] + s.scoreBefore[1];
    const sumAfter = after[0] + after[1];
    if (!title.includes(' - ') || !title.includes(String(s.year)) || sumAfter !== sumBefore + 1) {
      allBroadcastStringsValid = false;
    }
  }

  assert(allLinksValid, 'Every scenario references a valid player profile');
  assert(allBroadcastStringsValid, 'Broadcast titles and post-goal score increments are valid');
  assert(
    minDist <= 20.5 && maxDist >= 34.0,
    'Free-kick distances span close edge-of-box to long-range screamers',
    `min=${minDist.toFixed(1)}m, max=${maxDist.toFixed(1)}m`
  );
  assert(
    minX <= -10.0 && maxX >= 10.0,
    'Free-kick angles span far-left wing to far-right wing',
    `x=[${minX.toFixed(1)}m, ${maxX.toFixed(1)}m]`
  );
}

// ---------------------------------------------------------------------------
// 3. Full Physics Verification of ALL 22 Reference Broadcast Shots
// ---------------------------------------------------------------------------
console.log('\n3. Full Physics Verification of All 22 Real-Life Broadcast Shots');
{
  for (const s of SCENARIOS) {
    const sim = simulateScenarioShot(s, s.referenceKick, true);
    const okGoal = sim.outcome === 'GOAL' && !sim.hitWall && !sim.hitKeeper && !sim.hitPost;
    const starDist = sim.starDistanceM ?? 999;
    const okStar = starDist <= 0.16;
    const okReplay = sim.frames.length >= 40 && sim.ribbon.length >= 12;

    assert(
      okGoal && okStar && okReplay,
      `#${s.order} ${getBroadcastTitle(s)} (${PLAYERS_BY_ID[s.playerId].name} ${s.minute})`,
      `outcome=${sim.outcome}, starErr=${starDist.toFixed(3)}m, spd=${sim.launchSpeedKmh.toFixed(0)}km/h, bend=${sim.maxLateralBendM.toFixed(1)}m, frames=${sim.frames.length}`
    );
  }
}

// ---------------------------------------------------------------------------
// 4. Replication Scoring & Star Tiers Edge Cases
// ---------------------------------------------------------------------------
console.log('\n4. Replication Accuracy & Star Rating Edge Cases');
{
  const star = v3(-2.85, 2.02, 0);
  const miss = evaluateReplicationScore('MISS', null, star, 3.0, 3.2, 90, 92);
  const bullseye = evaluateReplicationScore('GOAL', v3(-2.80, 2.00, 0), star, 3.1, 3.2, 91, 92);
  const solid = evaluateReplicationScore('GOAL', v3(-1.90, 1.75, 0), star, 2.5, 3.2, 86, 92);
  const farCorner = evaluateReplicationScore('GOAL', v3(2.40, 0.50, 0), star, 0.4, 3.2, 70, 92);

  assert(miss.stars === 0 && miss.similarityPct === 0 && miss.starDistanceM === null, 'Missed shot awards 0 stars');
  assert(
    bullseye.stars === 3 && bullseye.similarityPct >= 95 && (bullseye.starDistanceM ?? 9) < 0.1,
    'Bullseye star strike awards 3 stars & >=95% match',
    `stars=${bullseye.stars}, match=${bullseye.similarityPct}%`
  );
  assert(
    solid.stars === 2,
    'Close corner goal (~1.0m from star) awards 2 stars',
    `stars=${solid.stars}, dist=${solid.starDistanceM?.toFixed(2)}m`
  );
  assert(
    farCorner.stars === 1 && farCorner.similarityPct >= 18,
    'Opposite-corner goal still completes level with 1 star',
    `stars=${farCorner.stars}, match=${farCorner.similarityPct}%`
  );
}

// ---------------------------------------------------------------------------
// 5. Broadcast Collection Storage & Corruption Recovery
// ---------------------------------------------------------------------------
console.log('\n5. Collection Persistence & Corrupt JSON Recovery');
{
  const empty = parseProgressJson(null);
  const corrupt = parseProgressJson('{bad json!!!');
  const wrongShape = parseProgressJson('{"collection":{"x":{"bad":true}}}');
  assert(Object.keys(empty.collection).length === 0, 'Null JSON initializes clean empty progress');
  assert(Object.keys(corrupt.collection).length === 0, 'Corrupt JSON recovers safely without throwing');
  assert(Object.keys(wrongShape.collection).length === 0, 'Malformed collection entries are filtered out');

  const store = new ProgressStore();
  const s = SCENARIOS[0];
  const r1 = store.recordGoal(s.id, 1, 2.1, 52, 3, s.referenceKick);
  const r2 = store.recordGoal(s.id, 3, 0.18, 96, 4, s.referenceKick);
  const r3 = store.recordGoal(s.id, 2, 0.95, 78, 5, s.referenceKick);
  store.recordMiss();

  const saved = store.getCollected(s.id);
  assert(r1.isNewUnlock && !r2.isNewUnlock && r2.isNewBest && !r3.isNewBest, 'Unlock and personal-best tracking work accurately');
  assert(
    saved !== null && saved.bestStars === 3 && saved.bestSimilarityPct === 96,
    'Collection keeps highest star rating and best shot record',
    `bestStars=${saved?.bestStars}, bestMatch=${saved?.bestSimilarityPct}%`
  );
  assert(
    store.getState().bestStreak === 3 && store.getState().currentStreak === 0,
    'Streak increments on consecutive goals and resets on miss'
  );
}

// ---------------------------------------------------------------------------
// 6. Regression Checks: Knuckleball Physics, Camera Frustum, SVG & Jersey UVs
// ---------------------------------------------------------------------------
console.log('\n6. Regression Checks (Knuckleball, Camera Frustum, SVG & Jersey UVs)');
{
  // 6a. Signature knuckleball scenarios actually trigger low-spin aerodynamic knuckle force
  const knuckleIds = ['ronaldo-portsmouth-2008', 'juninho-barca-2009', 'bale-rayo-2014'];
  for (const id of knuckleIds) {
    const s = SCENARIOS.find((x) => x.id === id)!;
    const rk = s.referenceKick;
    const aimDir = normalize(sub(rk.aimTarget, s.spotPos));
    const launch = computeKickLaunch({
      aimDir,
      strikeOffset: rk.strikeOffset,
      brush: rk.brush,
      footSurface: rk.footSurface,
      power: rk.power,
    });
    const env = createEnvironmentForScenario(s);
    const ball = createBallState(s.spotPos, rk.seamSeed);
    ball.vel = cloneV3(launch.vel0);
    ball.omega = cloneV3(launch.omega0);
    ball.grounded = false;
    ball.inFlight = true;
    let maxKnuckleN = 0;
    for (let i = 0; i < 450; i++) {
      stepBallRK4(ball, FIXED_DT, env, true);
      maxKnuckleN = Math.max(maxKnuckleN, len(ball.lastForces.knuckle));
      if (ball.pos.z < 0) break;
    }
    assert(
      launch.spinRpm <= 60 && maxKnuckleN >= 1.5,
      `Knuckleball signature ${id} triggers true drag-crisis knuckle wobble`,
      `rpm=${Math.round(launch.spinRpm)}, maxKnuckle=${maxKnuckleN.toFixed(2)}N`
    );
  }

  // 6b. All 22 reference aimTargets sit comfortably inside Behind-Ball camera frustum (below scorebug)
  const cam = new THREE.PerspectiveCamera(52, 16 / 9, 0.15, 200);
  let maxAimNdcY = -Infinity;
  let minBallNdcY = Infinity;
  for (const s of SCENARIOS) {
    const dist = Math.hypot(s.spotPos.x, s.spotPos.z) || 1;
    const ux = s.spotPos.x / dist;
    const uz = s.spotPos.z / dist;
    const lookY = clamp(2.3 + (dist - 20) * 0.09, 2.3, 3.5);
    cam.position.set(s.spotPos.x + ux * 6.6, 1.85, s.spotPos.z + uz * 6.6);
    cam.lookAt(0, lookY, 0);
    cam.updateMatrixWorld();
    const pAim = new THREE.Vector3(s.referenceKick.aimTarget.x, s.referenceKick.aimTarget.y, 0).project(cam);
    const pBall = new THREE.Vector3(s.spotPos.x, s.spotPos.y, s.spotPos.z).project(cam);
    maxAimNdcY = Math.max(maxAimNdcY, pAim.y);
    minBallNdcY = Math.min(minBallNdcY, pBall.y);
  }
  assert(
    maxAimNdcY <= 0.72 && minBallNdcY >= -0.66,
    'All 22 scenarios frame ball above power bar and aimTarget below scorebug',
    `maxAimNdcY=${maxAimNdcY.toFixed(2)}, minBallNdcY=${minBallNdcY.toFixed(2)}`
  );

  // 6c. Progressive ribbon timestamps are monotonic
  const sampleSim = simulateScenarioShot(SCENARIOS[0], SCENARIOS[0].referenceKick, true);
  let monotonic = sampleSim.ribbon.length >= 12;
  for (let i = 1; i < sampleSim.ribbon.length; i++) {
    if (sampleSim.ribbon[i].t < sampleSim.ribbon[i - 1].t) monotonic = false;
  }
  assert(monotonic, 'Split-screen ribbon samples carry monotonically increasing timestamps');

  // 6d. Inline SVG jersey defines all referenced gradients & clipPaths
  const svg = buildJerseySvg('#dc2626', '#f8fafc', '#ffffff', 'stripes', 7, 46);
  const refs = [...svg.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
  const allRefsDefined = refs.length >= 2 && refs.every((id) => svg.includes(`id="${id}"`));
  assert(allRefsDefined, 'Inline SVG jersey defines every clipPath and linearGradient it references');

  // 6e. Rotated torso CylinderGeometry maps u=0.25 to +Z (chest) and u=0.75 to -Z (back)
  const torsoGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true);
  torsoGeo.rotateY(-Math.PI / 2);
  const pos = torsoGeo.attributes.position;
  const uv = torsoGeo.attributes.uv;
  let chestZ = 0;
  let backZ = 0;
  for (let i = 0; i <= 8; i++) {
    const u = uv.getX(i);
    if (Math.abs(u - 0.25) < 0.01) chestZ = pos.getZ(i);
    if (Math.abs(u - 0.75) < 0.01) backZ = pos.getZ(i);
  }
  assert(
    chestZ > 0.99 && backZ < -0.99,
    '3D jersey torso UV aligns chest (u=0.25) to +Z and squad number (u=0.75) to -Z',
    `chestZ=${chestZ.toFixed(2)}, backZ=${backZ.toFixed(2)}`
  );
}

console.log(`\n=== Catalog Verification Complete: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  throw new Error(`Catalog verification failed: ${failed} assertion(s) failed`);
}
