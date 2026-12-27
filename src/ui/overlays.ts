import { PLAYERS, getPlayerById } from '../data/players';
import {
  FreeKickScenario,
  SCENARIOS,
  getBroadcastTitle,
  getKickerTeam,
  getScoreAfterGoal,
} from '../data/scenarios';
import { SplitCameraAngle } from '../render/scene';
import { ProgressStore } from '../sim/storage';
import { buildJerseySvg, createFullFifaCard } from './playerCard';

export type CatalogTab = 'levels' | 'players' | 'collection';

export interface PostGoalSummary {
  scenario: FreeKickScenario;
  stars: 1 | 2 | 3;
  starDistanceM: number;
  similarityPct: number;
  isNewUnlock: boolean;
  isNewBest: boolean;
  hasNextLevel: boolean;
}

export interface SplitOverlayInfo {
  scenario: FreeKickScenario;
  similarityPct: number;
  starDistanceM: number;
  stars: 1 | 2 | 3;
  refSpeedKmh: number;
  refBendM: number;
  playerSpeedKmh: number;
  playerBendM: number;
  hasNextLevel: boolean;
  fromCollection: boolean;
}

export interface OverlayCallbacks {
  onSelectScenario: (scenarioId: string) => void;
  onOpenSideBySideCurrent: () => void;
  onOpenSideBySideFromCollection: (scenarioId: string) => void;
  onNextLevel: () => void;
  onRetryLevel: () => void;
  onSplitClose: () => void;
  onSplitTogglePlay: () => void;
  onSplitScrub: (ratio: number) => void;
  onSplitSpeedChange: (speed: 0.25 | 0.5 | 1.0) => void;
  onSplitCameraChange: (angle: SplitCameraAngle) => void;
}

function renderStarsText(stars: number, max = 3): string {
  let out = '';
  for (let i = 0; i < max; i++) {
    out += i < stars ? '★' : '☆';
  }
  return out;
}

export class GameOverlays {
  private readonly store: ProgressStore;
  private readonly callbacks: OverlayCallbacks;

  // Catalog native <dialog>
  private readonly catalogDialog: HTMLDialogElement;
  private readonly tabButtons: Map<CatalogTab, HTMLButtonElement> = new Map();
  private readonly catalogBody: HTMLElement;
  private readonly catalogFilterBar: HTMLElement;
  private readonly catalogProgressBadge: HTMLElement;
  private activeTab: CatalogTab = 'levels';
  private activeScenarioId: string | null = null;
  private activePlayerFilter: string | null = null;
  private activeDifficultyFilter: 0 | 1 | 2 | 3 = 0;
  private activeCollectionFilter: 'all' | 'collected' | 'locked' = 'all';

  // Post-goal celebration banner
  private readonly goalBanner: HTMLElement;

  // Side-by-side broadcast overlay
  private readonly splitOverlay: HTMLElement;
  private readonly splitCaptionTitle: HTMLElement;
  private readonly splitCaptionSub: HTMLElement;
  private readonly splitLeftTag: HTMLElement;
  private readonly splitLeftStats: HTMLElement;
  private readonly splitRightTag: HTMLElement;
  private readonly splitRightStats: HTMLElement;
  private readonly splitPlayBtn: HTMLButtonElement;
  private readonly splitScrub: HTMLInputElement;
  private readonly splitSpeedBtns: Map<number, HTMLButtonElement> = new Map();
  private readonly splitCamBtns: Map<SplitCameraAngle, HTMLButtonElement> = new Map();
  private readonly splitNextBtn: HTMLButtonElement;

