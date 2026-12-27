import { PlayerProfile } from '../data/players';
import { FreeKickScenario, SCENARIOS, TeamKit } from '../data/scenarios';
import {
  GoalkeeperSkill,
  PreviewMode,
  SPOT_PRESETS,
  ShotOutcome,
  computeAirDensity,
} from '../physics/constants';
import { CameraMode } from '../render/cameraController';
import { RibbonColorMode } from '../render/visualAids';
import { ContactWidget, ContactWidgetState } from './contactWidget';
import { CatalogTab } from './overlays';
import { HudPlayerCard } from './playerCard';
import { BroadcastScorebug } from './scorebug';

export type GameMode = 'levels' | 'lab';
export type ControlMode = 'swipe' | 'pro';

export interface ShotTelemetry {
  launchSpeedKmh: number;
  spinRpm: number;
  maxLateralBendM: number;
  flightTimeS: number;
  outcome: ShotOutcome;
  starDistanceM?: number | null;
}

export interface LabSettings {
  spotId: string;
  windSpeed: number; // m/s
  windAngleDeg: number; // 0 = tailwind (-Z), 90 = right (+X)
  altitudeM: number;
  temperatureC: number;
  wallCount: number; // 0 = off, 3..5
  wallJump: boolean;
  keeperSkill: GoalkeeperSkill;
  previewMode: PreviewMode;
  ribbonMode: 'off' | RibbonColorMode;
  showForces: boolean;
  simSpeed: 0.25 | 0.5 | 1.0;
}

export interface HudCallbacks {
  onCameraChange: (mode: CameraMode) => void;
  onReset: () => void;
  onReplayToggle: () => void;
  onMuteToggle: () => void;
  onKickPressStart: () => void;
  onKickPressEnd: () => void;
  onKickPressCancel: () => void;
  onPowerSliderChange: (power: number) => void;
  onContactChange: (state: ContactWidgetState) => void;
  onLabChange: (settings: LabSettings) => void;
  onOpenCatalog: (tab: CatalogTab) => void;
  onModeChange: (mode: GameMode) => void;
  onControlModeChange: (mode: ControlMode) => void;
  onHintPulse: () => void;
}

/**
 * Minimalist Broadcast + FIFA HUD + collapsible Lab drawer.
 */
export class SimulatorHud {
  readonly contactWidget: ContactWidget;
  readonly scorebug: BroadcastScorebug;
  readonly playerCard: HudPlayerCard;

  private readonly root: HTMLElement;
  private readonly gameplayLayer: HTMLElement;
  private readonly camButtons: Map<CameraMode, HTMLButtonElement> = new Map();
  private readonly drawerCamButtons: Map<CameraMode, HTMLButtonElement> = new Map();
  private readonly controlButtons: Map<ControlMode, HTMLButtonElement> = new Map();
  private readonly drawerModeButtons: Map<GameMode, HTMLButtonElement> = new Map();
  private readonly replayBtn: HTMLButtonElement;
  private readonly swipeReplayBtn: HTMLButtonElement;
  private readonly swipeResetBtn: HTMLButtonElement;
  private readonly swipeHintBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly drawerMuteBtn: HTMLButtonElement;
  private readonly kickBtn: HTMLButtonElement;
  private readonly quickRetryBtn: HTMLButtonElement;
  private readonly hintBtn: HTMLButtonElement;
  private readonly collectionBtn: HTMLButtonElement;
  private readonly modeBtn: HTMLButtonElement;
  private readonly powerFill: HTMLElement;
  private readonly powerVal: HTMLElement;
  private readonly powerSlider: HTMLInputElement;
  private readonly compactPlayerPill: HTMLButtonElement;

  private readonly telemetryChip: HTMLElement;
  private readonly outcomeBadge: HTMLElement;
  private readonly speedVal: HTMLElement;
  private readonly spinVal: HTMLElement;
  private readonly bendVal: HTMLElement;
  private readonly timeVal: HTMLElement;

