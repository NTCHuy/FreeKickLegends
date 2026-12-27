import * as THREE from 'three';
import {
  BALL_RADIUS,
  CROSSBAR_CENTER_Y,
  GOAL_DEPTH,
  GOAL_HEIGHT,
  GOAL_WIDTH,
  GoalkeeperSkill,
  POST_HALF_SPAN,
  POST_RADIUS,
} from '../physics/constants';
import { BallState } from '../physics/ballPhysics';
import { CapsuleSegment, GoalkeeperState, WallState } from '../physics/collisions';
import { VerletGoalNet } from '../physics/netPhysics';
import { Quat, Vec3, clamp } from '../physics/vec3';
import {
  PITCH_CENTER_Z,
  PITCH_WORLD_LENGTH,
  PITCH_WORLD_WIDTH,
  createBallTexture,
  createJerseyTexture,
  createPitchTexture,
} from './textures';
import { VisualAids } from './visualAids';
import { KeeperKit, TeamKit, TimeOfDay } from '../data/scenarios';

export type SplitCameraAngle = 'broadcast' | 'behind' | 'goal';

interface DefenderVisual {
  group: THREE.Group;
  torsoMat: THREE.MeshStandardMaterial;
  shortsMat: THREE.MeshStandardMaterial;
  socksMat: THREE.MeshStandardMaterial;
}

interface KickerVisual {
  group: THREE.Group;
  torsoMat: THREE.MeshStandardMaterial;
  shortsMat: THREE.MeshStandardMaterial;
  socksMat: THREE.MeshStandardMaterial;
  leftLegPivot: THREE.Group;
  rightLegPivot: THREE.Group;
}

interface KeeperVisual {
  group: THREE.Group;
  torso: THREE.Mesh;
  head: THREE.Mesh;
  legs: THREE.Mesh;
  leftArm: THREE.Mesh;
  rightArm: THREE.Mesh;
  leftGlove: THREE.Mesh;
  rightGlove: THREE.Mesh;
  jerseyMat: THREE.MeshStandardMaterial;
  shortsMat: THREE.MeshStandardMaterial;
  gloveMat: THREE.MeshStandardMaterial;
}

/**
 * Lightweight, crisp Three.js scene tuned for smooth 60fps on integrated GPUs.
 */