  constructor(root: HTMLElement, store: ProgressStore, callbacks: OverlayCallbacks) {
    this.store = store;
    this.callbacks = callbacks;

    // 1. Native <dialog> for Levels / Players / Collection
    this.catalogDialog = document.createElement('dialog');
    this.catalogDialog.className = 'catalog-dialog';
    this.catalogDialog.addEventListener('click', (ev) => {
      if (ev.target === this.catalogDialog) {
        this.catalogDialog.close();
      }
    });
    this.catalogDialog.addEventListener('pointerdown', (ev) => ev.stopPropagation());

    const shell = document.createElement('div');
    shell.className = 'catalog-shell';

    const header = document.createElement('div');
    header.className = 'catalog-header';

    const tabs = document.createElement('div');
    tabs.className = 'segmented catalog-tabs';
    const tabDefs: [CatalogTab, string][] = [
      ['levels', 'Levels'],
      ['players', 'Players'],
      ['collection', 'Collection'],
    ];
    for (const [id, label] of tabDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        this.activeTab = id;
        if (id !== 'levels') this.activePlayerFilter = null;
        this.renderCatalog();
      });
      this.tabButtons.set(id, btn);
      tabs.appendChild(btn);
    }

    const headerRight = document.createElement('div');
    headerRight.className = 'catalog-header-right';
    this.catalogProgressBadge = document.createElement('span');
    this.catalogProgressBadge.className = 'catalog-progress-badge';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dialog-close-btn';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.addEventListener('click', () => this.catalogDialog.close());

    headerRight.append(this.catalogProgressBadge, closeBtn);
    header.append(tabs, headerRight);

    this.catalogFilterBar = document.createElement('div');
    this.catalogFilterBar.className = 'catalog-filter-bar';

    this.catalogBody = document.createElement('div');
    this.catalogBody.className = 'catalog-body';

    shell.append(header, this.catalogFilterBar, this.catalogBody);
    this.catalogDialog.appendChild(shell);
    root.appendChild(this.catalogDialog);

    // 2. Post-Goal Celebration Card
    this.goalBanner = document.createElement('div');
    this.goalBanner.className = 'goal-banner glass-panel hidden';
    this.goalBanner.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    root.appendChild(this.goalBanner);

    // 3. Side-by-Side Broadcast Overlay
    this.splitOverlay = document.createElement('div');
    this.splitOverlay.className = 'split-overlay hidden';
    this.splitOverlay.addEventListener('pointerdown', (ev) => ev.stopPropagation());

    const divider = document.createElement('div');
    divider.className = 'split-divider';

    // Top-center match broadcast caption
    const caption = document.createElement('div');
    caption.className = 'split-caption glass-panel';
    this.splitCaptionTitle = document.createElement('div');
    this.splitCaptionTitle.className = 'split-caption-title';
    this.splitCaptionSub = document.createElement('div');
    this.splitCaptionSub.className = 'split-caption-sub';
    caption.append(this.splitCaptionTitle, this.splitCaptionSub);

    // Left (Real Broadcast) TV badge + subtle scanline frame
    const leftPane = document.createElement('div');
    leftPane.className = 'split-pane split-pane-left';
    const leftBadge = document.createElement('div');
    leftBadge.className = 'split-tv-badge tv-real';
    this.splitLeftTag = document.createElement('span');
    this.splitLeftTag.className = 'split-tv-title';
    this.splitLeftStats = document.createElement('span');
    this.splitLeftStats.className = 'split-tv-stats';
    leftBadge.append(this.splitLeftTag, this.splitLeftStats);
    leftPane.appendChild(leftBadge);

    // Right (Your Shot) badge
    const rightPane = document.createElement('div');
    rightPane.className = 'split-pane split-pane-right';
    const rightBadge = document.createElement('div');
    rightBadge.className = 'split-tv-badge tv-player';
    this.splitRightTag = document.createElement('span');
    this.splitRightTag.className = 'split-tv-title';
    this.splitRightStats = document.createElement('span');
    this.splitRightStats.className = 'split-tv-stats';
    rightBadge.append(this.splitRightTag, this.splitRightStats);
    rightPane.appendChild(rightBadge);

    // Bottom playback & navigation bar
    const controls = document.createElement('div');
    controls.className = 'split-controls glass-panel';

    const scrubRow = document.createElement('div');
    scrubRow.className = 'split-scrub-row';

    this.splitPlayBtn = document.createElement('button');
    this.splitPlayBtn.type = 'button';
    this.splitPlayBtn.className = 'seg-btn active';
    this.splitPlayBtn.textContent = 'Pause';
    this.splitPlayBtn.addEventListener('click', () => callbacks.onSplitTogglePlay());

    this.splitScrub = document.createElement('input');
    this.splitScrub.type = 'range';
    this.splitScrub.min = '0';
    this.splitScrub.max = '1000';
    this.splitScrub.value = '0';
    this.splitScrub.className = 'split-scrub';
    this.splitScrub.setAttribute('aria-label', 'Replay timeline');
    this.splitScrub.addEventListener('input', () => {
      callbacks.onSplitScrub(Number(this.splitScrub.value) / 1000);
    });

    scrubRow.append(this.splitPlayBtn, this.splitScrub);

    const btnRow = document.createElement('div');
    btnRow.className = 'split-btn-row';

    // Speed toggle
    const speedGroup = document.createElement('div');
    speedGroup.className = 'segmented';
    for (const sp of [0.25, 0.5, 1.0] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn';
      b.textContent = `${sp}x`;
      b.classList.toggle('active', sp === 0.5);
      b.addEventListener('click', () => {
        this.setSplitSpeed(sp);
        callbacks.onSplitSpeedChange(sp);
      });
      this.splitSpeedBtns.set(sp, b);
      speedGroup.appendChild(b);
    }

    // Camera toggle
    const camGroup = document.createElement('div');
    camGroup.className = 'segmented';
    const camOpts: [SplitCameraAngle, string][] = [
      ['broadcast', 'TV'],
      ['behind', 'Behind'],
      ['goal', 'Goal'],
    ];
    for (const [ang, lbl] of camOpts) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn';
      b.textContent = lbl;
      b.classList.toggle('active', ang === 'broadcast');
      b.addEventListener('click', () => {
        this.setSplitCamera(ang);
        callbacks.onSplitCameraChange(ang);
      });
      this.splitCamBtns.set(ang, b);
      camGroup.appendChild(b);
    }

    // Actions
    const actions = document.createElement('div');
    actions.className = 'split-actions';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'icon-btn';
    retryBtn.textContent = 'Retry';
    retryBtn.addEventListener('click', () => callbacks.onRetryLevel());

    this.splitNextBtn = document.createElement('button');
    this.splitNextBtn.type = 'button';
    this.splitNextBtn.className = 'kick-btn';
    this.splitNextBtn.textContent = 'Next Level';
    this.splitNextBtn.addEventListener('click', () => callbacks.onNextLevel());

    const closeSplitBtn = document.createElement('button');
    closeSplitBtn.type = 'button';
    closeSplitBtn.className = 'icon-btn';
    closeSplitBtn.textContent = 'Close';
    closeSplitBtn.addEventListener('click', () => callbacks.onSplitClose());

    actions.append(retryBtn, this.splitNextBtn, closeSplitBtn);
    btnRow.append(speedGroup, camGroup, actions);
    controls.append(scrubRow, btnRow);

    this.splitOverlay.append(divider, leftPane, rightPane, caption, controls);
    root.appendChild(this.splitOverlay);
  }

  isCatalogOpen(): boolean {
    return this.catalogDialog.open;
  }

  isPostGoalBannerVisible(): boolean {
    return !this.goalBanner.classList.contains('hidden');
  }

  openCatalog(
    tab: CatalogTab,
    playerFilter: string | null = null,
    currentScenarioId: string | null = null
  ): void {
    this.activeTab = tab;
    this.activePlayerFilter = playerFilter;
    if (currentScenarioId) this.activeScenarioId = currentScenarioId;
    this.renderCatalog();
    if (!this.catalogDialog.open) {
      this.catalogDialog.showModal();
    }
  }

  closeCatalog(): void {
    if (this.catalogDialog.open) {
      this.catalogDialog.close();
    }
  }

  private renderCatalog(): void {
    for (const [id, btn] of this.tabButtons) {
      btn.classList.toggle('active', id === this.activeTab);
    }

    const collected = this.store.getCollectedCount();
    const totalStars = this.store.getTotalStars();
    this.catalogProgressBadge.textContent = `${collected}/${SCENARIOS.length} · ★ ${totalStars}`;

    this.catalogFilterBar.innerHTML = '';
    this.catalogBody.innerHTML = '';

    if (this.activeTab === 'levels') {
      this.renderLevelsTab();
    } else if (this.activeTab === 'players') {
      this.renderPlayersTab();
    } else {
      this.renderCollectionTab();
    }
  }

  private renderLevelsTab(): void {
    // Difficulty filter chips + optional active player filter chip
    const diffs: [0 | 1 | 2 | 3, string][] = [
      [0, 'All'],
      [1, '★ Easy'],
      [2, '★★ Pro'],
      [3, '★★★ Iconic'],
    ];
    for (const [d, lbl] of diffs) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'filter-pill';
      b.classList.toggle('active', this.activeDifficultyFilter === d && !this.activePlayerFilter);
      b.textContent = lbl;
      b.addEventListener('click', () => {
        this.activeDifficultyFilter = d;
        this.activePlayerFilter = null;
        this.renderCatalog();
      });
      this.catalogFilterBar.appendChild(b);
    }

    if (this.activePlayerFilter) {
      const p = getPlayerById(this.activePlayerFilter);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'filter-pill active';
      chip.textContent = `${p.name} ✕`;
      chip.addEventListener('click', () => {
        this.activePlayerFilter = null;
        this.renderCatalog();
      });
      this.catalogFilterBar.appendChild(chip);
    }

    const list = SCENARIOS.filter((s) => {
      if (this.activePlayerFilter && s.playerId !== this.activePlayerFilter) return false;
      if (this.activeDifficultyFilter !== 0 && s.difficulty !== this.activeDifficultyFilter) return false;
      return true;
    });

    const grid = document.createElement('div');
    grid.className = 'scenario-grid';

    for (const s of list) {
      const player = getPlayerById(s.playerId);
      const col = this.store.getCollected(s.id);
      const kickerKit = getKickerTeam(s);
      const oppKit = s.kickerSide === 'home' ? s.awayTeam : s.homeTeam;

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'scenario-card';
      card.classList.toggle('completed', Boolean(col));
      card.classList.toggle('current', s.id === this.activeScenarioId);
      card.addEventListener('click', () => {
        this.catalogDialog.close();
        this.callbacks.onSelectScenario(s.id);
      });

      card.innerHTML = `
        <div class="sc-top">
          <span class="sc-num">#${s.order}</span>
          <span class="sc-comp">${s.broadcastTag}</span>
          <span class="sc-dist">${s.distanceLabel}</span>
        </div>
        <div class="sc-kits">
          ${buildJerseySvg(kickerKit.primary, kickerKit.secondary, kickerKit.numberColor, kickerKit.pattern, player.jerseyNumber, 40)}
          <span class="sc-vs">vs</span>
          ${buildJerseySvg(oppKit.primary, oppKit.secondary, oppKit.numberColor, oppKit.pattern, 1, 34)}
        </div>
        <div class="sc-match">${getBroadcastTitle(s)}</div>
        <div class="sc-player">${player.name} ${s.minute}</div>
        <div class="sc-bottom">
          <span class="sc-stars ${col ? 'earned' : ''}">${renderStarsText(col ? col.bestStars : 0)}</span>
          <span class="sc-diff">${'●'.repeat(s.difficulty)}</span>
        </div>
      `;
      grid.appendChild(card);
    }

    this.catalogBody.appendChild(grid);
  }

  private renderPlayersTab(): void {
    const grid = document.createElement('div');
    grid.className = 'players-grid';

    for (const player of PLAYERS) {
      const playerLevels = SCENARIOS.filter((s) => s.playerId === player.id);
      const collectedCount = playerLevels.filter((s) => this.store.getCollected(s.id) !== null).length;
      const sampleScenario = playerLevels[0];
      const kit = sampleScenario ? getKickerTeam(sampleScenario) : null;

      const card = createFullFifaCard(player, kit, playerLevels.length, collectedCount, () => {
        if (playerLevels.length === 1) {
          this.catalogDialog.close();
          this.callbacks.onSelectScenario(playerLevels[0].id);
        } else {
          this.activeTab = 'levels';
          this.activePlayerFilter = player.id;
          this.activeDifficultyFilter = 0;
          this.renderCatalog();
        }
      });
      grid.appendChild(card);
    }

    this.catalogBody.appendChild(grid);
  }

  private renderCollectionTab(): void {
    const filters: ['all' | 'collected' | 'locked', string][] = [
      ['all', `All (${SCENARIOS.length})`],
      ['collected', `Collected (${this.store.getCollectedCount()})`],
      ['locked', `Locked (${SCENARIOS.length - this.store.getCollectedCount()})`],
    ];
    for (const [f, lbl] of filters) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'filter-pill';
      b.classList.toggle('active', this.activeCollectionFilter === f);
      b.textContent = lbl;
      b.addEventListener('click', () => {
        this.activeCollectionFilter = f;
        this.renderCatalog();
      });
      this.catalogFilterBar.appendChild(b);
    }

    const grid = document.createElement('div');
    grid.className = 'collection-grid';

    for (const s of SCENARIOS) {
      const entry = this.store.getCollected(s.id);
      if (this.activeCollectionFilter === 'collected' && !entry) continue;
      if (this.activeCollectionFilter === 'locked' && entry) continue;

      const player = getPlayerById(s.playerId);
      const card = document.createElement('div');
      card.className = `broadcast-card ${entry ? 'unlocked' : 'locked'}`;

      if (!entry) {
        card.innerHTML = `
          <div class="bc-screen bc-screen-locked">
            <span class="bc-lock-icon">🔒</span>
            <span class="bc-lock-tag">#${s.order} · ${s.broadcastTag}</span>
          </div>
          <div class="bc-caption">
            <div class="bc-match">${getBroadcastTitle(s)}</div>
            <div class="bc-scorer">${player.name} ${s.minute}</div>
          </div>
        `;
        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'bc-action-btn';
        playBtn.textContent = 'Play Level';
        playBtn.addEventListener('click', () => {
          this.catalogDialog.close();
          this.callbacks.onSelectScenario(s.id);
        });
        card.appendChild(playBtn);
      } else {
        const after = getScoreAfterGoal(s);
        const homeKit = s.homeTeam;
        const awayKit = s.awayTeam;
        card.innerHTML = `
          <div class="bc-screen" style="--c1:${homeKit.primary};--c2:${awayKit.primary}">
            <div class="bc-tv-top">
              <span class="bc-live-dot">${s.broadcastTag}</span>
              <span class="bc-stars">${renderStarsText(entry.bestStars)}</span>
            </div>
            <div class="bc-score-line">
              <span class="bc-swatch" style="background:${homeKit.primary}"></span>
              <span>${homeKit.shortName} ${after[0]} - ${after[1]} ${awayKit.shortName}</span>
              <span class="bc-swatch" style="background:${awayKit.primary}"></span>
            </div>
            <div class="bc-match-stat">${entry.bestSimilarityPct}% Match · ${entry.bestStarDistanceM.toFixed(2)}m</div>
          </div>
          <div class="bc-caption">
            <div class="bc-match">${getBroadcastTitle(s)}</div>
            <div class="bc-scorer">${player.name} ${s.minute}</div>
          </div>
        `;
        const actions = document.createElement('div');
        actions.className = 'bc-actions';

        const watchBtn = document.createElement('button');
        watchBtn.type = 'button';
        watchBtn.className = 'bc-action-btn primary';
        watchBtn.textContent = 'Side-by-Side';
        watchBtn.addEventListener('click', () => {
          this.catalogDialog.close();
          this.callbacks.onOpenSideBySideFromCollection(s.id);
        });

        const replayLevelBtn = document.createElement('button');
        replayLevelBtn.type = 'button';
        replayLevelBtn.className = 'bc-action-btn';
        replayLevelBtn.textContent = 'Play';
        replayLevelBtn.addEventListener('click', () => {
          this.catalogDialog.close();
          this.callbacks.onSelectScenario(s.id);
        });

        actions.append(watchBtn, replayLevelBtn);
        card.appendChild(actions);
      }

      grid.appendChild(card);
    }

    if (grid.childElementCount === 0) {
      const empty = document.createElement('div');
      empty.className = 'catalog-empty';
      empty.textContent =
        this.activeCollectionFilter === 'collected'
          ? 'No broadcasts collected yet'
          : 'All broadcasts collected';
      this.catalogBody.appendChild(empty);
      return;
    }

    this.catalogBody.appendChild(grid);
  }

  showPostGoalBanner(summary: PostGoalSummary): void {
    const player = getPlayerById(summary.scenario.playerId);
    const title = getBroadcastTitle(summary.scenario);
    const badge = summary.isNewUnlock
      ? '<span class="gb-unlock">Broadcast Collected</span>'
      : summary.isNewBest
        ? '<span class="gb-unlock">New Record</span>'
        : '';

    this.goalBanner.innerHTML = `
      <div class="gb-head">
        <span class="gb-stars">${renderStarsText(summary.stars)}</span>
        ${badge}
      </div>
      <div class="gb-caption">
        <div class="gb-match">${title}</div>
        <div class="gb-scorer">${player.name} ${summary.scenario.minute}</div>
      </div>
      <div class="gb-metrics">
        <span><b>${summary.similarityPct}%</b> Match</span>
        <span><b>${summary.starDistanceM.toFixed(2)}m</b> to ★</span>
      </div>
      <div class="gb-actions"></div>
    `;

    const actions = this.goalBanner.querySelector('.gb-actions')!;

    const watchBtn = document.createElement('button');
    watchBtn.type = 'button';
    watchBtn.className = 'kick-btn gb-watch-btn';
    watchBtn.textContent = 'Side-by-Side Broadcast';
    watchBtn.addEventListener('click', () => this.callbacks.onOpenSideBySideCurrent());

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'icon-btn gb-sec-btn';
    retryBtn.textContent = 'Retry';
    retryBtn.addEventListener('click', () => this.callbacks.onRetryLevel());

    actions.append(watchBtn, retryBtn);

    if (summary.hasNextLevel) {
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'icon-btn gb-next-btn';
      nextBtn.textContent = 'Next Level →';
      nextBtn.addEventListener('click', () => this.callbacks.onNextLevel());
      actions.appendChild(nextBtn);
    }

    this.goalBanner.classList.remove('hidden');
  }

  hidePostGoalBanner(): void {
    this.goalBanner.classList.add('hidden');
  }

  showSplitOverlay(info: SplitOverlayInfo): void {
    const player = getPlayerById(info.scenario.playerId);
    this.splitCaptionTitle.textContent = getBroadcastTitle(info.scenario);
    this.splitCaptionSub.textContent = `${player.name} ${info.scenario.minute}`;

    this.splitLeftTag.textContent = `● REAL BROADCAST · ${info.scenario.broadcastTag}`;
    this.splitLeftStats.textContent = `${info.refSpeedKmh.toFixed(0)} km/h · ${info.refBendM.toFixed(1)}m curl`;

    this.splitRightTag.textContent = `YOUR SHOT · ${info.similarityPct}% ${renderStarsText(info.stars)}`;
    this.splitRightStats.textContent = `${info.playerSpeedKmh.toFixed(0)} km/h · ${info.starDistanceM.toFixed(2)}m to ★`;

    this.splitNextBtn.classList.toggle('hidden', !info.hasNextLevel || info.fromCollection);
    this.splitOverlay.classList.remove('hidden');
  }

  hideSplitOverlay(): void {
    this.splitOverlay.classList.add('hidden');
  }

  setSplitPlaying(playing: boolean): void {
    this.splitPlayBtn.textContent = playing ? 'Pause' : 'Play';
    this.splitPlayBtn.classList.toggle('active', playing);
  }

  setSplitProgress(ratio: number): void {
    this.splitScrub.value = String(Math.round(Math.max(0, Math.min(1, ratio)) * 1000));
  }

  setSplitSpeed(speed: 0.25 | 0.5 | 1.0): void {
    for (const [s, b] of this.splitSpeedBtns) {
      b.classList.toggle('active', s === speed);
    }
  }

  setSplitCamera(angle: SplitCameraAngle): void {
    for (const [a, b] of this.splitCamBtns) {
      b.classList.toggle('active', a === angle);
    }
  }
}