  private readonly labToggleBtn: HTMLButtonElement;
  private readonly labDrawer: HTMLElement;
  private readonly labOnlyRows: HTMLElement[] = [];
  private readonly windReadout: HTMLElement;
  private readonly densityReadout: HTMLElement;
  private readonly speedButtons: Map<number, HTMLButtonElement> = new Map();

  private labSettings: LabSettings;
  private mode: GameMode = 'levels';
  private controlMode: ControlMode = 'pro';
  private readonly callbacks: HudCallbacks;

  constructor(
    root: HTMLElement,
    initialContact: ContactWidgetState,
    initialLab: LabSettings,
    initialPower: number,
    callbacks: HudCallbacks
  ) {
    this.root = root;
    this.labSettings = { ...initialLab };
    this.callbacks = callbacks;

    this.gameplayLayer = document.createElement('div');
    this.gameplayLayer.className = 'hud-gameplay-layer';

    // === Top-Left: Game Nav + Camera & Action Bar ===
    const topLeft = document.createElement('div');
    topLeft.className = 'hud-top-left';

    const navBar = document.createElement('div');
    navBar.className = 'nav-row glass-panel';

    const levelsBtn = document.createElement('button');
    levelsBtn.type = 'button';
    levelsBtn.className = 'icon-btn nav-btn';
    levelsBtn.textContent = 'Levels';
    levelsBtn.addEventListener('click', () => callbacks.onOpenCatalog('levels'));

    const playersBtn = document.createElement('button');
    playersBtn.type = 'button';
    playersBtn.className = 'icon-btn nav-btn pro-only-btn';
    playersBtn.textContent = 'Players';
    playersBtn.addEventListener('click', () => callbacks.onOpenCatalog('players'));

    this.collectionBtn = document.createElement('button');
    this.collectionBtn.type = 'button';
    this.collectionBtn.className = 'icon-btn nav-btn collection-pill';
    this.collectionBtn.textContent = `★ 0/${SCENARIOS.length}`;
    this.collectionBtn.addEventListener('click', () => callbacks.onOpenCatalog('collection'));

    this.swipeHintBtn = document.createElement('button');
    this.swipeHintBtn.type = 'button';
    this.swipeHintBtn.className = 'icon-btn nav-btn hint-btn swipe-only-btn';
    this.swipeHintBtn.textContent = 'Guide';
    this.swipeHintBtn.setAttribute('aria-label', 'Show curve guide');
    this.swipeHintBtn.addEventListener('click', () => callbacks.onHintPulse());

    navBar.append(levelsBtn, playersBtn, this.collectionBtn, this.swipeHintBtn);

    const actionBar = document.createElement('div');
    actionBar.className = 'action-row glass-panel pro-only-panel';

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'icon-btn';
    resetBtn.textContent = 'Reset';
    resetBtn.addEventListener('click', () => callbacks.onReset());

    this.replayBtn = document.createElement('button');
    this.replayBtn.type = 'button';
    this.replayBtn.className = 'icon-btn';
    this.replayBtn.textContent = 'Replay';
    this.replayBtn.disabled = true;
    this.replayBtn.addEventListener('click', () => callbacks.onReplayToggle());

    this.hintBtn = document.createElement('button');
    this.hintBtn.type = 'button';
    this.hintBtn.className = 'icon-btn hint-btn';
    this.hintBtn.textContent = '★ Aim';
    this.hintBtn.addEventListener('click', () => callbacks.onHintPulse());

    this.muteBtn = document.createElement('button');
    this.muteBtn.type = 'button';
    this.muteBtn.className = 'icon-btn';
    this.muteBtn.textContent = 'SFX';
    this.muteBtn.addEventListener('click', () => callbacks.onMuteToggle());

    actionBar.append(resetBtn, this.replayBtn, this.hintBtn, this.muteBtn);

    const camBar = document.createElement('div');
    camBar.className = 'segmented glass-panel cam-bar pro-only-panel';
    const cams: [CameraMode, string][] = [
      [1, '1 Behind'],
      [2, '2 TV'],
      [3, '3 Follow'],
      [4, '4 Orbit'],
    ];
    for (const [mode, label] of cams) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn';
      btn.textContent = label;
      btn.addEventListener('click', () => callbacks.onCameraChange(mode));
      this.camButtons.set(mode, btn);
      camBar.appendChild(btn);
    }

