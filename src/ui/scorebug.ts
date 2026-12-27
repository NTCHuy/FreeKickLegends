import { FreeKickScenario, getScoreAfterGoal } from '../data/scenarios';

/**
 * Authentic TV Broadcast Scorebug anchored at top-center.
 * Displays team color bars, 3-letter codes, live scoreline, minute clock, competition & distance.
 */
export class BroadcastScorebug {
  readonly el: HTMLElement;

  private readonly compTag: HTMLElement;
  private readonly distTag: HTMLElement;
  private readonly homeStripe: HTMLElement;
  private readonly homeCode: HTMLElement;
  private readonly homeScoreEl: HTMLElement;
  private readonly awayScoreEl: HTMLElement;
  private readonly awayCode: HTMLElement;
  private readonly awayStripe: HTMLElement;
  private readonly clockEl: HTMLElement;
  private readonly goalFlash: HTMLElement;

  private scenario: FreeKickScenario | null = null;

  constructor(parent: HTMLElement) {
    this.el = document.createElement('div');
    this.el.className = 'scorebug-wrap';

    const bar = document.createElement('div');
    bar.className = 'scorebug glass-panel';

    // Competition + Distance pill row
    const meta = document.createElement('div');
    meta.className = 'sb-meta';
    this.compTag = document.createElement('span');
    this.compTag.className = 'sb-comp';
    this.distTag = document.createElement('span');
    this.distTag.className = 'sb-dist';
    meta.append(this.compTag, this.distTag);

    // Main TV score row
    const row = document.createElement('div');
    row.className = 'sb-row';

    this.homeStripe = document.createElement('span');
    this.homeStripe.className = 'sb-stripe';

    this.homeCode = document.createElement('span');
    this.homeCode.className = 'sb-team';

    const scoreBox = document.createElement('div');
    scoreBox.className = 'sb-score-box';
    this.homeScoreEl = document.createElement('span');
    this.homeScoreEl.className = 'sb-score';
    const dash = document.createElement('span');
    dash.className = 'sb-dash';
    dash.textContent = '–';
    this.awayScoreEl = document.createElement('span');
    this.awayScoreEl.className = 'sb-score';
    scoreBox.append(this.homeScoreEl, dash, this.awayScoreEl);

    this.awayCode = document.createElement('span');
    this.awayCode.className = 'sb-team';

    this.awayStripe = document.createElement('span');
    this.awayStripe.className = 'sb-stripe';

    this.clockEl = document.createElement('span');
    this.clockEl.className = 'sb-clock';

    row.append(
      this.homeStripe,
      this.homeCode,
      scoreBox,
      this.awayCode,
      this.awayStripe,
      this.clockEl
    );

    this.goalFlash = document.createElement('div');
    this.goalFlash.className = 'sb-goal-flash hidden';
    this.goalFlash.textContent = 'GOAL!';

    bar.append(meta, row, this.goalFlash);
    this.el.appendChild(bar);
    parent.appendChild(this.el);
  }

  setVisible(visible: boolean): void {
    this.el.classList.toggle('hidden', !visible);
  }

  setScenario(scenario: FreeKickScenario): void {
    this.scenario = scenario;
    this.compTag.textContent = `${scenario.competition} · ${scenario.year}`;
    this.distTag.textContent = scenario.distanceLabel;

    this.homeStripe.style.background = `linear-gradient(180deg, ${scenario.homeTeam.primary} 60%, ${scenario.homeTeam.secondary} 100%)`;
    this.homeCode.textContent = scenario.homeTeam.shortName;
    this.homeCode.classList.toggle('kicker-team', scenario.kickerSide === 'home');

    this.awayStripe.style.background = `linear-gradient(180deg, ${scenario.awayTeam.primary} 60%, ${scenario.awayTeam.secondary} 100%)`;
    this.awayCode.textContent = scenario.awayTeam.shortName;
    this.awayCode.classList.toggle('kicker-team', scenario.kickerSide === 'away');

    this.homeScoreEl.textContent = String(scenario.scoreBefore[0]);
    this.awayScoreEl.textContent = String(scenario.scoreBefore[1]);
    this.clockEl.textContent = scenario.minute;

    this.goalFlash.classList.add('hidden');
    this.el.classList.remove('goal-scored');
  }

  triggerGoal(): void {
    if (!this.scenario) return;
    const after = getScoreAfterGoal(this.scenario);
    this.homeScoreEl.textContent = String(after[0]);
    this.awayScoreEl.textContent = String(after[1]);
    this.goalFlash.classList.remove('hidden');
    this.el.classList.add('goal-scored');
  }

  resetGoalState(): void {
    if (!this.scenario) return;
    this.homeScoreEl.textContent = String(this.scenario.scoreBefore[0]);
    this.awayScoreEl.textContent = String(this.scenario.scoreBefore[1]);
    this.goalFlash.classList.add('hidden');
    this.el.classList.remove('goal-scored');
  }
}
