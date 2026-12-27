import { Vec3 } from './vec3';

// === FIFA Regulation Ball Constants (SI units) ===
export const BALL_RADIUS = 0.11; // m
export const BALL_DIAMETER = BALL_RADIUS * 2; // 0.22 m
export const BALL_MASS = 0.43; // kg
export const BALL_INERTIA = (2 / 3) * BALL_MASS * BALL_RADIUS * BALL_RADIUS; // hollow sphere ~0.0034687 kg*m^2
export const BALL_AREA = Math.PI * BALL_RADIUS * BALL_RADIUS; // ~0.038013 m^2

// === FIFA Regulation Goal Dimensions (SI units) ===
// Goal line sits at z = 0; pitch extends in +z; net extends in -z.
export const GOAL_WIDTH = 7.32; // m (inside edge to inside edge)
export const GOAL_HEIGHT = 2.44; // m (ground to underside of crossbar)
export const GOAL_DEPTH = 2.0; // m
export const POST_RADIUS = 0.06; // m
export const POST_HALF_SPAN = GOAL_WIDTH / 2 + POST_RADIUS; // 3.72 m centerline
export const CROSSBAR_CENTER_Y = GOAL_HEIGHT + POST_RADIUS; // 2.50 m centerline

// === Pitch Dimensions ===
export const PENALTY_BOX_WIDTH = 40.32; // m
export const PENALTY_BOX_DEPTH = 16.5; // m
export const SIX_YARD_WIDTH = 18.32; // m
export const SIX_YARD_DEPTH = 5.5; // m
export const PENALTY_SPOT_Z = 11.0; // m
export const PENALTY_ARC_RADIUS = 9.15; // m
export const WALL_DISTANCE = 9.15; // m (FIFA 10 yards)

// === Core Simulation Timing ===
export const FIXED_DT = 1 / 240; // s
export const MAX_FRAME_DELTA = 0.05; // s

// === Default Atmosphere & Gravity ===
export const GRAVITY = 9.81; // m/s^2
export const AIR_DENSITY_DEFAULT = 1.225; // kg/m^3 (sea level, 15 C)
export const AIR_VISCOSITY = 1.81e-5; // Pa*s

// === Surface & Collision Constants ===
export const GROUND_RESTITUTION = 0.74;
export const GROUND_FRICTION = 0.45;
export const GROUND_ROLLING_MU = 0.045;
export const POST_RESTITUTION = 0.65;
export const POST_FRICTION = 0.22;
export const WALL_RESTITUTION = 0.40;
export const KEEPER_RESTITUTION = 0.55;

export interface EnvironmentConfig {
  gravity: number;
  airDensity: number; // kg/m^3
  airViscosity: number; // Pa*s
  altitudeM: number;
  temperatureC: number;
  wind: Vec3; // m/s (wx, 0, wz)
}

export function computeAirDensity(altitudeM: number, temperatureC: number): number {
  const alt = Math.max(-500, Math.min(5000, altitudeM));
  const tempK = Math.max(230, Math.min(330, temperatureC + 273.15));
  const pressurePa = 101325 * Math.pow(1 - 2.25577e-5 * alt, 5.25588);
  return pressurePa / (287.058 * tempK);
}

export function createDefaultEnvironment(): EnvironmentConfig {
  return {
    gravity: GRAVITY,
    airDensity: AIR_DENSITY_DEFAULT,
    airViscosity: AIR_VISCOSITY,
    altitudeM: 0,
    temperatureC: 15,
    wind: { x: 0, y: 0, z: 0 },
  };
}

export type FootSurfaceId = 'laces' | 'instep' | 'outside';

export interface FootSurfacePreset {
  id: FootSurfaceId;
  label: string;
  /** Coulomb static/sliding friction limit mu_foot */
  muFoot: number;
  /** Normal impulse transfer efficiency relative to max laces strike */
  powerTransfer: number;
}

export const FOOT_SURFACES: Record<FootSurfaceId, FootSurfacePreset> = {
  laces: {
    id: 'laces',
    label: 'Laces',
    muFoot: 0.12,
    powerTransfer: 1.0,
  },
  instep: {
    id: 'instep',
    label: 'Instep',
    muFoot: 0.27,
    powerTransfer: 0.90,
  },
  outside: {
    id: 'outside',
    label: 'Outside',
    muFoot: 0.25,
    powerTransfer: 0.94,
  },
};

export interface SpotPreset {
  id: string;
  label: string;
  position: Vec3;
  defaultTarget: Vec3;
}

export const SPOT_PRESETS: SpotPreset[] = [
  {
    id: 'center20',
    label: 'Center 20m',
    position: { x: 0, y: BALL_RADIUS, z: 20.0 },
    defaultTarget: { x: 4.1, y: 6.3, z: 0 },
  },
  {
    id: 'leftArc24',
    label: 'Left Arc 24m',
    position: { x: -7.5, y: BALL_RADIUS, z: 22.8 },
    defaultTarget: { x: 1.8, y: 8.0, z: 0 },
  },
  {
    id: 'rightArc28',
    label: 'Right Arc 28m',
    position: { x: 9.5, y: BALL_RADIUS, z: 26.3 },
    defaultTarget: { x: 5.2, y: 11.4, z: 0 },
  },
  {
    id: 'long35',
    label: 'Long 35m',
    position: { x: -4.0, y: BALL_RADIUS, z: 34.8 },
    defaultTarget: { x: 7.5, y: 14.2, z: 0 },
  },
];

export type GoalkeeperSkill = 'off' | 'normal' | 'pro';
export type PreviewMode = 'off' | 'short' | 'full';
export type ShotOutcome = 'PENDING' | 'GOAL' | 'POST' | 'SAVED' | 'WALL' | 'MISS';