    topLeft.append(navBar, actionBar, camBar);

    // === Top-Center: Authentic TV Broadcast Scorebug ===
    this.scorebug = new BroadcastScorebug(this.gameplayLayer);

    // === Top-Right: Free Lab Switch & Collapsible Tuning Drawer ===
    const topRight = document.createElement('div');
    topRight.className = 'hud-top-right';

    const topRightRow = document.createElement('div');
    topRightRow.className = 'top-right-row';

    this.modeBtn = document.createElement('button');
    this.modeBtn.type = 'button';
    this.modeBtn.className = 'lab-toggle glass-panel pro-only-panel';
    this.modeBtn.textContent = 'Free Lab';
    this.modeBtn.addEventListener('click', () => {
      const next: GameMode = this.mode === 'levels' ? 'lab' : 'levels';
      callbacks.onModeChange(next);
    });

    this.swipeResetBtn = document.createElement('button');
    this.swipeResetBtn.type = 'button';
    this.swipeResetBtn.className = 'lab-toggle glass-panel swipe-only-btn';
    this.swipeResetBtn.textContent = '↺';
    this.swipeResetBtn.setAttribute('aria-label', 'Reset ball');
    this.swipeResetBtn.addEventListener('click', () => callbacks.onReset());

    this.swipeReplayBtn = document.createElement('button');
    this.swipeReplayBtn.type = 'button';
    this.swipeReplayBtn.className = 'lab-toggle glass-panel swipe-only-btn hidden';
    this.swipeReplayBtn.textContent = '▶';
    this.swipeReplayBtn.setAttribute('aria-label', 'Replay shot');
    this.swipeReplayBtn.addEventListener('click', () => callbacks.onReplayToggle());

    this.labToggleBtn = document.createElement('button');
    this.labToggleBtn.type = 'button';
    this.labToggleBtn.className = 'lab-toggle glass-panel';
    this.labToggleBtn.textContent = 'Tune ▾';
    this.labToggleBtn.setAttribute('aria-expanded', 'false');

    this.labDrawer = document.createElement('aside');
    this.labDrawer.className = 'lab-drawer glass-panel collapsed';
    this.labDrawer.setAttribute('aria-label', 'Settings and physics tuning');

    this.labToggleBtn.addEventListener('click', () => {
      const isCollapsed = this.labDrawer.classList.toggle('collapsed');
      this.labToggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
      this.labToggleBtn.textContent = isCollapsed ? 'Tune ▾' : 'Tune ▴';
    });

    const { windReadout, densityReadout, drawerMuteBtn } = this.populateLabDrawer(this.labDrawer);
    this.windReadout = windReadout;
    this.densityReadout = densityReadout;
    this.drawerMuteBtn = drawerMuteBtn;

    topRightRow.append(this.swipeReplayBtn, this.swipeResetBtn, this.modeBtn, this.labToggleBtn);
    topRight.append(topRightRow, this.labDrawer);

    // === Bottom-Left: FIFA Player Card + Compact Post-Shot Telemetry ===
    const bottomLeft = document.createElement('div');
    bottomLeft.className = 'hud-bottom-left';

    this.telemetryChip = document.createElement('div');
    this.telemetryChip.className = 'telemetry-chip glass-panel hidden';

    this.outcomeBadge = document.createElement('span');
    this.outcomeBadge.className = 'outcome-badge';
    this.outcomeBadge.textContent = 'READY';

    const metrics = document.createElement('div');
    metrics.className = 'telemetry-metrics';

    const makeMetric = (label: string): HTMLElement => {
      const wrap = document.createElement('div');
      wrap.className = 'metric';
      const val = document.createElement('span');
      val.className = 'metric-val';
      val.textContent = '—';
      const lbl = document.createElement('span');
      lbl.className = 'metric-lbl';
      lbl.textContent = label;
      wrap.append(val, lbl);
      metrics.appendChild(wrap);
      return val;
    };

