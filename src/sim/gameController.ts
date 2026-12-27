import { SoundEngine } from '../audio/sfx';
import { getPlayerById } from '../data/players';
import {
  FreeKickScenario,
  ReferenceKickSetup,
  SCENARIOS,
  getDefenderTeam,
  getKickerTeam,
  getScenarioById,
} from '../data/scenarios';
import {
  BallState,
  KickParameters,
  computeKickLaunch,
  createBallState,
  simulatePreviewArc,
  stepBallRK4,
} from '../physics/ballPhysics';
import {
  BALL_MASS,
  BALL_RADIUS,
  EnvironmentConfig,
  FIXED_DT,
  MAX_FRAME_DELTA,
  SPOT_PRESETS,
  ShotOutcome,
  computeAirDensity,
  createDefaultEnvironment,
} from '../physics/constants';
import {
  GoalkeeperState,
  WallState,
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
import { Vec3, clamp, cloneV3, cross, len, normalize, sub, v3 } from '../physics/vec3';
import { CameraController, CameraMode } from '../render/cameraController';
import { SimulatorScene, SplitCameraAngle } from '../render/scene';
import { ContactWidgetState } from '../ui/contactWidget';
import { ControlMode, GameMode, LabSettings, ShotTelemetry, SimulatorHud } from '../ui/hud';
import { GameOverlays, PostGoalSummary } from '../ui/overlays';
import { SwipeOverlay } from '../ui/swipeOverlay';
import { ReplayFrame, ReplayRecorder } from './replay';
import {
  ShotSimulationSummary,
  createEnvironmentForScenario,
  evaluateReplicationScore,
  simulateScenarioShot,
} from './scenarioPhysics';
import {
  GoalScreenProjection,
  SolvedSwipeKick,
  SwipePoint,
  buildGhostSwipePoints,
  solveSwipeKick,
} from './swipeKick';
import { ProgressStore } from './storage';

interface ActiveSplitSession {
  scenario: FreeKickScenario;
  refSim: ShotSimulationSummary;
  playerSim: ShotSimulationSummary;
  duration: number;
  time: number;
  playing: boolean;
  speed: 0.25 | 0.5 | 1.0;
  camera: SplitCameraAngle;
  fromCollection: boolean;
}

export class FreeKickController {
  private readonly simScene: SimulatorScene;
  private readonly camCtrl: CameraController;
  private readonly sfx: SoundEngine;
  private readonly net: VerletGoalNet;
  private readonly replay: ReplayRecorder;
  private readonly store: ProgressStore;
  private readonly hud: SimulatorHud;
  private readonly overlays: GameOverlays;
  private readonly swipeOverlay: SwipeOverlay;

  private mode: GameMode = 'levels';
  private controlMode: ControlMode = 'pro';
  private activeScenario: FreeKickScenario;
  private activeRefSim: ShotSimulationSummary | null = null;
  private readonly refSimCache = new Map<string, ShotSimulationSummary>();

  private env: EnvironmentConfig;
  private spotPos: Vec3;
  private aimTarget: Vec3;
  private ball: BallState;
  private wall: WallState;
  private keeper: GoalkeeperState;

  private contact: ContactWidgetState = {
    strikeOffset: { x: 0.18, y: -0.15 },
    brush: { x: 0.28, y: 0.44 },
    footSurface: 'instep',
  };

  private lab: LabSettings = {
    spotId: 'center20',
    windSpeed: 0,
    windAngleDeg: 0,
    altitudeM: 0,
    temperatureC: 15,
    wallCount: 4,
    wallJump: true,
    keeperSkill: 'normal',
    previewMode: 'short',
    ribbonMode: 'speed',
    showForces: false,
    simSpeed: 1.0,
  };

  private power = 0.76;
  private charging = false;
  private chargeStartMs = 0;
  private chargeSweepStarted = false;
  private chargeDir = 1;
  private powerBeforeCharge = 0.76;

  private draggingAim = false;
  private activeSwipePointerId: number | null = null;
  private swipePoints: SwipePoint[] = [];
  private swipeDirty = false;
  private wasNearStar = false;
  private shotState: 'ready' | 'flight' = 'ready';
  private accumulator = 0;
  private lastRafMs = 0;
  private rafId = 0;
  private shotCounter = 1;
  private levelAttempts = 0;
  private kickerAnimTime = 0;

  // Live shot telemetry & last shot capture
  private outcome: ShotOutcome = 'PENDING';
  private lastStarDistanceM: number | null = null;
  private lastKickSetup: ReferenceKickSetup | null = null;
  private launchSpeedKmh = 0;
  private launchSpinRpm = 0;
  private launchHorizDir: Vec3 = v3(0, 0, -1);
  private maxLateralBendM = 0;
  private resolvedFlightTimeS = 0;
  private collidedBeforeGoal = false;
  private hitPost = false;
  private hitWall = false;
  private hitKeeper = false;
  private pendingGoalBannerTimer: number | null = null;

  // Active Side-by-Side Broadcast comparison session
  private splitSession: ActiveSplitSession | null = null;
  private splitWallState: WallState | null = null;
  private lastPostGoalSummary: PostGoalSummary | null = null;

  constructor(canvasHost: HTMLElement, hudHost: HTMLElement) {
    this.store = new ProgressStore();
    const savedId = this.store.getState().lastScenarioId;
    this.activeScenario = savedId ? getScenarioById(savedId) : SCENARIOS[0];

    this.env = createDefaultEnvironment();
    this.spotPos = cloneV3(this.activeScenario.spotPos);
    this.aimTarget = v3(0, 4.5, 0);

    this.net = new VerletGoalNet();
    this.ball = createBallState(this.spotPos);
    this.wall = createWallState(this.spotPos, this.activeScenario.wallCount, true, this.activeScenario.wallJump);
    this.keeper = createGoalkeeperState(this.spotPos, this.activeScenario.keeperSkill);

    this.simScene = new SimulatorScene(canvasHost, this.net);
    this.camCtrl = new CameraController(this.simScene.camera, this.simScene.renderer.domElement);
    this.sfx = new SoundEngine();
    this.replay = new ReplayRecorder();

    this.hud = new SimulatorHud(hudHost, this.contact, this.lab, this.power, {
      onCameraChange: (mode) => this.setCameraMode(mode),
      onReset: () => this.resetShot(),
      onReplayToggle: () => this.toggleReplay(),
      onMuteToggle: () => this.toggleMute(),
      onKickPressStart: () => this.beginCharge(),
      onKickPressEnd: () => this.releaseCharge(),
      onKickPressCancel: () => this.cancelCharge(),
      onPowerSliderChange: (p) => {
        this.power = p;
        this.updatePreKickPreview();
      },
      onContactChange: (c) => {
        this.contact = c;
        this.updatePreKickPreview();
      },
      onLabChange: (settings) => this.applyLabSettings(settings),
      onOpenCatalog: (tab) => {
        this.cancelCharge();
        this.cancelSwipe();
        this.overlays.openCatalog(tab, null, this.activeScenario.id);
      },
      onModeChange: (m) => this.setGameMode(m),
      onControlModeChange: (cm) => this.setControlMode(cm, true),
      onHintPulse: () => this.applyAimHint(),
    });

    this.swipeOverlay = new SwipeOverlay(hudHost);

    this.overlays = new GameOverlays(hudHost, this.store, {
      onSelectScenario: (id) => {
        this.closeSplitComparison(false);
        this.mode = 'levels';
        this.hud.setMode('levels');
        this.loadScenario(getScenarioById(id));
      },
      onOpenSideBySideCurrent: () => this.openSideBySideForCurrentShot(),
      onOpenSideBySideFromCollection: (id) => this.openSideBySideFromCollection(id),
      onNextLevel: () => this.loadNextScenario(),
      onRetryLevel: () => {
        if (this.splitSession && this.splitSession.fromCollection) {
          const targetScenario = this.splitSession.scenario;
          this.closeSplitComparison(false);
          this.mode = 'levels';
          this.hud.setMode('levels');
          this.loadScenario(targetScenario);
          return;
        }
        this.closeSplitComparison(false);
        this.resetShot();
      },
      onSplitClose: () => this.closeSplitComparison(true),
      onSplitTogglePlay: () => this.toggleSplitPlay(),
      onSplitScrub: (r) => this.scrubSplit(r),
      onSplitSpeedChange: (sp) => {
        if (this.splitSession) this.splitSession.speed = sp;
      },
      onSplitCameraChange: (ang) => {
        if (this.splitSession) this.splitSession.camera = ang;
      },
    });

    this.hud.setCollectionCount(this.store.getCollectedCount());
    this.hud.scorebug.setStreak(this.store.getState().currentStreak);
    this.hud.setMode('levels');
    const savedControl = this.store.getSavedControlMode();
    const initialControl: ControlMode =
      savedControl ?? (this.detectMobileControlDefault() ? 'swipe' : 'pro');
    this.setControlMode(initialControl, false);
    this.loadScenario(this.activeScenario);
    this.bindInputs();

    // Hook for Android WebView hardware/gesture back button
    (window as unknown as { __handleBackPress?: () => boolean }).__handleBackPress = () =>
      this.handleBackPress();

    this.lastRafMs = performance.now();
    this.rafId = requestAnimationFrame(this.loop);
  }

  private detectMobileControlDefault(): boolean {
    if (typeof window === 'undefined') return false;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const hasTouch = 'ontouchstart' in window || (navigator.maxTouchPoints ?? 0) > 0;
    const compact = window.innerHeight <= 540 || window.innerWidth <= 920;
    return coarse || (hasTouch && compact) || window.innerHeight <= 520;
  }

  private vibrate(pattern: number | number[]): void {
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    try {
      navigator.vibrate(pattern);
    } catch {
      // Ignore on browsers that block vibration
    }
  }

  private setControlMode(next: ControlMode, persist = false): void {
    this.controlMode = next;
    if (persist) {
      this.store.setSavedControlMode(next);
    }
    this.cancelSwipe();
    this.cancelCharge();
    this.draggingAim = false;

    const isSwipe = next === 'swipe';
    this.hud.setControlMode(next);
    this.swipeOverlay.setEnabled(isSwipe && !this.splitSession);
    this.camCtrl.setSwipeFraming(isSwipe);
    this.applyResponsiveFov();

    if (this.camCtrl.getMode() === 1 && this.shotState === 'ready') {
      this.camCtrl.snapBehindBall(this.spotPos);
    }
    if (this.shotState === 'ready') {
      this.updatePreKickPreview();
    }
  }

  private applyResponsiveFov(): void {
    if (this.controlMode === 'swipe') {
      const w = this.simScene.renderer.domElement.parentElement?.clientWidth ?? window.innerWidth;
      const h = this.simScene.renderer.domElement.parentElement?.clientHeight ?? window.innerHeight;
      // Tighter heroic framing on mobile landscape; slightly wider on narrow portrait so both posts fit cleanly
      this.simScene.setFov(w >= h ? 45 : 54);
    } else {
      this.simScene.setFov(52);
    }
  }

  private computeGoalScreenProjection(): GoalScreenProjection {
    const useBehindFallback = this.camCtrl.getMode() === 2;
    const project = (pos: Vec3) => {
      if (useBehindFallback) {
        const pose = this.camCtrl.getBehindBallPose(this.spotPos);
        return this.simScene.projectWorldFromPose(pos, pose.pos, pose.lookAt);
      }
      return this.simScene.projectWorldToScreen(pos);
    };

    let ballP = project(this.spotPos);
    let centerP = project(v3(0, 1.22, 0));
    let leftP = project(v3(-3.66, 1.22, 0));
    let rightP = project(v3(3.66, 1.22, 0));
    let barP = project(v3(0, 2.44, 0));
    let groundP = project(v3(0, 0, 0));

    // Guard against collapsed/inverted goalposts in any alternate camera angle
    if (!useBehindFallback && rightP.x - leftP.x < 36) {
      const pose = this.camCtrl.getBehindBallPose(this.spotPos);
      ballP = this.simScene.projectWorldFromPose(this.spotPos, pose.pos, pose.lookAt);
      centerP = this.simScene.projectWorldFromPose(v3(0, 1.22, 0), pose.pos, pose.lookAt);
      leftP = this.simScene.projectWorldFromPose(v3(-3.66, 1.22, 0), pose.pos, pose.lookAt);
      rightP = this.simScene.projectWorldFromPose(v3(3.66, 1.22, 0), pose.pos, pose.lookAt);
      barP = this.simScene.projectWorldFromPose(v3(0, 2.44, 0), pose.pos, pose.lookAt);
      groundP = this.simScene.projectWorldFromPose(v3(0, 0, 0), pose.pos, pose.lookAt);
    }

    return {
      ball: { x: ballP.x, y: ballP.y },
      goalCenter: { x: centerP.x, y: centerP.y },
      leftPost: { x: leftP.x, y: leftP.y },
      rightPost: { x: rightP.x, y: rightP.y },
      crossbarY: barP.y,
      groundY: groundP.y,
    };
  }

  private getActivePreferredFoot(): 'right' | 'left' {
    if (this.mode === 'levels') {
      return getPlayerById(this.activeScenario.playerId).preferredFoot;
    }
    return 'right';
  }

  private cancelSwipe(): void {
    this.activeSwipePointerId = null;
    this.swipePoints = [];
    this.swipeDirty = false;
    this.wasNearStar = false;
    this.swipeOverlay.clearActiveSwipe();
    if (this.controlMode === 'swipe' && this.shotState === 'ready') {
      this.simScene.visualAids.setReticle(this.aimTarget, false);
      this.simScene.visualAids.setPreviewArc([], false);
    }
  }

  private evaluateActiveSwipe(): SolvedSwipeKick | null {
    if (this.swipePoints.length < 2) {
      this.wasNearStar = false;
      this.swipeOverlay.updateSwipe(this.swipePoints, null, false);
      this.simScene.visualAids.setReticle(this.aimTarget, false);
      this.simScene.visualAids.setPreviewArc([], false);
      return null;
    }

    const parent = this.simScene.renderer.domElement.parentElement;
    const viewport = {
      width: parent?.clientWidth ?? window.innerWidth,
      height: parent?.clientHeight ?? window.innerHeight,
    };
    const proj = this.computeGoalScreenProjection();
    const solved = solveSwipeKick(
      this.swipePoints,
      viewport,
      proj,
      this.spotPos,
      this.getActivePreferredFoot(),
      this.env
    );

    if (solved.analysis.valid) {
      this.contact = solved.analysis.contact;
      this.aimTarget = solved.aimTarget;
      this.power = solved.analysis.power;

      const reticlePos = solved.previewLanding;
      const nearStar =
        this.mode === 'levels' &&
        Math.hypot(
          reticlePos.x - this.activeScenario.targetStarPos.x,
          reticlePos.y - this.activeScenario.targetStarPos.y
        ) <= 0.88;

      if (nearStar && !this.wasNearStar) {
        this.vibrate(6);
      }
      this.wasNearStar = nearStar;

      this.swipeOverlay.updateSwipe(this.swipePoints, solved.analysis, nearStar);
      this.simScene.visualAids.setReticle(reticlePos, true, nearStar);

      if (this.lab.previewMode !== 'off') {
        const params = this.buildKickParams(this.power);
        const previewDuration = this.lab.previewMode === 'full' ? 1.55 : 0.62;
        const pts = simulatePreviewArc(this.spotPos, params, this.env, previewDuration, 5);
        this.simScene.visualAids.setPreviewArc(pts, true);
      } else {
        this.simScene.visualAids.setPreviewArc([], false);
      }
    } else {
      this.wasNearStar = false;
      this.swipeOverlay.updateSwipe(this.swipePoints, solved.analysis, false);
      this.simScene.visualAids.setReticle(this.aimTarget, false);
      this.simScene.visualAids.setPreviewArc([], false);
    }

    return solved;
  }

  private handleBackPress(): boolean {
    if (this.overlays.isCatalogOpen()) {
      this.overlays.closeCatalog();
      return true;
    }
    if (this.splitSession) {
      this.closeSplitComparison(true);
      return true;
    }
    if (this.overlays.isPostGoalBannerVisible()) {
      this.overlays.hidePostGoalBanner();
      this.hud.setPostGoalBannerOpen(false);
      this.resetShot();
      return true;
    }
    if (this.hud.isLabDrawerOpen()) {
      this.hud.collapseLabDrawer();
      return true;
    }
    return false;
  }

  private getOrComputeReferenceSim(scenario: FreeKickScenario): ShotSimulationSummary {
    const cached = this.refSimCache.get(scenario.id);
    if (cached) return cached;
    const sim = simulateScenarioShot(scenario, scenario.referenceKick, true);
    this.refSimCache.set(scenario.id, sim);
    return sim;
  }

  private setGameMode(nextMode: GameMode): void {
    this.closeSplitComparison(false);
    this.clearPendingGoalBanner();
    this.lastPostGoalSummary = null;
    this.overlays.hidePostGoalBanner();
    this.hud.setPostGoalBannerOpen(false);
    this.mode = nextMode;
    this.hud.setMode(nextMode);

    if (nextMode === 'levels') {
      this.loadScenario(this.activeScenario);
    } else {
      // Switch to sandbox Free Lab mode
      const preset = SPOT_PRESETS.find((s) => s.id === this.lab.spotId) ?? SPOT_PRESETS[0];
      this.spotPos = cloneV3(preset.position);
      this.aimTarget = cloneV3(preset.defaultTarget);
      this.applyEnvironmentFromLab();
      this.simScene.visualAids.setStarTarget(null, false);
      this.simScene.syncKicker(this.spotPos, 'right', false, 0);
      this.replay.clear();
      this.simScene.visualAids.clearRibbon();
      this.hud.updateTelemetry(null);
      this.resetShot();
      this.camCtrl.setMode(1, this.spotPos, this.ball.pos);
    }
  }

  private loadScenario(scenario: FreeKickScenario): void {
    this.clearPendingGoalBanner();
    this.lastPostGoalSummary = null;
    this.overlays.hidePostGoalBanner();
    this.hud.setPostGoalBannerOpen(false);
    this.activeScenario = scenario;
    this.store.setLastScenario(scenario.id);
    this.levelAttempts = 0;

    // Pre-compute real-life reference metrics (lazily cached)
    this.activeRefSim = this.getOrComputeReferenceSim(scenario);

    const player = getPlayerById(scenario.playerId);
    const kickerKit = getKickerTeam(scenario);
    const defenderKit = getDefenderTeam(scenario);

    this.spotPos = cloneV3(scenario.spotPos);
    this.env = createEnvironmentForScenario(scenario);

    // Start player with the legend's signature contact & approachable initial aim near goal center
    // (player still aims & dials in curve/power to strike the golden star!)
    this.contact = {
      strikeOffset: { ...player.defaultContact.strikeOffset },
      brush: { ...player.defaultContact.brush },
      footSurface: player.defaultContact.footSurface,
    };
    this.hud.contactWidget.setState(this.contact);

    // Set an intuitive starting aim slightly offset from the reference aim so gameplay feels engaging
    const refAim = scenario.referenceKick.aimTarget;
    this.aimTarget = v3(
      clamp(refAim.x * 0.55, -9.5, 9.5),
      clamp(refAim.y * 0.72, 2.2, 11.5),
      0
    );
    this.power = clamp(scenario.referenceKick.power, 0.36, 0.94);
    this.hud.setPowerDisplay(this.power);

    // Sync HUD scorebug, FIFA player card, 3D jerseys, and golden star target
    this.hud.setScenarioHeader(scenario, player, kickerKit);
    this.hud.scorebug.setWind(scenario.atmosphere.windSpeed, scenario.atmosphere.windAngleDeg);
    this.swipeOverlay.clearGhostCurve();
    this.simScene.applyMatchAppearance(
      kickerKit,
      defenderKit,
      scenario.keeperKit,
      player.jerseyNumber,
      scenario.atmosphere.timeOfDay
    );
    this.simScene.visualAids.setStarTarget(scenario.targetStarPos, true);

    this.replay.clear();
    this.simScene.visualAids.clearRibbon();
    this.hud.updateTelemetry(null);
    this.resetShot();
    this.camCtrl.setMode(1, this.spotPos, this.ball.pos);
    this.hud.setActiveCamera(1);
  }

  private loadNextScenario(): void {
    this.closeSplitComparison(false);
    const idx = SCENARIOS.findIndex((s) => s.id === this.activeScenario.id);
    const next = SCENARIOS[(idx + 1) % SCENARIOS.length];
    this.mode = 'levels';
    this.hud.setMode('levels');
    this.loadScenario(next);
  }

  /**
   * Gentle one-tap hint:
   * - In Swipe Mode: draws an animated golden ghost swipe curve matching the real iconic shot.
   * - In Pro Mode: aligns contact/surface and nudges manual aim toward the real-life trajectory.
   */
  private applyAimHint(): void {
    if (this.mode !== 'levels') return;
    if (this.controlMode === 'swipe') {
      if (this.replay.isPlaying()) {
        this.replay.stopPlayback();
        this.hud.setReplayState(this.replay.hasRecording(), false);
        if (this.camCtrl.getMode() === 1) {
          this.camCtrl.snapBehindBall(this.spotPos);
        }
      }
      if (this.shotState !== 'ready') {
        if (this.outcome === 'PENDING') return;
        this.resetShot();
      }
      const refSim = this.activeRefSim ?? this.getOrComputeReferenceSim(this.activeScenario);
      const parent = this.simScene.renderer.domElement.parentElement;
      const viewport = {
        width: parent?.clientWidth ?? window.innerWidth,
        height: parent?.clientHeight ?? window.innerHeight,
      };
      const proj = this.computeGoalScreenProjection();
      const useBehindFallback = this.camCtrl.getMode() === 2;
      const projectPt = (p: Vec3) => {
        if (useBehindFallback) {
          const pose = this.camCtrl.getBehindBallPose(this.spotPos);
          return this.simScene.projectWorldFromPose(p, pose.pos, pose.lookAt);
        }
        return this.simScene.projectWorldToScreen(p);
      };
      const ghostPts = buildGhostSwipePoints(
        this.spotPos,
        this.activeScenario.targetStarPos,
        refSim.ribbon,
        viewport,
        proj,
        projectPt
      );
      this.swipeOverlay.showGhostCurve(ghostPts, 3.6);
      this.vibrate(10);
      return;
    }

    if (this.shotState !== 'ready') return;
    const rk = this.activeScenario.referenceKick;
    this.contact = {
      strikeOffset: { ...rk.strikeOffset },
      brush: { ...rk.brush },
      footSurface: rk.footSurface,
    };
    this.hud.contactWidget.setState(this.contact);
    // Nudge 80% toward reference aim with tiny playful variance so player can still tweak
    this.aimTarget = v3(
      this.aimTarget.x + (rk.aimTarget.x - this.aimTarget.x) * 0.85,
      this.aimTarget.y + (rk.aimTarget.y - this.aimTarget.y) * 0.85,
      0
    );
    this.power = rk.power;
    this.hud.setPowerDisplay(this.power);
    this.updatePreKickPreview();
  }

  private bindInputs(): void {
    const dom = this.simScene.renderer.domElement;

    dom.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (
        this.splitSession ||
        this.overlays.isCatalogOpen() ||
        this.camCtrl.getMode() === 4 ||
        this.replay.isPlaying()
      ) {
        return;
      }

      // Tap pitch to collapse open Tune drawer cleanly instead of firing/aiming
      if (this.hud.isLabDrawerOpen()) {
        this.hud.collapseLabDrawer();
        return;
      }

      if (this.controlMode === 'swipe') {
        if (this.overlays.isPostGoalBannerVisible()) return;
        if (this.activeSwipePointerId !== null) return;

        // Instant retry: starting a swipe after a miss/wall/save/post (or Free Lab goal) resets immediately!
        if (this.shotState === 'flight') {
          if (this.outcome === 'PENDING') return;
          if (this.outcome === 'GOAL' && this.mode === 'levels') return;
          this.resetShot();
        }
        if (this.shotState !== 'ready') return;

        this.activeSwipePointerId = ev.pointerId;
        try {
          dom.setPointerCapture(ev.pointerId);
        } catch {
          // Safe fallback if pointer capture unavailable
        }
        this.swipePoints = [{ x: ev.clientX, y: ev.clientY, t: performance.now() }];
        this.swipeDirty = true;
        return;
      }

      if (this.shotState !== 'ready') return;
      this.draggingAim = true;
      dom.setPointerCapture(ev.pointerId);
      const yOffset = ev.pointerType === 'touch' ? -36 : 0;
      this.updateAimFromPointer(ev.clientX, ev.clientY + yOffset);
    });

    dom.addEventListener('pointermove', (ev) => {
      if (this.controlMode === 'swipe') {
        if (ev.pointerId !== this.activeSwipePointerId) return;
        const last = this.swipePoints[this.swipePoints.length - 1];
        if (!last || Math.hypot(ev.clientX - last.x, ev.clientY - last.y) >= 2.0) {
          this.swipePoints.push({ x: ev.clientX, y: ev.clientY, t: performance.now() });
          if (this.swipePoints.length > 180) {
            // Keep memory bounded while preserving start and smooth curve shape
            this.swipePoints.splice(1, 1);
          }
          this.swipeDirty = true;
        }
        return;
      }

      if (!this.draggingAim) return;
      const yOffset = ev.pointerType === 'touch' ? -36 : 0;
      this.updateAimFromPointer(ev.clientX, ev.clientY + yOffset);
    });

    dom.addEventListener('pointerup', (ev) => {
      if (this.controlMode === 'swipe') {
        if (ev.pointerId !== this.activeSwipePointerId) return;
        const now = performance.now();
        const last = this.swipePoints[this.swipePoints.length - 1];
        if (last) {
          const liftDist = Math.hypot(ev.clientX - last.x, ev.clientY - last.y);
          const liftDt = now - last.t;
          // Ignore tiny micro-wiggle after an aim-hold pause so release never alters aimed shot
          if (liftDist >= 2.0 && !(liftDt > 110 && liftDist < 4.5)) {
            this.swipePoints.push({ x: ev.clientX, y: ev.clientY, t: now });
          }
        }
        const solved = this.evaluateActiveSwipe();
        const committedPoints = this.swipePoints.slice();
        this.activeSwipePointerId = null;
        this.swipePoints = [];
        this.swipeDirty = false;
        this.wasNearStar = false;

        if (solved && solved.analysis.valid && this.shotState === 'ready') {
          this.contact = solved.analysis.contact;
          this.hud.contactWidget.setState(this.contact);
          this.aimTarget = solved.aimTarget;
          this.power = solved.analysis.power;
          this.hud.setPowerDisplay(this.power);
          this.swipeOverlay.commitSwipeVisual(
            committedPoints,
            solved.analysis.shotStyle,
            solved.analysis.power
          );
          this.executeKick(this.power);
        } else {
          this.swipeOverlay.clearActiveSwipe();
          this.simScene.visualAids.setReticle(this.aimTarget, false);
          this.simScene.visualAids.setPreviewArc([], false);
        }
        return;
      }

      this.draggingAim = false;
    });

    dom.addEventListener('pointercancel', (ev) => {
      if (this.controlMode === 'swipe' && ev.pointerId === this.activeSwipePointerId) {
        this.cancelSwipe();
        return;
      }
      this.draggingAim = false;
    });

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('resize', this.onResize);
    window.visualViewport?.addEventListener('resize', this.onResize);
    window.addEventListener('blur', this.onWindowBlur);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  private onWindowBlur = (): void => {
    this.draggingAim = false;
    this.cancelCharge();
    this.cancelSwipe();
  };

  private onVisibilityChange = (): void => {
    if (document.hidden) {
      this.draggingAim = false;
      this.cancelCharge();
      this.cancelSwipe();
    }
  };

  private onKeyDown = (ev: KeyboardEvent): void => {
    if (this.overlays.isCatalogOpen()) return;
    if (
      ev.target instanceof HTMLTextAreaElement ||
      (ev.target instanceof HTMLInputElement && ev.target.type !== 'range')
    ) {
      return;
    }

    if (this.splitSession) {
      if (ev.code === 'Space') {
        ev.preventDefault();
        this.toggleSplitPlay();
      } else if (ev.code === 'Escape') {
        ev.preventDefault();
        this.closeSplitComparison(true);
      }
      return;
    }

    if (ev.code === 'Space') {
      ev.preventDefault();
      if (!ev.repeat) this.beginCharge();
    } else if (ev.code === 'KeyR') {
      ev.preventDefault();
      this.resetShot();
    } else if (ev.code === 'KeyP') {
      ev.preventDefault();
      this.toggleReplay();
    } else if (ev.key === '1') {
      this.setCameraMode(1);
    } else if (ev.key === '2') {
      this.setCameraMode(2);
    } else if (ev.key === '3') {
      this.setCameraMode(3);
    } else if (ev.key === '4') {
      this.setCameraMode(4);
    }
  };

  private onKeyUp = (ev: KeyboardEvent): void => {
    if (this.splitSession || this.overlays.isCatalogOpen()) return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      this.releaseCharge();
    }
  };

  private onResize = (): void => {
    const parent = this.simScene.renderer.domElement.parentElement;
    if (!parent) return;
    this.simScene.resize(parent.clientWidth, parent.clientHeight);
    this.swipeOverlay.resize(parent.clientWidth, parent.clientHeight);
    this.applyResponsiveFov();
  };

  private updateAimFromPointer(clientX: number, clientY: number): void {
    const pt = this.simScene.raycastGoalPlane(clientX, clientY);
    if (!pt) return;
    this.aimTarget = pt;
    this.updatePreKickPreview();
  }

  private setCameraMode(mode: CameraMode): void {
    this.camCtrl.setMode(mode, this.spotPos, this.ball.pos);
    this.simScene.setOrbitCursor(mode === 4);
    this.hud.setActiveCamera(mode);
  }

  private toggleMute(): void {
    const next = !this.sfx.isMuted();
    this.sfx.setMuted(next);
    this.hud.setMuted(next);
  }

  private applyEnvironmentFromLab(): void {
    this.env.altitudeM = this.lab.altitudeM;
    this.env.temperatureC = this.lab.temperatureC;
    this.env.airDensity = computeAirDensity(this.lab.altitudeM, this.lab.temperatureC);
    const rad = (this.lab.windAngleDeg * Math.PI) / 180;
    this.env.wind = v3(
      Math.sin(rad) * this.lab.windSpeed,
      0,
      -Math.cos(rad) * this.lab.windSpeed
    );
  }

  private applyLabSettings(next: LabSettings): void {
    const spotChanged = next.spotId !== this.lab.spotId;
    const wallOrKeeperChanged =
      next.wallCount !== this.lab.wallCount ||
      next.wallJump !== this.lab.wallJump ||
      next.keeperSkill !== this.lab.keeperSkill;

    this.lab = next;

    this.simScene.visualAids.setForcesVisible(this.lab.showForces);
    if (this.lab.ribbonMode === 'off') {
      this.simScene.visualAids.setRibbonVisible(false);
    } else {
      this.simScene.visualAids.setRibbonVisible(true);
      this.simScene.visualAids.setRibbonColorMode(this.lab.ribbonMode);
    }

    if (this.mode === 'lab') {
      this.applyEnvironmentFromLab();

      if (spotChanged) {
        const preset = SPOT_PRESETS.find((s) => s.id === this.lab.spotId) ?? SPOT_PRESETS[0];
        this.spotPos = cloneV3(preset.position);
        this.aimTarget = cloneV3(preset.defaultTarget);
        this.replay.clear();
        this.simScene.visualAids.clearRibbon();
        this.hud.updateTelemetry(null);
        this.resetShot();
        if (this.camCtrl.getMode() !== 4) {
          this.camCtrl.setMode(this.camCtrl.getMode(), this.spotPos, this.ball.pos);
        }
        return;
      }

      if (wallOrKeeperChanged && this.shotState === 'ready') {
        this.wall = createWallState(
          this.spotPos,
          this.lab.wallCount,
          this.lab.wallCount > 0,
          this.lab.wallJump
        );
        this.keeper = createGoalkeeperState(this.spotPos, this.lab.keeperSkill);
        this.syncSceneEntities();
      }
    }

    if (this.shotState === 'ready') {
      this.updatePreKickPreview();
    }
  }

  private buildKickParams(powerVal: number): KickParameters {
    const aimDir = normalize(sub(this.aimTarget, this.spotPos));
    return {
      aimDir,
      strikeOffset: this.contact.strikeOffset,
      brush: this.contact.brush,
      footSurface: this.contact.footSurface,
      power: powerVal,
    };
  }

  private classifySpinTag(omega: Vec3, launchSpeed: number, aimDir: Vec3): string {
    const wMag = len(omega);
    const spinRatio = (BALL_RADIUS * wMag) / Math.max(launchSpeed, 0.1);
    if (launchSpeed > 18 && (wMag < 6 || spinRatio < 0.06)) {
      return 'Knuckle';
    }
    if (wMag < 6) return 'Flat';

    const f = normalize(aimDir);
    const s = normalize(cross(f, v3(0, 1, 0)));
    const topComp = -(omega.x * s.x + omega.y * s.y + omega.z * s.z);
    const sideComp = Math.abs(omega.y);

    if (sideComp > Math.abs(topComp) * 1.15) {
      return omega.y > 0 ? 'Curl L' : 'Curl R';
    }
    if (topComp > 6) return sideComp > 12 ? 'Top + Curl' : 'Topspin';
    if (topComp < -6) return 'Backspin';
    return 'Spin';
  }

  private updatePreKickPreview(): void {
    const params = this.buildKickParams(this.power);
    const launch = computeKickLaunch(params);
    const tag = this.classifySpinTag(launch.omega0, launch.launchSpeed, params.aimDir);
    this.hud.contactWidget.setSpinPreview(launch.spinRpm, tag);

    // In Swipe Mode, keep the pitch completely clean until the user starts swiping
    if (this.controlMode === 'swipe' && this.activeSwipePointerId === null) {
      this.simScene.visualAids.setReticle(this.aimTarget, false);
      this.simScene.visualAids.setPreviewArc([], false);
      return;
    }

    this.simScene.visualAids.setReticle(this.aimTarget, this.shotState === 'ready');

    if (this.shotState !== 'ready' || this.lab.previewMode === 'off') {
      this.simScene.visualAids.setPreviewArc([], false);
      return;
    }

    const previewDuration = this.lab.previewMode === 'short' ? 0.48 : 1.7;
    const pts = simulatePreviewArc(this.spotPos, params, this.env, previewDuration, 5);
    this.simScene.visualAids.setPreviewArc(pts, true);
  }

  private beginCharge(): void {
    if (this.shotState !== 'ready' || this.replay.isPlaying() || this.charging) return;
    this.charging = true;
    this.chargeStartMs = performance.now();
    this.chargeSweepStarted = false;
    this.powerBeforeCharge = this.power;
    this.chargeDir = 1;
  }

  private cancelCharge(): void {
    if (!this.charging) return;
    this.charging = false;
    this.chargeSweepStarted = false;
    this.power = this.powerBeforeCharge;
    this.hud.setPowerDisplay(this.power);
    if (this.shotState === 'ready') {
      this.updatePreKickPreview();
    }
  }

  private releaseCharge(): void {
    if (!this.charging) return;
    this.charging = false;
    const elapsed = performance.now() - this.chargeStartMs;
    const finalPower = !this.chargeSweepStarted && elapsed < 130 ? this.powerBeforeCharge : this.power;
    this.chargeSweepStarted = false;
    this.power = finalPower;
    this.hud.setPowerDisplay(this.power);
    this.executeKick(finalPower);
  }

  private executeKick(powerVal: number): void {
    if (this.shotState !== 'ready') return;

    const params = this.buildKickParams(powerVal);
    const launch = computeKickLaunch(params);

    this.shotCounter++;
    this.levelAttempts++;
    const seamSeed = (this.shotCounter * 0.6180339887) % 1;

    this.lastKickSetup = {
      aimTarget: cloneV3(this.aimTarget),
      strikeOffset: { ...this.contact.strikeOffset },
      brush: { ...this.contact.brush },
      footSurface: this.contact.footSurface,
      power: powerVal,
      seamSeed,
    };

    this.ball = createBallState(this.spotPos, seamSeed);
    this.ball.vel = cloneV3(launch.vel0);
    this.ball.omega = cloneV3(launch.omega0);
    this.ball.grounded = false;
    this.ball.inFlight = true;

    this.shotState = 'flight';
    this.kickerAnimTime = 0;
    this.outcome = 'PENDING';
    this.lastStarDistanceM = null;
    this.launchSpeedKmh = launch.launchSpeed * 3.6;
    this.launchSpinRpm = launch.spinRpm;
    this.launchHorizDir = normalize(v3(launch.vel0.x, 0, launch.vel0.z));
    this.maxLateralBendM = 0;
    this.resolvedFlightTimeS = 0;
    this.collidedBeforeGoal = false;
    this.hitPost = false;
    this.hitWall = false;
    this.hitKeeper = false;

    this.clearPendingGoalBanner();
    this.lastPostGoalSummary = null;
    this.overlays.hidePostGoalBanner();
    this.hud.setPostGoalBannerOpen(false);
    this.replay.clear();
    this.simScene.visualAids.clearRibbon();
    this.simScene.visualAids.setPreviewArc([], false);
    this.simScene.visualAids.setReticle(this.aimTarget, false);

    this.hud.setKickEnabled(false);
    this.hud.setReplayState(false, false);
    this.publishTelemetry();

    this.sfx.playKick(launch.launchSpeed, params.footSurface);
    this.vibrate(powerVal > 0.86 ? 18 : 11);
    if (this.launchSpeedKmh >= 112) {
      this.camCtrl.triggerShake(0.075);
    }
  }

  private clearPendingGoalBanner(): void {
    if (this.pendingGoalBannerTimer !== null) {
      window.clearTimeout(this.pendingGoalBannerTimer);
      this.pendingGoalBannerTimer = null;
    }
  }

  resetShot(): void {
    this.clearPendingGoalBanner();
    this.lastPostGoalSummary = null;
    this.overlays.hidePostGoalBanner();
    this.hud.setPostGoalBannerOpen(false);
    this.charging = false;
    this.cancelSwipe();
    this.shotState = 'ready';
    this.kickerAnimTime = 0;
    this.replay.stopPlayback();
    this.accumulator = 0;

    this.ball = createBallState(this.spotPos);
    this.net.reset();

    const wallCount = this.mode === 'levels' ? this.activeScenario.wallCount : this.lab.wallCount;
    const wallJump = this.mode === 'levels' ? this.activeScenario.wallJump : this.lab.wallJump;
    const keeperSkill = this.mode === 'levels' ? this.activeScenario.keeperSkill : this.lab.keeperSkill;

    this.wall = createWallState(this.spotPos, wallCount, wallCount > 0, wallJump);
    this.keeper = createGoalkeeperState(this.spotPos, keeperSkill);

    if (this.mode === 'levels') {
      this.hud.scorebug.resetGoalState();
      this.simScene.visualAids.setStarTarget(this.activeScenario.targetStarPos, true);
      const player = getPlayerById(this.activeScenario.playerId);
      this.simScene.syncKicker(this.spotPos, player.preferredFoot, true, 0);
    } else {
      this.simScene.visualAids.setStarTarget(null, false);
      this.simScene.syncKicker(this.spotPos, 'right', false, 0);
    }

    this.simScene.visualAids.setForcesVisible(this.lab.showForces);
    this.simScene.visualAids.updateForceArrows(this.ball.pos, this.ball.lastForces, false);
    this.syncSceneEntities();

    this.hud.setKickEnabled(true);
    this.hud.setReplayState(this.replay.hasRecording(), false);
    this.updatePreKickPreview();

    if (this.camCtrl.getMode() === 1) {
      this.camCtrl.snapBehindBall(this.spotPos);
    }
  }

  private toggleReplay(): void {
    if (!this.replay.hasRecording()) return;
    if (this.replay.isPlaying()) {
      this.replay.stopPlayback();
      this.hud.setReplayState(true, false);
      this.syncSceneEntities();
      this.simScene.visualAids.updateForceArrows(
        this.ball.pos,
        this.ball.lastForces,
        this.shotState === 'flight' && !this.ball.grounded
      );
      if (this.shotState === 'ready') {
        this.updatePreKickPreview();
        if (this.camCtrl.getMode() === 1) {
          this.camCtrl.snapBehindBall(this.spotPos);
        }
      } else if (this.mode === 'levels' && this.lastPostGoalSummary && !this.splitSession) {
        this.overlays.showPostGoalBanner(this.lastPostGoalSummary);
        this.hud.setPostGoalBannerOpen(true);
      }
    } else {
      this.clearPendingGoalBanner();
      this.overlays.hidePostGoalBanner();
      this.hud.setPostGoalBannerOpen(false);
      this.cancelCharge();
      this.cancelSwipe();
      this.replay.startPlayback();
      this.hud.setReplayState(true, true);
      this.simScene.visualAids.setReticle(this.aimTarget, false);
      this.simScene.visualAids.setPreviewArc([], false);
    }
  }

  // === Side-by-Side Broadcast Comparison ===
  private openSideBySideForCurrentShot(): void {
    if (!this.lastKickSetup) return;
    this.launchSplitComparison(this.activeScenario, this.lastKickSetup, false);
  }

  private openSideBySideFromCollection(scenarioId: string): void {
    const scenario = getScenarioById(scenarioId);
    const collected = this.store.getCollected(scenarioId);
    if (!collected) return;
    this.launchSplitComparison(scenario, collected.bestShot, true);
  }

  private launchSplitComparison(
    scenario: FreeKickScenario,
    playerShot: ReferenceKickSetup,
    fromCollection: boolean
  ): void {
    this.clearPendingGoalBanner();
    this.overlays.hidePostGoalBanner();
    this.hud.setPostGoalBannerOpen(false);
    this.replay.stopPlayback();
    this.charging = false;

    const player = getPlayerById(scenario.playerId);
    const kickerKit = getKickerTeam(scenario);
    const defenderKit = getDefenderTeam(scenario);

    // Apply exact scenario kits & atmosphere so both halves look authentic
    this.simScene.applyMatchAppearance(
      kickerKit,
      defenderKit,
      scenario.keeperKit,
      player.jerseyNumber,
      scenario.atmosphere.timeOfDay
    );
    this.simScene.visualAids.setStarTarget(scenario.targetStarPos, true);
    this.simScene.visualAids.setReticle(this.aimTarget, false);
    this.simScene.visualAids.setPreviewArc([], false);
    this.simScene.visualAids.setForcesVisible(false);
    this.simScene.visualAids.setRibbonVisible(true);
    this.simScene.visualAids.setRibbonColorMode('speed');

    const refSim = this.getOrComputeReferenceSim(scenario);
    const playerSim = simulateScenarioShot(scenario, playerShot, true, {
      bendM: refSim.maxLateralBendM,
      speedKmh: refSim.launchSpeedKmh,
    });
    this.simScene.visualAids.setSplitRibbons(refSim.ribbon, playerSim.ribbon);

    const refDur = refSim.frames.length > 0 ? refSim.frames[refSim.frames.length - 1].t : 1.5;
    const plDur = playerSim.frames.length > 0 ? playerSim.frames[playerSim.frames.length - 1].t : 1.5;

    this.splitWallState = createWallState(
      scenario.spotPos,
      scenario.wallCount,
      scenario.wallCount > 0,
      scenario.wallJump
    );

    this.splitSession = {
      scenario,
      refSim,
      playerSim,
      duration: Math.max(refDur, plDur, 0.5),
      time: 0,
      playing: true,
      speed: 0.5,
      camera: 'broadcast',
      fromCollection,
    };

    const idx = SCENARIOS.findIndex((s) => s.id === scenario.id);
    this.cancelSwipe();
    this.swipeOverlay.setEnabled(false);
    this.hud.setGameplayVisible(false);
    this.overlays.setSplitSpeed(0.5);
    this.overlays.setSplitCamera('broadcast');
    this.overlays.setSplitPlaying(true);
    this.overlays.setSplitProgress(0);
    this.overlays.showSplitOverlay({
      scenario,
      similarityPct: playerSim.similarityPct,
      starDistanceM: playerSim.starDistanceM ?? 0,
      stars: (playerSim.stars || 1) as 1 | 2 | 3,
      refSpeedKmh: refSim.launchSpeedKmh,
      refBendM: refSim.maxLateralBendM,
      playerSpeedKmh: playerSim.launchSpeedKmh,
      playerBendM: playerSim.maxLateralBendM,
      hasNextLevel: idx >= 0 && idx < SCENARIOS.length - 1,
      fromCollection,
    });
  }

  private closeSplitComparison(reopenCollection = true): void {
    if (!this.splitSession) return;
    const wasFromCollection = this.splitSession.fromCollection;
    this.splitSession = null;
    this.splitWallState = null;
    this.simScene.visualAids.setSplitRibbonActive('none');
    this.overlays.hideSplitOverlay();
    this.hud.setGameplayVisible(true);
    this.swipeOverlay.setEnabled(this.controlMode === 'swipe');

    // Restore visual aid preferences from Lab settings
    this.simScene.visualAids.setForcesVisible(this.lab.showForces);
    if (this.lab.ribbonMode === 'off') {
      this.simScene.visualAids.setRibbonVisible(false);
    } else {
      this.simScene.visualAids.setRibbonVisible(true);
      this.simScene.visualAids.setRibbonColorMode(this.lab.ribbonMode);
    }

    // Restore active gameplay appearance & entities
    if (this.mode === 'levels') {
      const player = getPlayerById(this.activeScenario.playerId);
      this.simScene.applyMatchAppearance(
        getKickerTeam(this.activeScenario),
        getDefenderTeam(this.activeScenario),
        this.activeScenario.keeperKit,
        player.jerseyNumber,
        this.activeScenario.atmosphere.timeOfDay
      );
      this.simScene.visualAids.setStarTarget(this.activeScenario.targetStarPos, true);
      const kickerProg = this.shotState === 'flight' ? clamp(this.kickerAnimTime / 0.22, 0, 1) : 0;
      this.simScene.syncKicker(this.spotPos, player.preferredFoot, true, kickerProg);
    } else {
      this.simScene.visualAids.setStarTarget(null, false);
      this.simScene.syncKicker(this.spotPos, 'right', false, 0);
    }

    this.syncSceneEntities();
    if (this.shotState === 'ready') {
      this.updatePreKickPreview();
    } else if (this.mode === 'levels' && !wasFromCollection && this.lastPostGoalSummary) {
      this.overlays.showPostGoalBanner(this.lastPostGoalSummary);
      this.hud.setPostGoalBannerOpen(true);
    }

    if (wasFromCollection && reopenCollection) {
      this.overlays.openCatalog('collection', null, this.activeScenario.id);
    }
  }

  private toggleSplitPlay(): void {
    if (!this.splitSession) return;
    this.splitSession.playing = !this.splitSession.playing;
    this.overlays.setSplitPlaying(this.splitSession.playing);
  }

  private scrubSplit(ratio: number): void {
    if (!this.splitSession) return;
    this.splitSession.time = clamp(ratio, 0, 1) * this.splitSession.duration;
  }

  private sampleFrameAtTime(frames: ReplayFrame[], t: number): ReplayFrame {
    if (frames.length === 0) {
      return {
        t: 0,
        ballPos: cloneV3(this.spotPos),
        ballVel: v3(),
        ballQuat: { x: 0, y: 0, z: 0, w: 1 },
        forces: { gravity: v3(), drag: v3(), magnus: v3(), knuckle: v3(), total: v3() },
        wallJumpOffsets: [],
        keeperHitboxes: [],
        netPositions: this.net.positions,
      };
    }
    let lo = 0;
    let hi = frames.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    return frames[lo];
  }

  private publishTelemetry(): void {
    const telemetry: ShotTelemetry = {
      launchSpeedKmh: this.launchSpeedKmh,
      spinRpm: this.launchSpinRpm,
      maxLateralBendM: this.maxLateralBendM,
      flightTimeS:
        this.resolvedFlightTimeS > 0 ? this.resolvedFlightTimeS : this.ball.flightTime,
      outcome: this.outcome,
      starDistanceM: this.lastStarDistanceM,
    };
    this.hud.updateTelemetry(telemetry);
  }

  private handleLevelGoalScored(crossPt: Vec3): void {
    this.hud.scorebug.triggerGoal();

    const refSim = this.activeRefSim ?? this.getOrComputeReferenceSim(this.activeScenario);
    const evalRes = evaluateReplicationScore(
      'GOAL',
      crossPt,
      this.activeScenario.targetStarPos,
      this.maxLateralBendM,
      refSim.maxLateralBendM,
      this.launchSpeedKmh,
      refSim.launchSpeedKmh
    );

    const stars = (evalRes.stars || 1) as 1 | 2 | 3;
    const starDist = evalRes.starDistanceM ?? 0;
    this.lastStarDistanceM = starDist;

    if (starDist <= 1.35) {
      this.simScene.visualAids.triggerStarBurst(this.activeScenario.targetStarPos);
    }

    this.sfx.playWhistle();
    this.sfx.playGoalCelebration(stars);
    this.vibrate([16, 45, 28]);

    let isNewUnlock = false;
    let isNewBest = false;
    if (this.lastKickSetup) {
      const rec = this.store.recordGoal(
        this.activeScenario.id,
        stars,
        starDist,
        evalRes.similarityPct,
        this.levelAttempts,
        this.lastKickSetup
      );
      isNewUnlock = rec.isNewUnlock;
      isNewBest = rec.isNewBest;
      this.hud.setCollectionCount(this.store.getCollectedCount());
      this.hud.scorebug.setStreak(this.store.getState().currentStreak);
    }

    const idx = SCENARIOS.findIndex((s) => s.id === this.activeScenario.id);
    const summary: PostGoalSummary = {
      scenario: this.activeScenario,
      stars,
      starDistanceM: starDist,
      similarityPct: evalRes.similarityPct,
      isNewUnlock,
      isNewBest,
      hasNextLevel: idx >= 0 && idx < SCENARIOS.length - 1,
    };
    this.lastPostGoalSummary = summary;
    this.clearPendingGoalBanner();
    this.pendingGoalBannerTimer = window.setTimeout(() => {
      if (this.splitSession || this.mode !== 'levels') return;
      this.overlays.showPostGoalBanner(summary);
      this.hud.setPostGoalBannerOpen(true);
    }, 620);
  }

  private stepFixedPhysics(dt: number): void {
    const prevPos = cloneV3(this.ball.pos);

    if (!this.ball.grounded || len(this.ball.vel) > 0.03) {
      stepBallRK4(this.ball, dt, this.env, true);
    } else {
      this.ball.flightTime += dt;
    }

    stepWall(this.wall, this.ball.inFlight, this.ball.flightTime, dt, this.env.gravity);
    stepGoalkeeper(this.keeper, this.ball, dt, this.env.gravity);

    const wallHit = resolveWallCollisions(this.ball, prevPos, this.wall);
    if (wallHit) {
      this.collidedBeforeGoal = true;
      this.hitWall = true;
      this.sfx.playBodyHit(wallHit.impactSpeed, false);
      this.vibrate(14);
    }

    const keeperHit = resolveGoalkeeperCollisions(this.ball, prevPos, this.keeper);
    if (keeperHit) {
      this.collidedBeforeGoal = true;
      this.hitKeeper = true;
      this.sfx.playBodyHit(keeperHit.impactSpeed, true);
      this.vibrate(16);
    }

    const postHit = resolveGoalpostCollisions(this.ball, prevPos);
    if (postHit) {
      this.collidedBeforeGoal = true;
      this.hitPost = true;
      this.sfx.playPostClang(postHit.impactSpeed);
      this.vibrate(24);
      this.camCtrl.triggerShake(0.14);
    }

    const groundHit = resolveGroundCollision(this.ball, prevPos, dt, this.env.gravity);
    if (groundHit) {
      this.sfx.playBounce(groundHit.impactSpeed);
    }

    const netImpact = this.net.step(dt, this.env.gravity, this.env.wind, this.ball, prevPos, 6);
    if (netImpact > 2.2) {
      this.sfx.playNetSwish(netImpact);
    }

    if (!this.collidedBeforeGoal && this.outcome === 'PENDING' && this.ball.pos.z > -0.2) {
      const dx = this.ball.pos.x - this.spotPos.x;
      const dz = this.ball.pos.z - this.spotPos.z;
      const perp = Math.abs(dx * -this.launchHorizDir.z + dz * this.launchHorizDir.x);
      if (perp > this.maxLateralBendM) {
        this.maxLateralBendM = perp;
      }
    }

    if (this.outcome === 'PENDING') {
      const crossPt = getGoalLineCrossingPoint(prevPos, this.ball.pos);
      if (crossPt) {
        this.outcome = 'GOAL';
        this.resolvedFlightTimeS = this.ball.flightTime;
        if (this.mode === 'levels') {
          this.handleLevelGoalScored(crossPt);
        } else {
          this.sfx.playWhistle();
          this.vibrate([16, 45, 28]);
          if (this.controlMode === 'swipe') {
            this.swipeOverlay.showOutcomeFlash('GOAL!', '#10b981');
          }
        }
        this.publishTelemetry();
      } else if (
        this.ball.pos.z < -2.2 ||
        Math.abs(this.ball.pos.x) > 16 ||
        this.ball.flightTime > 4.2 ||
        (this.ball.grounded && len(this.ball.vel) < 0.12 && this.ball.flightTime > 0.6)
      ) {
        this.resolvedFlightTimeS = this.ball.flightTime;
        if (this.hitKeeper) this.outcome = 'SAVED';
        else if (this.hitWall) this.outcome = 'WALL';
        else if (this.hitPost) this.outcome = 'POST';
        else this.outcome = 'MISS';
        if (this.mode === 'levels') {
          this.store.recordMiss();
          this.hud.scorebug.setStreak(0);
          if (this.hitPost || this.hitKeeper) this.sfx.playCrowdGasp();
        }
        this.notifySwipeMissOutcome(this.outcome);
        this.publishTelemetry();
      } else if (
        (this.hitKeeper || this.hitWall || this.hitPost) &&
        ((this.ball.vel.z > 1.2 && this.ball.pos.z > 0.3) ||
          (this.ball.vel.z >= -0.35 && this.ball.pos.z > 0.5 && this.ball.flightTime > 0.35))
      ) {
        this.resolvedFlightTimeS = this.ball.flightTime;
        if (this.hitKeeper) this.outcome = 'SAVED';
        else if (this.hitWall) this.outcome = 'WALL';
        else this.outcome = 'POST';
        if (this.mode === 'levels') {
          this.store.recordMiss();
          this.hud.scorebug.setStreak(0);
          if (this.hitPost || this.hitKeeper) this.sfx.playCrowdGasp();
        }
        this.notifySwipeMissOutcome(this.outcome);
        this.publishTelemetry();
      }
    }

    const speed = len(this.ball.vel);
    const latForce = Math.hypot(
      this.ball.lastForces.magnus.x + this.ball.lastForces.knuckle.x,
      this.ball.lastForces.magnus.y + this.ball.lastForces.knuckle.y
    );
    const latAccel = latForce / BALL_MASS;
    if (this.ball.flightTime < 3.2 && speed > 1.0) {
      this.simScene.visualAids.pushRibbonSample(this.ball.pos, speed, latAccel);
    }

    this.replay.recordStep(
      dt,
      this.ball.flightTime,
      this.ball.pos,
      this.ball.vel,
      this.ball.quat,
      this.ball.lastForces,
      this.wall.defenders,
      this.keeper.hitboxes,
      this.net.positions
    );
  }

  private notifySwipeMissOutcome(outcome: ShotOutcome): void {
    if (this.controlMode !== 'swipe') return;
    if (outcome === 'WALL') this.swipeOverlay.showOutcomeFlash('WALL', '#fb7185');
    else if (outcome === 'SAVED') this.swipeOverlay.showOutcomeFlash('SAVED', '#38bdf8');
    else if (outcome === 'POST') this.swipeOverlay.showOutcomeFlash('POST!', '#fbbf24');
    else if (outcome === 'MISS') {
      const label = this.ball.pos.y > 2.6 && Math.abs(this.ball.pos.x) < 4.5 ? 'OVER' : 'WIDE';
      this.swipeOverlay.showOutcomeFlash(label, '#cbd5e1');
    }
  }

  private syncSceneEntities(): void {
    this.simScene.syncBall(this.ball);
    this.simScene.syncNet(this.net.positions);
    this.simScene.syncWall(this.wall);
    this.simScene.syncGoalkeeper(this.keeper);
  }

  private loop = (nowMs: number): void => {
    this.rafId = requestAnimationFrame(this.loop);

    const rawDt = Math.min((nowMs - this.lastRafMs) / 1000, MAX_FRAME_DELTA);
    this.lastRafMs = nowMs;
    if (rawDt <= 0) return;

    this.simScene.visualAids.updateAnimations(rawDt);

    // === Side-by-Side 3D Split Broadcast Loop ===
    if (this.splitSession && this.splitWallState) {
      const s = this.splitSession;
      if (s.playing) {
        s.time += rawDt * s.speed;
        if (s.time > s.duration + 0.35) {
          s.time = 0;
        }
        this.overlays.setSplitProgress(clamp(s.time / s.duration, 0, 1));
      }

      const clampedT = Math.min(s.time, s.duration);
      const playerProfile = getPlayerById(s.scenario.playerId);
      const kickerProg = clamp(clampedT / 0.25, 0, 1);
      const wallState = this.splitWallState;

      this.simScene.renderSplitComparison(
        s.camera,
        s.scenario.spotPos,
        () => {
          const frame = this.sampleFrameAtTime(s.refSim.frames, clampedT);
          this.simScene.syncBallPose(frame.ballPos, frame.ballQuat);
          this.simScene.syncWall(wallState, frame.wallJumpOffsets);
          this.simScene.syncGoalkeeperHitboxes(s.scenario.keeperSkill, frame.keeperHitboxes);
          this.simScene.syncNet(frame.netPositions);
          this.simScene.syncKicker(s.scenario.spotPos, playerProfile.preferredFoot, true, kickerProg);
          this.simScene.visualAids.setSplitRibbonActive('ref', clampedT);
          return frame.ballPos;
        },
        () => {
          const frame = this.sampleFrameAtTime(s.playerSim.frames, clampedT);
          this.simScene.syncBallPose(frame.ballPos, frame.ballQuat);
          this.simScene.syncWall(wallState, frame.wallJumpOffsets);
          this.simScene.syncGoalkeeperHitboxes(s.scenario.keeperSkill, frame.keeperHitboxes);
          this.simScene.syncNet(frame.netPositions);
          this.simScene.syncKicker(s.scenario.spotPos, playerProfile.preferredFoot, true, kickerProg);
          this.simScene.visualAids.setSplitRibbonActive('player', clampedT);
          return frame.ballPos;
        }
      );
      return;
    }

    // Power hold-to-charge oscillation
    if (this.charging) {
      const heldMs = nowMs - this.chargeStartMs;
      if (heldMs >= 130) {
        if (!this.chargeSweepStarted) {
          this.chargeSweepStarted = true;
          this.power = 0.16;
          this.chargeDir = 1;
        }
        this.power += this.chargeDir * rawDt * 0.95;
        if (this.power >= 1.0) {
          this.power = 1.0;
          this.chargeDir = -1;
        } else if (this.power <= 0.16) {
          this.power = 0.16;
          this.chargeDir = 1;
        }
        this.hud.setPowerDisplay(this.power);
        this.updatePreKickPreview();
      }
    }

    if (this.replay.isPlaying()) {
      const frame = this.replay.advance(rawDt, this.lab.simSpeed);
      if (frame) {
        this.simScene.syncBallPose(frame.ballPos, frame.ballQuat);
        this.simScene.syncWall(this.wall, frame.wallJumpOffsets);
        this.simScene.syncGoalkeeperHitboxes(this.keeper.skill, frame.keeperHitboxes);
        this.simScene.syncNet(frame.netPositions);
        this.simScene.visualAids.updateForceArrows(frame.ballPos, frame.forces, true);
        if (this.mode === 'levels') {
          const player = getPlayerById(this.activeScenario.playerId);
          this.simScene.syncKicker(this.spotPos, player.preferredFoot, true, clamp(frame.t / 0.25, 0, 1));
        }
        this.camCtrl.update(rawDt, this.spotPos, frame.ballPos, frame.ballVel, true);
      }
    } else if (this.shotState === 'flight') {
      this.kickerAnimTime += rawDt * this.lab.simSpeed;
      if (this.mode === 'levels') {
        const player = getPlayerById(this.activeScenario.playerId);
        this.simScene.syncKicker(
          this.spotPos,
          player.preferredFoot,
          true,
          clamp(this.kickerAnimTime / 0.22, 0, 1)
        );
      }

      this.accumulator += rawDt * this.lab.simSpeed;
      let steps = 0;
      const maxStepsPerFrame = 16;
      while (this.accumulator >= FIXED_DT && steps < maxStepsPerFrame) {
        this.stepFixedPhysics(FIXED_DT);
        this.accumulator -= FIXED_DT;
        steps++;
      }

      this.syncSceneEntities();
      this.simScene.visualAids.updateForceArrows(
        this.ball.pos,
        this.ball.lastForces,
        !this.ball.grounded
      );
      this.camCtrl.update(rawDt, this.spotPos, this.ball.pos, this.ball.vel, true);

      if (this.outcome === 'PENDING') {
        this.publishTelemetry();
      }
      if (this.replay.hasRecording()) {
        this.hud.setReplayState(true, false);
      }
    } else {
      this.net.step(FIXED_DT, this.env.gravity, this.env.wind, this.ball, this.ball.pos, 3);
      this.simScene.syncNet(this.net.positions);
      this.camCtrl.update(rawDt, this.spotPos, this.ball.pos, this.ball.vel, false);
    }

    // Evaluate live swipe path at most once per animation frame (silky 60fps on mobile)
    if (this.controlMode === 'swipe' && this.swipeDirty && this.activeSwipePointerId !== null) {
      this.swipeDirty = false;
      this.evaluateActiveSwipe();
    }

    this.simScene.render();

    if (this.controlMode === 'swipe') {
      const ballScreen = this.simScene.projectWorldToScreen(this.spotPos);
      this.swipeOverlay.setBallScreenPos(ballScreen.visible ? ballScreen : null);
      const canSwipeNow =
        this.shotState === 'ready' &&
        !this.replay.isPlaying() &&
        this.camCtrl.getMode() !== 4 &&
        !this.overlays.isCatalogOpen();
      this.swipeOverlay.render(rawDt, canSwipeNow);
    }
  };

  dispose(): void {
    this.clearPendingGoalBanner();
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('resize', this.onResize);
    window.visualViewport?.removeEventListener('resize', this.onResize);
    window.removeEventListener('blur', this.onWindowBlur);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.camCtrl.dispose();
    this.simScene.dispose();
  }
}
