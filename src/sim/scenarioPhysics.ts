import {
  FreeKickScenario,
  ReferenceKickSetup,
} from '../data/scenarios';
import {
  KickParameters,
  computeKickLaunch,
  createBallState,
  stepBallRK4,
} from '../physics/ballPhysics';
import {
  BALL_MASS,
  EnvironmentConfig,
  FIXED_DT,
  ShotOutcome,
  computeAirDensity,
  createDefaultEnvironment,
} from '../physics/constants';
import {
  createGoalkeeperState,
  createWallState,
  getGoalLineCrossingPoint,
  resolveGoalkeeperCollisions,
  resolveGoalpostCollisions,
  resolveGroundCollision,
  resolveWallCollisions,
  stepGoalkeeper,
  stepWall,
} from '../physics/collisions';
import { VerletGoalNet } from '../physics/netPhysics';
import { Vec3, clamp, cloneQuat, cloneV3, len, normalize, sub, v3 } from '../physics/vec3';
import { ReplayFrame } from './replay';

export interface RibbonPoint {
  t: number;
  pos: Vec3;
  speed: number;
  lateralAccel: number;
}

export interface ShotSimulationSummary {
  outcome: ShotOutcome;
  goalCrossPos: Vec3 | null;
  starDistanceM: number | null;
  stars: 0 | 1 | 2 | 3;
  similarityPct: number;
  launchSpeedKmh: number;
  spinRpm: number;
  maxLateralBendM: number;
  flightTimeS: number;
  hitWall: boolean;
  hitKeeper: boolean;
  hitPost: boolean;
  frames: ReplayFrame[];
  ribbon: RibbonPoint[];
}

export function createEnvironmentForScenario(scenario: FreeKickScenario): EnvironmentConfig {
  const env = createDefaultEnvironment();
  env.altitudeM = scenario.atmosphere.altitudeM;
  env.temperatureC = scenario.atmosphere.temperatureC;
  env.airDensity = computeAirDensity(env.altitudeM, env.temperatureC);
  const rad = (scenario.atmosphere.windAngleDeg * Math.PI) / 180;
  env.wind = v3(
    Math.sin(rad) * scenario.atmosphere.windSpeed,
    0,
    -Math.cos(rad) * scenario.atmosphere.windSpeed
  );
  return env;
}

/**
 * Evaluates star rating (0–3) and replication similarity (%) for a goal vs the real-life star spot.
 */
export function evaluateReplicationScore(
  outcome: ShotOutcome,
  goalCrossPos: Vec3 | null,
  targetStarPos: Vec3,
  playerBendM: number,
  refBendM: number,
  playerSpeedKmh: number,
  refSpeedKmh: number
): { starDistanceM: number | null; stars: 0 | 1 | 2 | 3; similarityPct: number } {
  if (outcome !== 'GOAL' || !goalCrossPos) {
    return { starDistanceM: null, stars: 0, similarityPct: 0 };
  }

  const dx = goalCrossPos.x - targetStarPos.x;
  const dy = goalCrossPos.y - targetStarPos.y;
  const starDistanceM = Math.hypot(dx, dy);

  // Spot accuracy carries 72% of similarity; curve & pace carry 28%
  const spotScore = clamp(1 - starDistanceM / 3.2, 0, 1);
  const bendDiff = Math.abs(playerBendM - refBendM);
  const bendScore = clamp(1 - bendDiff / Math.max(1.8, refBendM + 0.8), 0, 1);
  const speedDiff = Math.abs(playerSpeedKmh - refSpeedKmh);
  const speedScore = clamp(1 - speedDiff / 38, 0, 1);

  const similarityPct = Math.round(
    clamp((spotScore * 0.72 + bendScore * 0.16 + speedScore * 0.12) * 100, 18, 100)
  );

  let stars: 1 | 2 | 3 = 1;
  if (starDistanceM <= 0.65 || similarityPct >= 86) {
    stars = 3;
  } else if (starDistanceM <= 1.35 || similarityPct >= 70) {
    stars = 2;
  }

  return { starDistanceM, stars, similarityPct };
}

