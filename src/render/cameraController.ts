import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Vec3, clamp } from '../physics/vec3';

export type CameraMode = 1 | 2 | 3 | 4;

/**
 * 4-mode camera controller:
 *  1 - Behind Ball (aiming + subtle automatic follow pan after kick)
 *  2 - Broadcast Side
 *  3 - Follow Ball
 *  4 - Free Orbit (OrbitControls)
 */
export class CameraController {
  readonly camera: THREE.PerspectiveCamera;
  readonly orbit: OrbitControls;
  private mode: CameraMode = 1;
  private swipeFraming = false;
  private shakeIntensity = 0;
  private shakeTime = 0;

  private readonly targetPos = new THREE.Vector3();
  private readonly targetLook = new THREE.Vector3();
  private readonly smoothLook = new THREE.Vector3(0, 1.4, 0);
  private readonly basePos = new THREE.Vector3();

  constructor(camera: THREE.PerspectiveCamera, domElement: HTMLElement) {
    this.camera = camera;
    this.orbit = new OrbitControls(camera, domElement);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.maxPolarAngle = Math.PI * 0.49;
    this.orbit.minDistance = 2.0;
    this.orbit.maxDistance = 65.0;
    this.orbit.enabled = false;
  }

  getMode(): CameraMode {
    return this.mode;
  }

  setSwipeFraming(enabled: boolean): void {
    this.swipeFraming = enabled;
  }

  /**
   * Brief, subtle camera impulse on crossbar/post clang or 115+ km/h strike.
   */
  triggerShake(intensity: number): void {
    this.shakeIntensity = Math.max(this.shakeIntensity, clamp(intensity, 0.02, 0.24));
    this.shakeTime = 0;
  }

  setMode(mode: CameraMode, spotPos: Vec3, ballPos: Vec3): void {
    this.mode = mode;
    this.orbit.enabled = mode === 4;

    if (mode === 4) {
      this.orbit.target.set(ballPos.x * 0.4, 1.3, Math.max(0, ballPos.z * 0.45));
      this.orbit.update();
    } else if (mode === 1) {
      this.snapBehindBall(spotPos);
    } else if (mode === 2) {
      const side = spotPos.x >= 0 ? -1 : 1;
      this.basePos.set(side * 19.5, 6.2, spotPos.z * 0.52);
      this.camera.position.copy(this.basePos);
      this.smoothLook.set(spotPos.x * 0.35, 1.5, spotPos.z * 0.35);
      this.camera.lookAt(this.smoothLook);
      this.camera.updateMatrixWorld();
    } else if (mode === 3) {
      this.basePos.set(ballPos.x, ballPos.y + 1.8, ballPos.z + 5.2);
      this.camera.position.copy(this.basePos);
      this.smoothLook.set(ballPos.x * 0.5, 1.3, Math.min(0, ballPos.z - 6));
      this.camera.lookAt(this.smoothLook);
      this.camera.updateMatrixWorld();
    }
  }

  private computeBehindBallFraming(spotPos: Vec3): {
    ux: number;
    uz: number;
    backDist: number;
    camY: number;
    lookY: number;
  } {
    const dx = spotPos.x;
    const dz = spotPos.z;
    const dist = Math.hypot(dx, dz) || 1;
    if (this.swipeFraming) {
      // Heroic mobile framing: ball comfortably in lower thumb zone, goal large & centered
      return {
        ux: dx / dist,
        uz: dz / dist,
        backDist: 6.1,
        camY: 1.92,
        lookY: clamp(1.65 + (dist - 20) * 0.045, 1.65, 2.35),
      };
    }
    return {
      ux: dx / dist,
      uz: dz / dist,
      backDist: 6.6,
      camY: 1.85,
      lookY: clamp(2.3 + (dist - 20) * 0.09, 2.3, 3.5),
    };
  }

  snapBehindBall(spotPos: Vec3): void {
    // Direction from goal center to ball spot so camera sits directly behind kicker line
    const { ux, uz, backDist, camY, lookY } = this.computeBehindBallFraming(spotPos);

    this.basePos.set(spotPos.x + ux * backDist, camY, spotPos.z + uz * backDist);
    this.camera.position.copy(this.basePos);
    this.smoothLook.set(0, lookY, 0);
    this.camera.lookAt(this.smoothLook);
    this.camera.updateMatrixWorld();
  }