    this.speedVal = makeMetric('km/h');
    this.spinVal = makeMetric('RPM');
    this.bendVal = makeMetric('Bend');
    this.timeVal = makeMetric('Flight');

    this.telemetryChip.append(this.outcomeBadge, metrics);
    bottomLeft.appendChild(this.telemetryChip);

    this.playerCard = new HudPlayerCard(bottomLeft, () => {
      callbacks.onOpenCatalog('players');
    });

    this.compactPlayerPill = document.createElement('button');
    this.compactPlayerPill.type = 'button';
    this.compactPlayerPill.className = 'compact-player-pill glass-panel swipe-only-btn';
    this.compactPlayerPill.setAttribute('aria-label', 'Player card');
    this.compactPlayerPill.addEventListener('click', () => callbacks.onOpenCatalog('players'));
    bottomLeft.appendChild(this.compactPlayerPill);

    // === Bottom-Center: Power Bar & Kick Trigger ===
    const bottomCenter = document.createElement('div');
    bottomCenter.className = 'hud-bottom-center glass-panel';

    const powerRow = document.createElement('div');
    powerRow.className = 'power-row';

    const powerBar = document.createElement('div');
    powerBar.className = 'power-track';
    this.powerFill = document.createElement('div');
    this.powerFill.className = 'power-fill';
    powerBar.appendChild(this.powerFill);

    this.powerVal = document.createElement('span');
    this.powerVal.className = 'power-val';
    this.powerVal.textContent = '70%';

    powerRow.append(powerBar, this.powerVal);

    const kickRow = document.createElement('div');
    kickRow.className = 'kick-row';

    this.powerSlider = document.createElement('input');
    this.powerSlider.type = 'range';
    this.powerSlider.min = '15';
    this.powerSlider.max = '100';
    this.powerSlider.value = '70';
    this.powerSlider.className = 'power-slider';
    this.powerSlider.setAttribute('aria-label', 'Power');
    this.powerSlider.addEventListener('input', () => {
      const p = Number(this.powerSlider.value) / 100;
      this.setPowerDisplay(p);
      callbacks.onPowerSliderChange(p);
    });

    this.quickRetryBtn = document.createElement('button');
    this.quickRetryBtn.type = 'button';
    this.quickRetryBtn.className = 'icon-btn quick-retry-btn hidden';
    this.quickRetryBtn.textContent = 'Retry';
    this.quickRetryBtn.addEventListener('click', () => callbacks.onReset());

    this.kickBtn = document.createElement('button');
    this.kickBtn.type = 'button';
    this.kickBtn.className = 'kick-btn';
    this.kickBtn.textContent = 'Kick';