/**
 * Deterministically simulates a free kick in the given scenario through the full physics stack
 * (RK4 ball, jumping wall, kinematic keeper, goalposts, ground, Verlet net) and optionally
 * records 60 Hz ReplayFrame snapshots for side-by-side 3D Broadcast playback.
 */
export function simulateScenarioShot(
  scenario: FreeKickScenario,
  kick: ReferenceKickSetup,
  recordFrames = true,
  refStats?: { bendM: number; speedKmh: number }
): ShotSimulationSummary {
  const env = createEnvironmentForScenario(scenario);
  const aimDir = normalize(sub(kick.aimTarget, scenario.spotPos));
  const params: KickParameters = {
    aimDir,
    strikeOffset: kick.strikeOffset,
    brush: kick.brush,
    footSurface: kick.footSurface,
    power: kick.power,
  };

  const launch = computeKickLaunch(params);
  const ball = createBallState(scenario.spotPos, kick.seamSeed);
  ball.vel = cloneV3(launch.vel0);
  ball.omega = cloneV3(launch.omega0);
  ball.grounded = false;
  ball.inFlight = true;

  const wall = createWallState(
    scenario.spotPos,
    scenario.wallCount,
    scenario.wallCount > 0,
    scenario.wallJump
  );
  const keeper = createGoalkeeperState(scenario.spotPos, scenario.keeperSkill);
  const net = new VerletGoalNet();

  const launchSpeedKmh = launch.launchSpeed * 3.6;
  const spinRpm = launch.spinRpm;
  const launchHorizDir = normalize(v3(launch.vel0.x, 0, launch.vel0.z));

  let outcome: ShotOutcome = 'PENDING';
  let goalCrossPos: Vec3 | null = null;
  let maxLateralBendM = 0;
  let resolvedFlightTimeS = 0;
  let collidedBeforeGoal = false;
  let hitWall = false;
  let hitKeeper = false;
  let hitPost = false;

  const frames: ReplayFrame[] = [];
  const ribbon: RibbonPoint[] = [];
  const sampleInterval = 1 / 60;
  let sampleAccum = sampleInterval;

  // Simulate up to 5.1s (matches live gameplay 4.2s timeout + 0.85s post-goal net settle)
  const maxSteps = Math.ceil(5.1 / FIXED_DT);
  let postOutcomeTimer = 0;

  for (let step = 0; step < maxSteps; step++) {
    const prevPos = cloneV3(ball.pos);

    if (!ball.grounded || len(ball.vel) > 0.03) {
      stepBallRK4(ball, FIXED_DT, env, true);
    } else {
      ball.flightTime += FIXED_DT;
    }

    stepWall(wall, ball.inFlight, ball.flightTime, FIXED_DT, env.gravity);
    stepGoalkeeper(keeper, ball, FIXED_DT, env.gravity);

    if (resolveWallCollisions(ball, prevPos, wall)) {
      collidedBeforeGoal = true;
      hitWall = true;
    }
    if (resolveGoalkeeperCollisions(ball, prevPos, keeper)) {
      collidedBeforeGoal = true;
      hitKeeper = true;
    }
    if (resolveGoalpostCollisions(ball, prevPos)) {
      collidedBeforeGoal = true;
      hitPost = true;
    }
    resolveGroundCollision(ball, prevPos, FIXED_DT, env.gravity);
    net.step(FIXED_DT, env.gravity, env.wind, ball, prevPos, 6);

    if (!collidedBeforeGoal && outcome === 'PENDING' && ball.pos.z > -0.2) {
      const dx = ball.pos.x - scenario.spotPos.x;
      const dz = ball.pos.z - scenario.spotPos.z;
      const perp = Math.abs(dx * -launchHorizDir.z + dz * launchHorizDir.x);
      if (perp > maxLateralBendM) maxLateralBendM = perp;
    }

    if (outcome === 'PENDING') {
      const crossPt = getGoalLineCrossingPoint(prevPos, ball.pos);
      if (crossPt) {
        outcome = 'GOAL';
        goalCrossPos = crossPt;
        resolvedFlightTimeS = ball.flightTime;
      } else if (
        ball.pos.z < -2.2 ||
        Math.abs(ball.pos.x) > 16 ||
        ball.flightTime > 4.2 ||
        (ball.grounded && len(ball.vel) < 0.12 && ball.flightTime > 0.6)
      ) {
        resolvedFlightTimeS = ball.flightTime;
        if (hitKeeper) outcome = 'SAVED';
        else if (hitWall) outcome = 'WALL';
        else if (hitPost) outcome = 'POST';
        else outcome = 'MISS';
      } else if ((hitKeeper || hitWall || hitPost) && ball.vel.z > 1.2 && ball.pos.z > 0.3) {
        resolvedFlightTimeS = ball.flightTime;
        if (hitKeeper) outcome = 'SAVED';
        else if (hitWall) outcome = 'WALL';
        else outcome = 'POST';
      }
    } else {
      postOutcomeTimer += FIXED_DT;
    }

    if (recordFrames) {
      const speed = len(ball.vel);
      if (ball.flightTime < 3.0 && speed > 1.0) {
        const last = ribbon[ribbon.length - 1]?.pos;
        if (
          !last ||
          (ball.pos.x - last.x) ** 2 + (ball.pos.y - last.y) ** 2 + (ball.pos.z - last.z) ** 2 >= 0.018
        ) {
          const latForce = Math.hypot(
            ball.lastForces.magnus.x + ball.lastForces.knuckle.x,
            ball.lastForces.magnus.y + ball.lastForces.knuckle.y
          );
          ribbon.push({
            t: ball.flightTime,
            pos: cloneV3(ball.pos),
            speed,
            lateralAccel: latForce / BALL_MASS,
          });
        }
      }

      sampleAccum += FIXED_DT;
      if (sampleAccum >= sampleInterval && frames.length < 240) {
        sampleAccum -= sampleInterval;
        frames.push({
          t: ball.flightTime,
          ballPos: cloneV3(ball.pos),
          ballVel: cloneV3(ball.vel),
          ballQuat: cloneQuat(ball.quat),
          forces: {
            gravity: cloneV3(ball.lastForces.gravity),
            drag: cloneV3(ball.lastForces.drag),
            magnus: cloneV3(ball.lastForces.magnus),
            knuckle: cloneV3(ball.lastForces.knuckle),
            total: cloneV3(ball.lastForces.total),
          },
          wallJumpOffsets: wall.defenders.map((d) => d.jumpOffset),
          keeperHitboxes: keeper.hitboxes.map((c) => ({
            a: cloneV3(c.a),
            b: cloneV3(c.b),
            radius: c.radius,
          })),
          netPositions: new Float32Array(net.positions),
        });
      }
    }

    if (outcome !== 'PENDING' && postOutcomeTimer >= 0.85) {
      break;
    }
  }

  const evalRes = evaluateReplicationScore(
    outcome,
    goalCrossPos,
    scenario.targetStarPos,
    maxLateralBendM,
    refStats ? refStats.bendM : maxLateralBendM,
    launchSpeedKmh,
    refStats ? refStats.speedKmh : launchSpeedKmh
  );

  return {
    outcome,
    goalCrossPos,
    starDistanceM: evalRes.starDistanceM,
    stars: evalRes.stars,
    similarityPct: evalRes.similarityPct,
    launchSpeedKmh,
    spinRpm,
    maxLateralBendM,
    flightTimeS: resolvedFlightTimeS > 0 ? resolvedFlightTimeS : ball.flightTime,
    hitWall,
    hitKeeper,
    hitPost,
    frames,
    ribbon,
  };
}
