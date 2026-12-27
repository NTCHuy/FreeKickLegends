import { ForceBreakdown } from '../physics/ballPhysics';
import { CapsuleSegment, WallDefender } from '../physics/collisions';
import { Quat, Vec3, cloneQuat, cloneV3 } from '../physics/vec3';

export interface ReplayFrame {
  t: number;
  ballPos: Vec3;
  ballVel: Vec3;
  ballQuat: Quat;
  forces: ForceBreakdown;
  wallJumpOffsets: number[];
  keeperHitboxes: CapsuleSegment[];
  netPositions: Float32Array;
}

/**
 * Records physics frames at 60 Hz during a shot for smooth 0.25x / 0.5x / 1.0x replay playback.
 * Pools ReplayFrame buffers across shots to avoid repeated Float32Array GC churn.
 */
export class ReplayRecorder {
  private pool: ReplayFrame[] = [];
  private count = 0;
  private active = false;
  private playbackTime = 0;
  private sampleAccum = 0;
  private readonly sampleInterval = 1 / 60;
  private readonly maxFrames = 360; // up to 6 seconds

  clear(): void {
    this.count = 0;
    this.active = false;
    this.playbackTime = 0;
    this.sampleAccum = 0;
  }

  hasRecording(): boolean {
    return this.count > 2;
  }

  getFrameCount(): number {
    return this.count;
  }

  isPlaying(): boolean {
    return this.active;
  }

  getDuration(): number {
    return this.count > 0 ? this.pool[this.count - 1].t : 0;
  }

  getCurrentTime(): number {
    return this.playbackTime;
  }

  recordStep(
    dt: number,
    flightTime: number,
    ballPos: Vec3,
    ballVel: Vec3,
    ballQuat: Quat,
    forces: ForceBreakdown,
    wallDefenders: WallDefender[],
    keeperHitboxes: CapsuleSegment[],
    netPositions: Float32Array
  ): void {
    if (this.count >= this.maxFrames) return;
    this.sampleAccum += dt;
    if (this.count > 0 && this.sampleAccum < this.sampleInterval) return;
    this.sampleAccum = 0;

    let frame = this.pool[this.count];
    if (!frame) {
      frame = {
        t: flightTime,
        ballPos: cloneV3(ballPos),
        ballVel: cloneV3(ballVel),
        ballQuat: cloneQuat(ballQuat),
        forces: {
          gravity: cloneV3(forces.gravity),
          drag: cloneV3(forces.drag),
          magnus: cloneV3(forces.magnus),
          knuckle: cloneV3(forces.knuckle),
          total: cloneV3(forces.total),
        },
        wallJumpOffsets: wallDefenders.map((d) => d.jumpOffset),
        keeperHitboxes: keeperHitboxes.map((c) => ({
          a: cloneV3(c.a),
          b: cloneV3(c.b),
          radius: c.radius,
        })),
        netPositions: new Float32Array(netPositions),
      };
      this.pool.push(frame);
    } else {
      frame.t = flightTime;
      frame.ballPos.x = ballPos.x;
      frame.ballPos.y = ballPos.y;
      frame.ballPos.z = ballPos.z;
      frame.ballVel.x = ballVel.x;
      frame.ballVel.y = ballVel.y;
      frame.ballVel.z = ballVel.z;
      frame.ballQuat.x = ballQuat.x;
      frame.ballQuat.y = ballQuat.y;
      frame.ballQuat.z = ballQuat.z;
      frame.ballQuat.w = ballQuat.w;

      const copyV3 = (dst: Vec3, src: Vec3) => {
        dst.x = src.x;
        dst.y = src.y;
        dst.z = src.z;
      };
      copyV3(frame.forces.gravity, forces.gravity);
      copyV3(frame.forces.drag, forces.drag);
      copyV3(frame.forces.magnus, forces.magnus);
      copyV3(frame.forces.knuckle, forces.knuckle);
      copyV3(frame.forces.total, forces.total);

      frame.wallJumpOffsets.length = wallDefenders.length;
      for (let i = 0; i < wallDefenders.length; i++) {
        frame.wallJumpOffsets[i] = wallDefenders[i].jumpOffset;
      }

      if (frame.keeperHitboxes.length !== keeperHitboxes.length) {
        frame.keeperHitboxes = keeperHitboxes.map((c) => ({
          a: cloneV3(c.a),
          b: cloneV3(c.b),
          radius: c.radius,
        }));
      } else {
        for (let i = 0; i < keeperHitboxes.length; i++) {
          copyV3(frame.keeperHitboxes[i].a, keeperHitboxes[i].a);
          copyV3(frame.keeperHitboxes[i].b, keeperHitboxes[i].b);
          frame.keeperHitboxes[i].radius = keeperHitboxes[i].radius;
        }
      }

      if (frame.netPositions.length !== netPositions.length) {
        frame.netPositions = new Float32Array(netPositions);
      } else {
        frame.netPositions.set(netPositions);
      }
    }
    this.count++;
  }

  startPlayback(): boolean {
    if (!this.hasRecording()) return false;
    this.active = true;
    this.playbackTime = 0;
    return true;
  }

  stopPlayback(): void {
    this.active = false;
  }

  /**
   * Advances replay clock by dt * speedScale and returns the current frame (loops cleanly at end).
   */
  advance(dt: number, speedScale: number): ReplayFrame | null {
    if (!this.active || this.count === 0) return null;
    const duration = this.getDuration();
    this.playbackTime += dt * speedScale;
    if (this.playbackTime > duration + 0.35) {
      this.playbackTime = 0;
    }

    const clampedT = Math.min(this.playbackTime, duration);
    // Binary search nearest frame
    let lo = 0;
    let hi = this.count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.pool[mid].t < clampedT) lo = mid + 1;
      else hi = mid;
    }
    return this.pool[lo];
  }
}