  /**
   * Returns the behind-ball camera pose (used as fallback projection for Swipe Mode in TV view).
   */
  getBehindBallPose(spotPos: Vec3): { pos: Vec3; lookAt: Vec3 } {
    const { ux, uz, backDist, camY, lookY } = this.computeBehindBallFraming(spotPos);
    return {
      pos: { x: spotPos.x + ux * backDist, y: camY, z: spotPos.z + uz * backDist },
      lookAt: { x: 0, y: lookY, z: 0 },
    };
  }

  update(
    dt: number,
    spotPos: Vec3,
    ballPos: Vec3,
    ballVel: Vec3,
    isActiveFlight: boolean
  ): void {
    if (this.mode === 4) {
      this.orbit.update();
      return;
    }

    const lerpRate = 1 - Math.exp(-dt * 5.5);

    if (this.mode === 1) {
      const { ux, uz, backDist, camY, lookY } = this.computeBehindBallFraming(spotPos);

      if (!isActiveFlight) {
        this.targetPos.set(spotPos.x + ux * backDist, camY, spotPos.z + uz * backDist);
        this.targetLook.set(0, lookY, 0);
      } else {
        // Subtle automatic follow-cam: leans forward slightly and tracks ball toward goal
        const progress = clamp(1 - ballPos.z / Math.max(spotPos.z, 1), 0, 1);
        this.targetPos.set(
          spotPos.x + ux * (backDist - progress * 2.8) + (ballPos.x - spotPos.x) * 0.18,
          camY + progress * 0.55,
          spotPos.z + uz * (backDist - progress * 2.8)
        );
        this.targetLook.set(
          ballPos.x * 0.65,
          clamp(ballPos.y * 0.6 + 0.65, 0.8, 3.8),
          clamp(ballPos.z * 0.72, -1.5, spotPos.z)
        );
      }
    } else if (this.mode === 2) {
      // Broadcast side vantage
      const side = spotPos.x >= 0 ? -1 : 1;
      const midZ = isActiveFlight ? clamp(ballPos.z * 0.65 + 2, 2, 26) : spotPos.z * 0.5;
      this.targetPos.set(side * 19.5, 6.2, midZ);
      this.targetLook.set(
        isActiveFlight ? ballPos.x * 0.55 : spotPos.x * 0.3,
        isActiveFlight ? clamp(ballPos.y * 0.5 + 0.8, 0.8, 3.6) : 1.4,
        isActiveFlight ? clamp(ballPos.z * 0.75, -1.5, 32) : spotPos.z * 0.35
      );
    } else if (this.mode === 3) {
      // Dynamic Follow Ball camera (stay on +Z side on rebounds so camera never snaps behind goal)
      const speed = Math.hypot(ballVel.x, ballVel.z);
      const movingTowardGoal = isActiveFlight && ballVel.z < -2.0 && speed > 2.0;
      const spotDist = Math.hypot(spotPos.x, spotPos.z) || 1;
      const backX = movingTowardGoal ? -ballVel.x / speed : spotPos.x / spotDist;
      const backZ = movingTowardGoal ? -ballVel.z / speed : spotPos.z / spotDist;
      const distBehind = isActiveFlight ? 4.4 : 5.2;

      this.targetPos.set(
        ballPos.x + backX * distBehind,
        clamp(ballPos.y + 1.55, 1.35, 6.5),
        Math.max(1.2, ballPos.z + backZ * distBehind)
      );
      this.targetLook.set(
        ballPos.x * 0.85,
        clamp(ballPos.y * 0.85 + 0.25, 0.5, 4.5),
        movingTowardGoal ? clamp(ballPos.z - 4.0, -2.5, 30) : clamp(ballPos.z, -2.5, 35)
      );
    }

    if (this.basePos.lengthSq() < 1e-4) {
      this.basePos.copy(this.camera.position);
    }
    this.basePos.lerp(this.targetPos, lerpRate);
    this.smoothLook.lerp(this.targetLook, lerpRate);
    this.camera.position.copy(this.basePos);

    if (this.shakeIntensity > 0.002) {
      this.shakeTime += dt;
      const ox = Math.sin(this.shakeTime * 54) * this.shakeIntensity;
      const oy = Math.cos(this.shakeTime * 67) * this.shakeIntensity * 0.72;
      this.camera.position.x += ox;
      this.camera.position.y += oy;
      this.shakeIntensity *= Math.exp(-dt * 14);
      if (this.shakeIntensity < 0.002) this.shakeIntensity = 0;
    }

    this.camera.lookAt(this.smoothLook);
  }

  dispose(): void {
    this.orbit.dispose();
  }
}