export class SimulatorScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly visualAids: VisualAids;

  private readonly ballMesh: THREE.Mesh;
  private readonly ballShadowDisc: THREE.Mesh;

  // Single BufferGeometry for Verlet net updated in-place each frame (isolated from live physics buffer for clean replay)
  private readonly netGeo: THREE.BufferGeometry;
  private readonly netRenderPositions: Float32Array;
  private readonly netPosAttr: THREE.BufferAttribute;

  // Wall, Kicker & Goalkeeper silhouettes
  private readonly wallGroup = new THREE.Group();
  private readonly defenderPool: DefenderVisual[] = [];
  private readonly keeperVisual: KeeperVisual;
  private readonly kickerVisual: KickerVisual;

  // Dynamic match atmosphere lights & LED trim
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly stadiumAccentMat: THREE.MeshBasicMaterial;
  private readonly splitCamera: THREE.PerspectiveCamera;
  private viewportWidth = 1;
  private viewportHeight = 1;

  // Reusable scratch objects (zero per-frame allocations)
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly aimPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0); // z = 0
  private readonly hitPoint = new THREE.Vector3();
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpMid = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly upVec = new THREE.Vector3(0, 1, 0);
  private readonly onContextLost = (ev: Event): void => {
    ev.preventDefault();
  };

  constructor(container: HTMLElement, net: VerletGoalNet) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.domElement.addEventListener('webglcontextlost', this.onContextLost, false);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0f1c2e);
    this.scene.fog = new THREE.Fog(0x0f1c2e, 55, 135);

    this.viewportWidth = Math.max(1, container.clientWidth);
    this.viewportHeight = Math.max(1, container.clientHeight);

    this.camera = new THREE.PerspectiveCamera(
      52,
      this.viewportWidth / this.viewportHeight,
      0.15,
      200
    );
    this.splitCamera = new THREE.PerspectiveCamera(44, 1, 0.15, 200);

    // 1. Lighting: Hemisphere + single directional shadow-casting light
    this.hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e4628, 0.72);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfffbeb, 1.75);
    this.sunLight.position.set(18, 28, 22);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 4;
    this.sunLight.shadow.camera.far = 85;
    this.sunLight.shadow.camera.left = -24;
    this.sunLight.shadow.camera.right = 24;
    this.sunLight.shadow.camera.top = 24;
    this.sunLight.shadow.camera.bottom = -20;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);

    // 2. Pitch & Minimalist Stadium Framing
    this.stadiumAccentMat = new THREE.MeshBasicMaterial({ color: 0x0ea5e9 });
    this.buildPitch();
    this.buildStadiumBackdrop();

    // 3. Goal Frame + Verlet Net
    this.buildGoalFrame();
    const { geo, posAttr, renderBuf } = this.buildNetMeshes(net);
    this.netGeo = geo;
    this.netPosAttr = posAttr;
    this.netRenderPositions = renderBuf;

    // 4. Football + Ground Contact Shadow
    const ballGeo = new THREE.SphereGeometry(BALL_RADIUS, 32, 24);
    const ballMat = new THREE.MeshStandardMaterial({
      map: createBallTexture(),
      roughness: 0.42,
      metalness: 0.04,
    });
    this.ballMesh = new THREE.Mesh(ballGeo, ballMat);
    this.ballMesh.castShadow = true;
    this.ballMesh.receiveShadow = false;
    this.scene.add(this.ballMesh);

    const shadowGeo = new THREE.CircleGeometry(BALL_RADIUS * 1.15, 20);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      color: 0x051508,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    this.ballShadowDisc = new THREE.Mesh(shadowGeo, shadowMat);
    this.ballShadowDisc.position.y = 0.006;
    this.scene.add(this.ballShadowDisc);

    // 5. Defensive Wall pool (up to 5 defenders)
    this.scene.add(this.wallGroup);
    for (let i = 0; i < 5; i++) {
      const def = this.createDefenderMesh();
      def.group.visible = false;
      this.wallGroup.add(def.group);
      this.defenderPool.push(def);
    }

    // 6. Articulated Goalkeeper & Kicker silhouettes
    this.keeperVisual = this.createGoalkeeperMesh();
    this.scene.add(this.keeperVisual.group);

    this.kickerVisual = this.createKickerMesh();
    this.kickerVisual.group.visible = false;
    this.scene.add(this.kickerVisual.group);

    // 7. Visual Aids
    this.visualAids = new VisualAids();
    this.scene.add(this.visualAids.group);
  }

  private buildPitch(): void {
    const pitchTex = createPitchTexture(this.renderer.capabilities.getMaxAnisotropy());
    const pitchGeo = new THREE.PlaneGeometry(PITCH_WORLD_WIDTH, PITCH_WORLD_LENGTH);
    pitchGeo.rotateX(-Math.PI / 2);
    const pitchMat = new THREE.MeshStandardMaterial({
      map: pitchTex,
      roughness: 0.92,
      metalness: 0.0,
    });
    const pitch = new THREE.Mesh(pitchGeo, pitchMat);
    pitch.position.set(0, 0, PITCH_CENTER_Z);
    pitch.receiveShadow = true;
    this.scene.add(pitch);

    // Outer dark turf skirt so horizon stays clean
    const skirtGeo = new THREE.PlaneGeometry(220, 220);
    skirtGeo.rotateX(-Math.PI / 2);
    const skirtMat = new THREE.MeshStandardMaterial({
      color: 0x163d20,
      roughness: 1.0,
    });
    const skirt = new THREE.Mesh(skirtGeo, skirtMat);
    skirt.position.set(0, -0.02, 22);
    this.scene.add(skirt);
  }

  private buildStadiumBackdrop(): void {
    const group = new THREE.Group();

    // Subtle perimeter boards behind goal and sidelines
    const boardMat = new THREE.MeshStandardMaterial({
      color: 0x111827,
      roughness: 0.7,
      metalness: 0.15,
    });

    const backBoard = new THREE.Mesh(new THREE.BoxGeometry(72, 1.05, 0.25), boardMat);
    backBoard.position.set(0, 0.525, -6.2);
    group.add(backBoard);

    const backTrim = new THREE.Mesh(new THREE.BoxGeometry(72, 0.12, 0.28), this.stadiumAccentMat);
    backTrim.position.set(0, 1.04, -6.18);
    group.add(backTrim);

    // Minimal low-poly stands silhouette behind the goal and flanks
    const standMat = new THREE.MeshStandardMaterial({
      color: 0x172133,
      roughness: 0.92,
    });
    const backStand = new THREE.Mesh(new THREE.BoxGeometry(82, 11, 14), standMat);
    backStand.position.set(0, 5.5, -16.5);
    group.add(backStand);

    const leftStand = new THREE.Mesh(new THREE.BoxGeometry(12, 9.5, 80), standMat);
    leftStand.position.set(-44, 4.75, 18);
    group.add(leftStand);

    const rightStand = new THREE.Mesh(new THREE.BoxGeometry(12, 9.5, 80), standMat);
    rightStand.position.set(44, 4.75, 18);
    group.add(rightStand);

    // Two floodlight masts behind the goal corners for crisp evening atmosphere
    const mastMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.6 });
    const lampMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
    for (const sx of [-1, 1]) {
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.36, 26, 8), mastMat);
      mast.position.set(sx * 36, 13, -14);
      group.add(mast);

      const lamp = new THREE.Mesh(new THREE.BoxGeometry(3.4, 1.2, 0.4), lampMat);
      lamp.position.set(sx * 36, 25.5, -13.6);
      lamp.lookAt(0, 0, 12);
      group.add(lamp);
    }

    this.scene.add(group);
  }

  private buildGoalFrame(): void {
    const goalGroup = new THREE.Group();
    const postMat = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      roughness: 0.28,
      metalness: 0.35,
    });
    const stanchionMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      roughness: 0.5,
      metalness: 0.55,
    });

    // Left & right posts (exact FIFA centerlines)
    const postGeo = new THREE.CylinderGeometry(POST_RADIUS, POST_RADIUS, CROSSBAR_CENTER_Y, 16);
    const leftPost = new THREE.Mesh(postGeo, postMat);
    leftPost.position.set(-POST_HALF_SPAN, CROSSBAR_CENTER_Y / 2, 0);
    leftPost.castShadow = true;

    const rightPost = new THREE.Mesh(postGeo, postMat);
    rightPost.position.set(POST_HALF_SPAN, CROSSBAR_CENTER_Y / 2, 0);
    rightPost.castShadow = true;

    // Crossbar
    const barLen = GOAL_WIDTH + POST_RADIUS * 2;
    const barGeo = new THREE.CylinderGeometry(POST_RADIUS, POST_RADIUS, barLen, 16);
    barGeo.rotateZ(Math.PI / 2);
    const crossbar = new THREE.Mesh(barGeo, postMat);
    crossbar.position.set(0, CROSSBAR_CENTER_Y, 0);
    crossbar.castShadow = true;

    // Corner joint spheres
    const jointGeo = new THREE.SphereGeometry(POST_RADIUS * 1.02, 12, 10);
    const jL = new THREE.Mesh(jointGeo, postMat);
    jL.position.set(-POST_HALF_SPAN, CROSSBAR_CENTER_Y, 0);
    const jR = new THREE.Mesh(jointGeo, postMat);
    jR.position.set(POST_HALF_SPAN, CROSSBAR_CENTER_Y, 0);

    // Rear stanchion frame outside the net
    const rearR = 0.025;
    const rearDepth = GOAL_DEPTH + 0.04;
    const sideX = GOAL_WIDTH / 2 + 0.04;
    const topY = GOAL_HEIGHT + 0.04;

    const horizSideGeo = new THREE.CylinderGeometry(rearR, rearR, rearDepth, 8);
    horizSideGeo.rotateX(Math.PI / 2);
    const vertRearGeo = new THREE.CylinderGeometry(rearR, rearR, topY, 8);
    const backBarGeo = new THREE.CylinderGeometry(rearR, rearR, sideX * 2, 8);
    backBarGeo.rotateZ(Math.PI / 2);

    for (const sx of [-1, 1]) {
      const topSide = new THREE.Mesh(horizSideGeo, stanchionMat);
      topSide.position.set(sx * sideX, topY, -rearDepth / 2);
      const botSide = new THREE.Mesh(horizSideGeo, stanchionMat);
      botSide.position.set(sx * sideX, 0.03, -rearDepth / 2);
      const rearPost = new THREE.Mesh(vertRearGeo, stanchionMat);
      rearPost.position.set(sx * sideX, topY / 2, -rearDepth);
      goalGroup.add(topSide, botSide, rearPost);
    }

    const backTop = new THREE.Mesh(backBarGeo, stanchionMat);
    backTop.position.set(0, topY, -rearDepth);
    const backBot = new THREE.Mesh(backBarGeo, stanchionMat);
    backBot.position.set(0, 0.03, -rearDepth);

    goalGroup.add(leftPost, rightPost, crossbar, jL, jR, backTop, backBot);
    this.scene.add(goalGroup);
  }

  private buildNetMeshes(net: VerletGoalNet): {
    geo: THREE.BufferGeometry;
    posAttr: THREE.BufferAttribute;
    renderBuf: Float32Array;
  } {
    const renderBuf = new Float32Array(net.positions);
    const posAttr = new THREE.BufferAttribute(renderBuf, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);

    // Cord mesh (LineSegments) sharing renderBuf directly
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', posAttr);
    lineGeo.setIndex(new THREE.BufferAttribute(net.lineIndices, 1));
    const lineMat = new THREE.LineBasicMaterial({
      color: 0xe2e8f0,
      transparent: true,
      opacity: 0.78,
    });
    const netLines = new THREE.LineSegments(lineGeo, lineMat);
    netLines.frustumCulled = false;
    this.scene.add(netLines);

    // Subtle translucent cloth fill sharing the exact same posAttr
    const triGeo = new THREE.BufferGeometry();
    triGeo.setAttribute('position', posAttr);
    triGeo.setIndex(new THREE.BufferAttribute(net.triIndices, 1));
    const triMat = new THREE.MeshBasicMaterial({
      color: 0xf8fafc,
      transparent: true,
      opacity: 0.11,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const netCloth = new THREE.Mesh(triGeo, triMat);
    netCloth.frustumCulled = false;
    this.scene.add(netCloth);

    return { geo: lineGeo, posAttr, renderBuf };
  }

  private createDefenderMesh(): DefenderVisual {
    const group = new THREE.Group();
    const torsoMat = new THREE.MeshStandardMaterial({ color: 0xe11d48, roughness: 0.62 });
    const shortsMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.75 });
    const socksMat = new THREE.MeshStandardMaterial({ color: 0xe11d48, roughness: 0.8 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xd6a684, roughness: 0.7 });

    // Torso cylinder rotated -90 deg so u=0.25 (chest) faces +Z (front), u=0.75 (back number) faces -Z (back), and UV seam hides under arm
    const torsoGeo = new THREE.CylinderGeometry(0.19, 0.17, 0.64, 14);
    torsoGeo.rotateY(-Math.PI / 2);
    const torso = new THREE.Mesh(torsoGeo, torsoMat);
    torso.position.y = 1.24;
    torso.castShadow = true;

    // Upper shorts + lower socks
    const thighGeo = new THREE.CylinderGeometry(0.09, 0.08, 0.36, 10);
    const sockGeo = new THREE.CylinderGeometry(0.072, 0.062, 0.42, 10);

    const thighL = new THREE.Mesh(thighGeo, shortsMat);
    thighL.position.set(-0.10, 0.74, 0);
    thighL.castShadow = true;
    const thighR = new THREE.Mesh(thighGeo, shortsMat);
    thighR.position.set(0.10, 0.74, 0);
    thighR.castShadow = true;

    const sockL = new THREE.Mesh(sockGeo, socksMat);
    sockL.position.set(-0.10, 0.30, 0);
    sockL.castShadow = true;
    const sockR = new THREE.Mesh(sockGeo, socksMat);
    sockR.position.set(0.10, 0.30, 0);
    sockR.castShadow = true;

    // Arms crossed defensively
    const armGeo = new THREE.CapsuleGeometry(0.055, 0.32, 4, 8);
    const armL = new THREE.Mesh(armGeo, torsoMat);
    armL.position.set(-0.22, 1.20, 0.08);
    armL.rotation.set(0.3, 0, -0.25);
    const armR = new THREE.Mesh(armGeo, torsoMat);
    armR.position.set(0.22, 1.20, 0.08);
    armR.rotation.set(0.3, 0, 0.25);

    // Head
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 10), skinMat);
    head.position.y = 1.69;
    head.castShadow = true;

    group.add(torso, thighL, thighR, sockL, sockR, armL, armR, head);
    return { group, torsoMat, shortsMat, socksMat };
  }

  private createKickerMesh(): KickerVisual {
    const group = new THREE.Group();
    const torsoMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.6 });
    const shortsMat = new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.75 });
    const socksMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.8 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xd6a684, roughness: 0.7 });
    const bootMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.5 });

    // Rotate torso -90 deg so u=0.75 (bold back squad number) faces -Z (behind-ball camera) & u=0.25 (chest) faces +Z (goal)
    const torsoGeo = new THREE.CylinderGeometry(0.19, 0.16, 0.64, 14);
    torsoGeo.rotateY(-Math.PI / 2);
    const torso = new THREE.Mesh(torsoGeo, torsoMat);
    torso.position.y = 1.24;
    torso.castShadow = true;

    const thighGeo = new THREE.CylinderGeometry(0.092, 0.08, 0.38, 10);
    const sockGeo = new THREE.CylinderGeometry(0.072, 0.06, 0.42, 10);
    const bootGeo = new THREE.BoxGeometry(0.11, 0.08, 0.22);

    const buildLegPivot = (hipX: number): THREE.Group => {
      const pivot = new THREE.Group();
      pivot.position.set(hipX, 0.90, 0);

      const thigh = new THREE.Mesh(thighGeo, shortsMat);
      thigh.position.y = -0.18;
      thigh.castShadow = true;

      const sock = new THREE.Mesh(sockGeo, socksMat);
      sock.position.y = -0.58;
      sock.castShadow = true;

      const boot = new THREE.Mesh(bootGeo, bootMat);
      boot.position.set(0, -0.84, 0.05);
      boot.castShadow = true;

      pivot.add(thigh, sock, boot);
      return pivot;
    };

    // Facing local +Z: character's left is +X, right is -X
    const leftLegPivot = buildLegPivot(0.11);
    const rightLegPivot = buildLegPivot(-0.11);

    const armGeo = new THREE.CapsuleGeometry(0.055, 0.34, 4, 8);
    const armL = new THREE.Mesh(armGeo, torsoMat);
    armL.position.set(0.24, 1.22, 0);
    armL.rotation.z = -0.28;
    const armR = new THREE.Mesh(armGeo, torsoMat);
    armR.position.set(-0.24, 1.22, 0);
    armR.rotation.z = 0.28;

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.125, 12, 10), skinMat);
    head.position.y = 1.70;
    head.castShadow = true;

    group.add(torso, leftLegPivot, rightLegPivot, armL, armR, head);
    return { group, torsoMat, shortsMat, socksMat, leftLegPivot, rightLegPivot };
  }

  private createGoalkeeperMesh(): KeeperVisual {
    const group = new THREE.Group();
    const jerseyMat = new THREE.MeshStandardMaterial({ color: 0x84cc16, roughness: 0.6 });
    const shortsMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.75 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xd6a684, roughness: 0.7 });
    const gloveMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.45 });

    const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.17, 1, 10), jerseyMat);
    const legs = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.12, 1, 10), shortsMat);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.135, 14, 12), skinMat);
    const leftArm = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.06, 1, 8), jerseyMat);
    const rightArm = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.06, 1, 8), jerseyMat);
    const leftGlove = new THREE.Mesh(new THREE.SphereGeometry(0.105, 10, 8), gloveMat);
    const rightGlove = new THREE.Mesh(new THREE.SphereGeometry(0.105, 10, 8), gloveMat);

    for (const m of [torso, legs, head, leftArm, rightArm, leftGlove, rightGlove]) {
      m.castShadow = true;
      group.add(m);
    }

    return {
      group,
      torso,
      head,
      legs,
      leftArm,
      rightArm,
      leftGlove,
      rightGlove,
      jerseyMat,
      shortsMat,
      gloveMat,
    };
  }

  /**
   * Applies authentic match jerseys to the defensive wall, goalkeeper, kicker, and stadium atmosphere.
   */
  applyMatchAppearance(
    kickerKit: TeamKit,
    defenderKit: TeamKit,
    keeperKit: KeeperKit,
    kickerNumber: number,
    timeOfDay: TimeOfDay
  ): void {
    // 1. Defensive Wall jerseys (with varied defender squad numbers)
    const wallNumbers = [4, 5, 6, 8, 2];
    for (let i = 0; i < this.defenderPool.length; i++) {
      const def = this.defenderPool[i];
      const tex = createJerseyTexture({
        primary: defenderKit.primary,
        secondary: defenderKit.secondary,
        numberColor: defenderKit.numberColor,
        pattern: defenderKit.pattern,
        squadNumber: wallNumbers[i % wallNumbers.length],
      });
      def.torsoMat.color.setHex(0xffffff);
      def.torsoMat.map = tex;
      def.torsoMat.needsUpdate = true;
      def.shortsMat.color.set(defenderKit.shorts);
      def.socksMat.color.set(defenderKit.socks);
    }

    // 2. Kicker jersey
    const kickerTex = createJerseyTexture({
      primary: kickerKit.primary,
      secondary: kickerKit.secondary,
      numberColor: kickerKit.numberColor,
      pattern: kickerKit.pattern,
      squadNumber: kickerNumber,
    });
    this.kickerVisual.torsoMat.color.setHex(0xffffff);
    this.kickerVisual.torsoMat.map = kickerTex;
    this.kickerVisual.torsoMat.needsUpdate = true;
    this.kickerVisual.shortsMat.color.set(kickerKit.shorts);
    this.kickerVisual.socksMat.color.set(kickerKit.socks);

    // 3. Goalkeeper kit
    this.keeperVisual.jerseyMat.color.set(keeperKit.jersey);
    this.keeperVisual.shortsMat.color.set(keeperKit.shorts);
    this.keeperVisual.gloveMat.color.set(keeperKit.gloves);

    // 4. Stadium perimeter LED & time-of-day sky lighting
    this.stadiumAccentMat.color.set(kickerKit.primary);

    if (timeOfDay === 'day') {
      (this.scene.background as THREE.Color).setHex(0x285485);
      (this.scene.fog as THREE.Fog).color.setHex(0x285485);
      this.hemiLight.color.setHex(0xf0f9ff);
      this.hemiLight.intensity = 0.95;
      this.sunLight.color.setHex(0xfffdf2);
      this.sunLight.intensity = 2.05;
    } else if (timeOfDay === 'dusk') {
      (this.scene.background as THREE.Color).setHex(0x252440);
      (this.scene.fog as THREE.Fog).color.setHex(0x252440);
      this.hemiLight.color.setHex(0xfde68a);
      this.hemiLight.intensity = 0.80;
      this.sunLight.color.setHex(0xfdba74);
      this.sunLight.intensity = 1.9;
    } else {
      (this.scene.background as THREE.Color).setHex(0x0d192b);
      (this.scene.fog as THREE.Fog).color.setHex(0x0d192b);
      this.hemiLight.color.setHex(0xdbeafe);
      this.hemiLight.intensity = 0.72;
      this.sunLight.color.setHex(0xfffbeb);
      this.sunLight.intensity = 1.8;
    }
  }

  /**
   * Positions the 3D kicker off-axis by preferred foot so behind-ball aiming stays unobstructed.
   */
  syncKicker(spotPos: Vec3, preferredFoot: 'right' | 'left', visible: boolean, kickProgress = 0): void {
    this.kickerVisual.group.visible = visible;
    if (!visible) return;

    const dx = -spotPos.x;
    const dz = -spotPos.z;
    const dist = Math.hypot(dx, dz) || 1;
    const fx = dx / dist;
    const fz = dz / dist;
    // Right perpendicular of forward (fx, fz): (-fz, fx)
    const rx = -fz;
    const rz = fx;

    // Right-footed kicker approaches from back-left; left-footed from back-right
    const sideSign = preferredFoot === 'right' ? -1 : 1;
    const p = clamp(kickProgress, 0, 1);
    const backDist = 1.45 - p * 0.95;
    const sideDist = 0.88 - p * 0.42;

    this.kickerVisual.group.position.set(
      spotPos.x - fx * backDist + rx * sideSign * sideDist,
      0,
      spotPos.z - fz * backDist + rz * sideSign * sideDist
    );
    this.kickerVisual.group.rotation.y = Math.atan2(fx, fz);

    // Natural hip-pivoted kick leg swing on follow-through
    const swing = Math.sin(p * Math.PI) * 0.72;
    if (preferredFoot === 'right') {
      this.kickerVisual.rightLegPivot.rotation.x = -swing;
      this.kickerVisual.leftLegPivot.rotation.x = swing * 0.22;
    } else {
      this.kickerVisual.leftLegPivot.rotation.x = -swing;
      this.kickerVisual.rightLegPivot.rotation.x = swing * 0.22;
    }
  }

  private alignCylinderToCapsule(mesh: THREE.Mesh, cap: CapsuleSegment): void {
    this.tmpA.set(cap.a.x, cap.a.y, cap.a.z);
    this.tmpB.set(cap.b.x, cap.b.y, cap.b.z);
    this.tmpMid.addVectors(this.tmpA, this.tmpB).multiplyScalar(0.5);
    this.tmpDir.subVectors(this.tmpB, this.tmpA);
    const segLen = Math.max(0.08, this.tmpDir.length());
    mesh.position.copy(this.tmpMid);
    mesh.scale.set(1, segLen, 1);
    this.tmpDir.normalize();
    mesh.quaternion.setFromUnitVectors(this.upVec, this.tmpDir);
  }

  syncBallPose(pos: Vec3, quat: Quat): void {
    this.ballMesh.position.set(pos.x, pos.y, pos.z);
    this.ballMesh.quaternion.set(quat.x, quat.y, quat.z, quat.w);

    // Height-responsive turf contact shadow
    const h = Math.max(0, pos.y - BALL_RADIUS);
    this.ballShadowDisc.position.set(pos.x, 0.006, pos.z);
    const s = clamp(1 + h * 0.22, 1, 2.2);
    this.ballShadowDisc.scale.set(s, 1, s);
    (this.ballShadowDisc.material as THREE.MeshBasicMaterial).opacity = clamp(
      0.44 * Math.exp(-h * 0.45),
      0.04,
      0.44
    );
  }

  syncBall(ball: BallState): void {
    this.syncBallPose(ball.pos, ball.quat);
  }

  syncNet(positions: Float32Array): void {
    this.netRenderPositions.set(positions);
    this.netPosAttr.needsUpdate = true;
    void this.netGeo;
  }

  syncWall(wall: WallState, jumpOffsetsOverride?: number[]): void {
    const yaw = Math.atan2(wall.facingDir.x, wall.facingDir.z);
    for (let i = 0; i < this.defenderPool.length; i++) {
      const visual = this.defenderPool[i];
      if (!wall.enabled || i >= wall.defenders.length) {
        visual.group.visible = false;
        continue;
      }
      const d = wall.defenders[i];
      const yPos = jumpOffsetsOverride ? (jumpOffsetsOverride[i] ?? 0) : d.pos.y;
      visual.group.visible = true;
      visual.group.position.set(d.basePos.x, yPos, d.basePos.z);
      visual.group.rotation.y = yaw;
    }
  }

  syncGoalkeeperHitboxes(skill: GoalkeeperSkill, hitboxes: CapsuleSegment[]): void {
    if (skill === 'off' || hitboxes.length < 5) {
      this.keeperVisual.group.visible = false;
      return;
    }
    this.keeperVisual.group.visible = true;
    const [torsoCap, headCap, legsCap, leftArmCap, rightArmCap] = hitboxes;

    this.alignCylinderToCapsule(this.keeperVisual.torso, torsoCap);
    this.alignCylinderToCapsule(this.keeperVisual.legs, legsCap);
    this.keeperVisual.head.position.set(headCap.a.x, headCap.a.y, headCap.a.z);
    this.alignCylinderToCapsule(this.keeperVisual.leftArm, leftArmCap);
    this.alignCylinderToCapsule(this.keeperVisual.rightArm, rightArmCap);
    this.keeperVisual.leftGlove.position.set(leftArmCap.b.x, leftArmCap.b.y, leftArmCap.b.z);
    this.keeperVisual.rightGlove.position.set(rightArmCap.b.x, rightArmCap.b.y, rightArmCap.b.z);
  }

  syncGoalkeeper(gk: GoalkeeperState): void {
    this.syncGoalkeeperHitboxes(gk.skill, gk.hitboxes);
  }

  setOrbitCursor(isOrbit: boolean): void {
    const host = this.renderer.domElement.parentElement;
    if (host) {
      host.classList.toggle('orbit-mode', isOrbit);
    }
  }

  /**
   * Projects a 3D world-space coordinate into CSS pixel coordinates relative to the viewport.
   */
  projectWorldToScreen(pos: Vec3): { x: number; y: number; visible: boolean } {
    this.camera.updateMatrixWorld();
    this.tmpA.set(pos.x, pos.y, pos.z);
    this.tmpA.project(this.camera);
    const visible = this.tmpA.z >= -1 && this.tmpA.z <= 1;
    return {
      x: (this.tmpA.x * 0.5 + 0.5) * this.viewportWidth,
      y: (-this.tmpA.y * 0.5 + 0.5) * this.viewportHeight,
      visible,
    };
  }

  /**
   * Projects a 3D point from an explicit virtual camera pose (used when active camera is TV side).
   */
  projectWorldFromPose(
    pos: Vec3,
    camPos: Vec3,
    lookAt: Vec3
  ): { x: number; y: number; visible: boolean } {
    this.splitCamera.fov = this.camera.fov;
    this.splitCamera.aspect = this.camera.aspect;
    this.splitCamera.updateProjectionMatrix();
    this.splitCamera.position.set(camPos.x, camPos.y, camPos.z);
    this.splitCamera.lookAt(lookAt.x, lookAt.y, lookAt.z);
    this.splitCamera.updateMatrixWorld();
    this.tmpA.set(pos.x, pos.y, pos.z);
    this.tmpA.project(this.splitCamera);
    const visible = this.tmpA.z >= -1 && this.tmpA.z <= 1;
    return {
      x: (this.tmpA.x * 0.5 + 0.5) * this.viewportWidth,
      y: (-this.tmpA.y * 0.5 + 0.5) * this.viewportHeight,
      visible,
    };
  }

  /**
   * Adjusts active perspective camera FOV (e.g. tighter heroic framing in mobile Swipe Mode).
   */
  setFov(fovDeg: number): void {
    const next = clamp(fovDeg, 36, 65);
    if (Math.abs(this.camera.fov - next) > 0.05) {
      this.camera.fov = next;
      this.camera.updateProjectionMatrix();
    }
  }

  /**
   * Intersects pointer coordinates with the goal plane (z = 0) for direct tactile aiming.
   */
  raycastGoalPlane(clientX: number, clientY: number): Vec3 | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    this.ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const hit = this.raycaster.ray.intersectPlane(this.aimPlane, this.hitPoint);
    if (!hit) return null;
    return {
      x: clamp(this.hitPoint.x, -14.5, 14.5),
      y: clamp(this.hitPoint.y, 0.18, 16.0),
      z: 0,
    };
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    this.viewportWidth = w;
    this.viewportHeight = h;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  render(): void {
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, this.viewportWidth, this.viewportHeight);
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Positions the split-screen broadcast camera for a given angle & ball pose.
   */
  private aimSplitCamera(
    angle: SplitCameraAngle,
    spotPos: Vec3,
    ballPos: Vec3,
    aspect: number
  ): void {
    this.splitCamera.aspect = aspect;
    this.splitCamera.updateProjectionMatrix();

    if (angle === 'behind') {
      const dist = Math.hypot(spotPos.x, spotPos.z) || 1;
      const ux = spotPos.x / dist;
      const uz = spotPos.z / dist;
      this.splitCamera.position.set(spotPos.x + ux * 5.8, 2.35, spotPos.z + uz * 5.8);
      this.splitCamera.lookAt(ballPos.x * 0.55, clamp(ballPos.y * 0.5 + 0.9, 0.9, 3.2), clamp(ballPos.z * 0.4, -1.2, 16));
    } else if (angle === 'goal') {
      this.splitCamera.position.set(spotPos.x > 0 ? -4.2 : 4.2, 2.1, -3.6);
      this.splitCamera.lookAt(ballPos.x * 0.7, clamp(ballPos.y * 0.7 + 0.5, 0.7, 3.2), clamp(ballPos.z * 0.7, 0, 26));
    } else {
      // Classic TV Broadcast elevated side/quarter angle
      const side = spotPos.x >= 0 ? -1 : 1;
      this.splitCamera.position.set(side * 16.5, 6.8, clamp(spotPos.z * 0.58 + 3.0, 10, 28));
      this.splitCamera.lookAt(
        ballPos.x * 0.55,
        clamp(ballPos.y * 0.45 + 0.95, 0.85, 3.4),
        clamp(ballPos.z * 0.65, -1.2, spotPos.z)
      );
    }
  }

  /**
   * Renders true 3D Side-by-Side (landscape) or Top-Bottom (portrait) Broadcast Comparison
   * using setViewport + setScissor on the single WebGLRenderer.
   */
  renderSplitComparison(
    angle: SplitCameraAngle,
    spotPos: Vec3,
    prepareLeft: () => Vec3,
    prepareRight: () => Vec3
  ): void {
    const w = this.viewportWidth;
    const h = this.viewportHeight;
    const isLandscape = w >= h;

    this.renderer.setScissorTest(true);
    this.renderer.autoClear = false;

    if (isLandscape) {
      const halfW = Math.floor(w / 2);
      const rightW = w - halfW;

      // Left viewport: REAL LIFE BROADCAST
      const leftBall = prepareLeft();
      this.aimSplitCamera(angle, spotPos, leftBall, halfW / Math.max(1, h));
      this.renderer.setViewport(0, 0, halfW, h);
      this.renderer.setScissor(0, 0, halfW, h);
      this.renderer.clear(true, true, true);
      this.renderer.render(this.scene, this.splitCamera);

      // Right viewport: YOUR SHOT
      const rightBall = prepareRight();
      this.aimSplitCamera(angle, spotPos, rightBall, rightW / Math.max(1, h));
      this.renderer.setViewport(halfW, 0, rightW, h);
      this.renderer.setScissor(halfW, 0, rightW, h);
      this.renderer.clear(true, true, true);
      this.renderer.render(this.scene, this.splitCamera);
    } else {
      const halfH = Math.floor(h / 2);
      const topH = h - halfH;

      // Top viewport (WebGL y=0 is bottom!): REAL LIFE BROADCAST
      const leftBall = prepareLeft();
      this.aimSplitCamera(angle, spotPos, leftBall, w / Math.max(1, topH));
      this.renderer.setViewport(0, halfH, w, topH);
      this.renderer.setScissor(0, halfH, w, topH);
      this.renderer.clear(true, true, true);
      this.renderer.render(this.scene, this.splitCamera);

      // Bottom viewport: YOUR SHOT
      const rightBall = prepareRight();
      this.aimSplitCamera(angle, spotPos, rightBall, w / Math.max(1, halfH));
      this.renderer.setViewport(0, 0, w, halfH);
      this.renderer.setScissor(0, 0, w, halfH);
      this.renderer.clear(true, true, true);
      this.renderer.render(this.scene, this.splitCamera);
    }

    this.renderer.autoClear = true;
    this.renderer.setScissorTest(false);
  }

  dispose(): void {
    this.renderer.domElement.removeEventListener('webglcontextlost', this.onContextLost, false);
    this.renderer.dispose();
  }
}