    this.kickBtn.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      if (this.kickBtn.disabled) return;
      this.kickBtn.setPointerCapture(ev.pointerId);
      callbacks.onKickPressStart();
    });
    this.kickBtn.addEventListener('pointerup', (ev) => {
      ev.stopPropagation();
      callbacks.onKickPressEnd();
    });
    this.kickBtn.addEventListener('pointercancel', (ev) => {
      ev.stopPropagation();
      callbacks.onKickPressCancel();
    });

    kickRow.append(this.powerSlider, this.quickRetryBtn, this.kickBtn);
    bottomCenter.append(powerRow, kickRow);

    // === Bottom-Right: Interactive Contact Widget ===
    const contactContainer = document.createElement('div');
    this.contactWidget = new ContactWidget(contactContainer, initialContact, {
      onChange: (state) => callbacks.onContactChange(state),
    });

    // Prevent pointer events on interactive HUD controls from triggering 3D pitch aiming
    // (scorebug is non-interactive pointer-events:none so it never blocks high aiming rays)
    for (const el of [topLeft, topRight, bottomLeft, bottomCenter, contactContainer]) {
      el.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    }

    this.gameplayLayer.append(topLeft, topRight, bottomLeft, bottomCenter, contactContainer);
    root.appendChild(this.gameplayLayer);

    this.setActiveCamera(1);
    this.setPowerDisplay(initialPower);
  }

  private populateLabDrawer(drawer: HTMLElement): {
    windReadout: HTMLElement;
    densityReadout: HTMLElement;
    drawerMuteBtn: HTMLButtonElement;
  } {
    const addSection = (
      label: string,
      control: HTMLElement,
      valueEl?: HTMLElement,
      labOnly = false
    ): void => {
      const row = document.createElement('div');
      row.className = 'lab-row';
      const head = document.createElement('div');
      head.className = 'lab-head';
      const lbl = document.createElement('span');
      lbl.className = 'lab-lbl';
      lbl.textContent = label;
      head.appendChild(lbl);
      if (valueEl) {
        valueEl.className = 'lab-val';
        head.appendChild(valueEl);
      }
      row.append(head, control);
      if (labOnly) this.labOnlyRows.push(row);
      drawer.appendChild(row);
    };

    const makeSeg = <T extends string | number>(
      items: [T, string][],
      initialVal: T,
      onSelect: (v: T) => void,
      btnMap?: Map<T, HTMLButtonElement>
    ): HTMLElement => {
      const wrap = document.createElement('div');
      wrap.className = 'segmented';
      const buttons: [T, HTMLButtonElement][] = [];
      for (const [val, label] of items) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg-btn';
        b.textContent = label;
        b.classList.toggle('active', val === initialVal);
        b.addEventListener('click', () => {
          for (const [v2, b2] of buttons) b2.classList.toggle('active', v2 === val);
          onSelect(val);
        });
        buttons.push([val, b]);
        btnMap?.set(val, b);
        wrap.appendChild(b);
      }
      return wrap;
    };

    // 0a. Controls toggle (Swipe vs Pro) + Sound toggle
    const ctrlWrap = document.createElement('div');
    ctrlWrap.className = 'inline-controls';
    const ctrlSeg = makeSeg<ControlMode>(
      [
        ['swipe', 'Swipe'],
        ['pro', 'Pro'],
      ],
      this.controlMode,
      (v) => {
        this.setControlMode(v);
        this.callbacks.onControlModeChange(v);
      },
      this.controlButtons
    );
    const drawerMuteBtn = document.createElement('button');
    drawerMuteBtn.type = 'button';
    drawerMuteBtn.className = 'toggle-chip active';
    drawerMuteBtn.textContent = 'SFX';
    drawerMuteBtn.addEventListener('click', () => this.callbacks.onMuteToggle());
    ctrlWrap.append(ctrlSeg, drawerMuteBtn);
    addSection('Controls', ctrlWrap);

    // 0b. Game Mode (Levels / Free Lab) + Camera angle (handy on mobile when top bars are slim)
    const modeSeg = makeSeg<GameMode>(
      [
        ['levels', 'Levels'],
        ['lab', 'Free Lab'],
      ],
      this.mode,
      (v) => this.callbacks.onModeChange(v),
      this.drawerModeButtons
    );
    addSection('Mode', modeSeg);

    const drawerCamSeg = makeSeg<CameraMode>(
      [
        [1, 'Behind'],
        [2, 'TV'],
        [3, 'Follow'],
        [4, 'Orbit'],
      ],
      1,
      (v) => this.callbacks.onCameraChange(v),
      this.drawerCamButtons
    );
    addSection('Camera', drawerCamSeg);

    // 1. Spot Presets (Lab mode)
    const spotSelect = document.createElement('div');
    spotSelect.className = 'spot-grid';
    const spotButtons: [string, HTMLButtonElement][] = [];
    for (const preset of SPOT_PRESETS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn';
      b.textContent = preset.label;
      b.classList.toggle('active', preset.id === this.labSettings.spotId);
      b.addEventListener('click', () => {
        for (const [id2, b2] of spotButtons) b2.classList.toggle('active', id2 === preset.id);
        this.labSettings.spotId = preset.id;
        this.emitLab();
      });
      spotButtons.push([preset.id, b]);
      spotSelect.appendChild(b);
    }
    addSection('Lab Spot', spotSelect, undefined, true);

    // 2. Wind Speed & Direction
    const windReadout = document.createElement('span');
    windReadout.textContent = `${this.labSettings.windSpeed.toFixed(1)} m/s · ${this.labSettings.windAngleDeg}°`;
    const windWrap = document.createElement('div');
    windWrap.className = 'dual-slider';

    const makeLabeledSlider = (subLabel: string, input: HTMLInputElement): HTMLElement => {
      const col = document.createElement('label');
      col.className = 'slider-col';
      const cap = document.createElement('span');
      cap.className = 'slider-sub';
      cap.textContent = subLabel;
      col.append(cap, input);
      return col;
    };

    const windSpeedInput = document.createElement('input');
    windSpeedInput.type = 'range';
    windSpeedInput.min = '0';
    windSpeedInput.max = '12';
    windSpeedInput.step = '0.5';
    windSpeedInput.value = String(this.labSettings.windSpeed);
    windSpeedInput.setAttribute('aria-label', 'Wind speed');

    const windAngleInput = document.createElement('input');
    windAngleInput.type = 'range';
    windAngleInput.min = '-180';
    windAngleInput.max = '180';
    windAngleInput.step = '15';
    windAngleInput.value = String(this.labSettings.windAngleDeg);
    windAngleInput.setAttribute('aria-label', 'Wind angle');

    const updateWind = () => {
      this.labSettings.windSpeed = Number(windSpeedInput.value);
      this.labSettings.windAngleDeg = Number(windAngleInput.value);
      windReadout.textContent = `${this.labSettings.windSpeed.toFixed(1)} m/s · ${this.labSettings.windAngleDeg}°`;
      this.emitLab();
    };
    windSpeedInput.addEventListener('input', updateWind);
    windAngleInput.addEventListener('input', updateWind);
    windWrap.append(
      makeLabeledSlider('Speed', windSpeedInput),
      makeLabeledSlider('Angle', windAngleInput)
    );
    addSection('Wind', windWrap, windReadout, true);

    // 3. Atmosphere
    const densityReadout = document.createElement('span');
    const formatDensity = () => {
      const rho = computeAirDensity(this.labSettings.altitudeM, this.labSettings.temperatureC);
      return `${this.labSettings.altitudeM}m · ${this.labSettings.temperatureC}°C · ${rho.toFixed(3)}`;
    };
    densityReadout.textContent = formatDensity();

    const atmosWrap = document.createElement('div');
    atmosWrap.className = 'dual-slider';

    const altInput = document.createElement('input');
    altInput.type = 'range';
    altInput.min = '0';
    altInput.max = '3600';
    altInput.step = '200';
    altInput.value = String(this.labSettings.altitudeM);
    altInput.setAttribute('aria-label', 'Altitude');

    const tempInput = document.createElement('input');
    tempInput.type = 'range';
    tempInput.min = '-5';
    tempInput.max = '40';
    tempInput.step = '5';
    tempInput.value = String(this.labSettings.temperatureC);
    tempInput.setAttribute('aria-label', 'Temperature');

    const updateAtmos = () => {
      this.labSettings.altitudeM = Number(altInput.value);
      this.labSettings.temperatureC = Number(tempInput.value);
      densityReadout.textContent = formatDensity();
      this.emitLab();
    };
    altInput.addEventListener('input', updateAtmos);
    tempInput.addEventListener('input', updateAtmos);
    atmosWrap.append(
      makeLabeledSlider('Alt', altInput),
      makeLabeledSlider('Temp', tempInput)
    );
    addSection('Air (kg/m³)', atmosWrap, densityReadout, true);

    // 4. Defensive Wall
    const wallWrap = document.createElement('div');
    wallWrap.className = 'inline-controls';
    const wallSeg = makeSeg<number>(
      [
        [0, 'Off'],
        [3, '3'],
        [4, '4'],
        [5, '5'],
      ],
      this.labSettings.wallCount,
      (v) => {
        this.labSettings.wallCount = v;
        this.emitLab();
      }
    );
    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'toggle-chip';
    jumpBtn.textContent = 'Jump';
    jumpBtn.classList.toggle('active', this.labSettings.wallJump);
    jumpBtn.addEventListener('click', () => {
      this.labSettings.wallJump = !this.labSettings.wallJump;
      jumpBtn.classList.toggle('active', this.labSettings.wallJump);
      this.emitLab();
    });
    wallWrap.append(wallSeg, jumpBtn);
    addSection('Wall', wallWrap, undefined, true);

    // 5. Goalkeeper
    const gkSeg = makeSeg<GoalkeeperSkill>(
      [
        ['off', 'Off'],
        ['normal', 'Normal'],
        ['pro', 'Pro'],
      ],
      this.labSettings.keeperSkill,
      (v) => {
        this.labSettings.keeperSkill = v;
        this.emitLab();
      }
    );
    addSection('Keeper', gkSeg, undefined, true);

    // 6. Preview Arc
    const prevSeg = makeSeg<PreviewMode>(
      [
        ['off', 'Off'],
        ['short', 'Short'],
        ['full', 'Full'],
      ],
      this.labSettings.previewMode,
      (v) => {
        this.labSettings.previewMode = v;
        this.emitLab();
      }
    );
    addSection('Preview Arc', prevSeg);

    // 7. Trajectory Ribbon & Force Vectors
    const visWrap = document.createElement('div');
    visWrap.className = 'inline-controls';
    const ribSeg = makeSeg<'off' | RibbonColorMode>(
      [
        ['off', 'Off'],
        ['speed', 'Speed'],
        ['lateral', 'Curl'],
      ],
      this.labSettings.ribbonMode,
      (v) => {
        this.labSettings.ribbonMode = v;
        this.emitLab();
      }
    );
    const forceBtn = document.createElement('button');
    forceBtn.type = 'button';
    forceBtn.className = 'toggle-chip';
    forceBtn.textContent = 'Forces';
    forceBtn.classList.toggle('active', this.labSettings.showForces);
    forceBtn.addEventListener('click', () => {
      this.labSettings.showForces = !this.labSettings.showForces;
      forceBtn.classList.toggle('active', this.labSettings.showForces);
      this.emitLab();
    });
    visWrap.append(ribSeg, forceBtn);
    addSection('Visuals', visWrap);

    // 8. Playback / Sim Speed
    const speedSeg = makeSeg<0.25 | 0.5 | 1.0>(
      [
        [0.25, '0.25x'],
        [0.5, '0.5x'],
        [1.0, '1.0x'],
      ],
      this.labSettings.simSpeed,
      (v) => {
        this.labSettings.simSpeed = v;
        this.emitLab();
      },
      this.speedButtons as Map<0.25 | 0.5 | 1.0, HTMLButtonElement>
    );
    addSection('Speed', speedSeg);

    return { windReadout, densityReadout, drawerMuteBtn };
  }

  private emitLab(): void {
    this.callbacks.onLabChange({ ...this.labSettings });
  }

  setGameplayVisible(visible: boolean): void {
    this.gameplayLayer.classList.toggle('hidden', !visible);
  }

  setPostGoalBannerOpen(open: boolean): void {
    this.gameplayLayer.classList.toggle('banner-open', open);
  }

  setControlMode(mode: ControlMode): void {
    this.controlMode = mode;
    this.root.classList.toggle('mode-swipe', mode === 'swipe');
    this.gameplayLayer.classList.toggle('mode-swipe', mode === 'swipe');
    for (const [m, b] of this.controlButtons) {
      b.classList.toggle('active', m === mode);
    }
    this.updateCollectionLabel();
  }

  getControlMode(): ControlMode {
    return this.controlMode;
  }

  setMode(mode: GameMode): void {
    this.mode = mode;
    this.modeBtn.textContent = mode === 'levels' ? 'Free Lab' : 'Levels';
    for (const [m, b] of this.drawerModeButtons) {
      b.classList.toggle('active', m === mode);
    }
    this.scorebug.setVisible(mode === 'levels');
    this.playerCard.setVisible(mode === 'levels');
    this.compactPlayerPill.classList.toggle('mode-hidden', mode !== 'levels');
    this.hintBtn.classList.toggle('hidden', mode !== 'levels');
    this.swipeHintBtn.classList.toggle('mode-hidden', mode !== 'levels');
    for (const row of this.labOnlyRows) {
      row.classList.toggle('hidden', mode !== 'lab');
    }
  }

  isLabDrawerOpen(): boolean {
    return !this.labDrawer.classList.contains('collapsed');
  }

  collapseLabDrawer(): void {
    this.labDrawer.classList.add('collapsed');
    this.labToggleBtn.setAttribute('aria-expanded', 'false');
    this.labToggleBtn.textContent = 'Tune ▾';
  }

  setScenarioHeader(scenario: FreeKickScenario, player: PlayerProfile, kickerKit: TeamKit): void {
    this.scorebug.setScenario(scenario);
    this.playerCard.update(player, kickerKit);
    this.compactPlayerPill.innerHTML = `
      <span class="cpp-swatch" style="background:${kickerKit.primary};border-color:${kickerKit.secondary}"></span>
      <span class="cpp-ovr">${player.ovr}</span>
      <span class="cpp-name">${player.cardName}</span>
      <span class="cpp-tag">${player.signatureTag}</span>
    `;
  }

  private lastCollectionCount = 0;

  private updateCollectionLabel(): void {
    this.collectionBtn.textContent =
      this.controlMode === 'swipe'
        ? `★ ${this.lastCollectionCount}/${SCENARIOS.length}`
        : `Collection ${this.lastCollectionCount}/${SCENARIOS.length}`;
  }

  setCollectionCount(count: number): void {
    this.lastCollectionCount = count;
    this.updateCollectionLabel();
  }

  setActiveCamera(mode: CameraMode): void {
    for (const [m, btn] of this.camButtons) {
      btn.classList.toggle('active', m === mode);
    }
    for (const [m, btn] of this.drawerCamButtons) {
      btn.classList.toggle('active', m === mode);
    }
  }

  setPowerDisplay(power: number): void {
    const pct = Math.round(power * 100);
    this.powerFill.style.width = `${pct}%`;
    this.powerVal.textContent = `${pct}%`;
    this.powerSlider.value = String(pct);
  }

  setReplayState(available: boolean, playing: boolean): void {
    this.replayBtn.disabled = !available;
    this.replayBtn.classList.toggle('active', playing);
    this.replayBtn.textContent = playing ? 'Live' : 'Replay';
    this.swipeReplayBtn.classList.toggle('hidden', !available);
    this.swipeReplayBtn.classList.toggle('active', playing);
    this.swipeReplayBtn.textContent = playing ? '■' : '▶';
    this.swipeReplayBtn.setAttribute('aria-label', playing ? 'Stop replay' : 'Replay shot');
  }

  setMuted(muted: boolean): void {
    this.muteBtn.textContent = muted ? 'Muted' : 'SFX';
    this.muteBtn.classList.toggle('muted', muted);
    this.drawerMuteBtn.textContent = muted ? 'Muted' : 'SFX';
    this.drawerMuteBtn.classList.toggle('active', !muted);
  }

  setKickEnabled(enabled: boolean): void {
    this.kickBtn.disabled = !enabled;
    this.quickRetryBtn.classList.toggle('hidden', enabled);
  }

  updateTelemetry(telemetry: ShotTelemetry | null): void {
    if (!telemetry) {
      this.telemetryChip.classList.add('hidden');
      return;
    }
    this.telemetryChip.classList.remove('hidden');
    this.outcomeBadge.textContent = telemetry.outcome;
    this.outcomeBadge.dataset.outcome = telemetry.outcome.toLowerCase();
    this.speedVal.textContent = `${telemetry.launchSpeedKmh.toFixed(0)}`;
    this.spinVal.textContent = `${Math.round(telemetry.spinRpm)}`;
    this.bendVal.textContent = `${telemetry.maxLateralBendM.toFixed(1)}m`;
    this.timeVal.textContent =
      telemetry.starDistanceM !== undefined && telemetry.starDistanceM !== null
        ? `${telemetry.starDistanceM.toFixed(2)}m ★`
        : `${telemetry.flightTimeS.toFixed(2)}s`;
  }

  getReadouts(): { windReadout: HTMLElement; densityReadout: HTMLElement } {
    return { windReadout: this.windReadout, densityReadout: this.densityReadout };
  }
}
