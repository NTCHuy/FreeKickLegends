import { PlayerProfile } from '../data/players';
import { KitPattern, TeamKit } from '../data/scenarios';

let jerseySvgSeq = 0;

/**
 * Generates a crisp inline SVG jersey graphic using the team's exact colors, pattern, and number.
 */
export function buildJerseySvg(
  primary: string,
  secondary: string,
  numberColor: string,
  pattern: KitPattern,
  squadNumber: number,
  size = 46
): string {
  const uid = `jk_${++jerseySvgSeq}`;
  let patternOverlay = '';
  if (pattern === 'stripes') {
    patternOverlay = `
      <rect x="20" y="6" width="8" height="54" fill="${secondary}" />
      <rect x="36" y="6" width="8" height="54" fill="${secondary}" />
      <rect x="52" y="6" width="8" height="54" fill="${secondary}" />
    `;
  } else if (pattern === 'hoops') {
    patternOverlay = `
      <rect x="8" y="18" width="56" height="8" fill="${secondary}" />
      <rect x="8" y="34" width="56" height="8" fill="${secondary}" />
      <rect x="8" y="50" width="56" height="8" fill="${secondary}" />
    `;
  } else if (pattern === 'shoulders') {
    patternOverlay = `
      <path d="M8 22 L20 10 L27 10 L36 16 L45 10 L52 10 L64 22 L56 30 L50 24 L22 24 L16 30 Z" fill="${secondary}" />
    `;
  }

  return `
    <svg width="${size}" height="${size}" viewBox="0 0 72 68" aria-hidden="true" class="jersey-svg">
      <defs>
        <clipPath id="${uid}">
          <path d="M22 8 L30 14 Q36 17 42 14 L50 8 L66 20 L58 32 L52 28 L52 60 L20 60 L20 28 L14 32 L6 20 Z" />
        </clipPath>
        <linearGradient id="${uid}_g" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="0.55" />
          <stop offset="50%" stop-color="#000000" stop-opacity="0" />
          <stop offset="100%" stop-color="#000000" stop-opacity="0.7" />
        </linearGradient>
      </defs>
      <g clip-path="url(#${uid})">
        <rect x="0" y="0" width="72" height="68" fill="${primary}" />
        ${patternOverlay}
        <rect x="0" y="0" width="72" height="68" fill="url(#${uid}_g)" opacity="0.22" />
      </g>
      <path d="M22 8 L30 14 Q36 17 42 14 L50 8 L66 20 L58 32 L52 28 L52 60 L20 60 L20 28 L14 32 L6 20 Z"
        fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="2" stroke-linejoin="round" />
      <text x="36" y="45" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-weight="900"
        font-size="21" fill="${numberColor}" stroke="rgba(0,0,0,0.42)" stroke-width="2.2" paint-order="stroke">
        ${squadNumber}
      </text>
    </svg>
  `;
}

/**
 * Renders a full FIFA-style player card element (used in Players Gallery).
 */
export function createFullFifaCard(
  player: PlayerProfile,
  kit: TeamKit | null,
  levelCount: number,
  collectedCount: number,
  onSelect: () => void
): HTMLElement {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = `fifa-card fifa-card-full tier-${player.tier}`;
  card.addEventListener('click', onSelect);

  const primary = kit ? kit.primary : player.accentColor;
  const secondary = kit ? kit.secondary : '#f8fafc';
  const numColor = kit ? kit.numberColor : '#ffffff';
  const pattern: KitPattern = kit ? kit.pattern : 'shoulders';

  card.innerHTML = `
    <div class="fc-top">
      <div class="fc-ovr-col">
        <span class="fc-ovr">${player.ovr}</span>
        <span class="fc-pos">${player.position}</span>
        <span class="fc-nat">${player.flag} ${player.countryCode}</span>
      </div>
      <div class="fc-kit-wrap">
        ${buildJerseySvg(primary, secondary, numColor, pattern, player.jerseyNumber, 62)}
      </div>
    </div>
    <div class="fc-name">${player.cardName}</div>
    <div class="fc-sub">${player.preferredFoot === 'left' ? 'L' : 'R'} · ${player.signatureTag}</div>
    <div class="fc-stats-grid">
      <div class="fc-stat"><b>${player.stats.fka}</b><span>FKA</span></div>
      <div class="fc-stat"><b>${player.stats.cur}</b><span>CUR</span></div>
      <div class="fc-stat"><b>${player.stats.pwr}</b><span>PWR</span></div>
      <div class="fc-stat"><b>${player.stats.dip}</b><span>DIP</span></div>
      <div class="fc-stat"><b>${player.stats.knk}</b><span>KNK</span></div>
      <div class="fc-stat"><b>${player.stats.rng}</b><span>RNG</span></div>
    </div>
    <div class="fc-footer">${collectedCount}/${levelCount} Goals</div>
  `;
  return card;
}

/**
 * Compact FIFA-style Player Name Card anchored at bottom-left during gameplay.
 */
export class HudPlayerCard {
  readonly el: HTMLButtonElement;

  constructor(parent: HTMLElement, onClick: () => void) {
    this.el = document.createElement('button');
    this.el.type = 'button';
    this.el.className = 'fifa-card fifa-card-hud tier-icon';
    this.el.setAttribute('aria-label', 'Player free-kick card');
    this.el.addEventListener('click', onClick);
    parent.appendChild(this.el);
  }

  setVisible(visible: boolean): void {
    this.el.classList.toggle('hidden', !visible);
  }

  update(player: PlayerProfile, kit: TeamKit): void {
    this.el.className = `fifa-card fifa-card-hud tier-${player.tier}`;
    this.el.innerHTML = `
      <div class="fch-upper">
        <div class="fch-rating">
          <span class="fch-ovr">${player.ovr}</span>
          <span class="fch-pos">${player.position}</span>
          <span class="fch-flag">${player.flag}</span>
        </div>
        <div class="fch-jersey">
          ${buildJerseySvg(kit.primary, kit.secondary, kit.numberColor, kit.pattern, player.jerseyNumber, 46)}
        </div>
      </div>
      <div class="fch-name">${player.cardName}</div>
      <div class="fch-meta">
        <span>${kit.shortName}</span>
        <span>${player.preferredFoot === 'left' ? 'LEFT' : 'RIGHT'}</span>
        <span>${player.signatureTag}</span>
      </div>
      <div class="fch-stats">
        <span><b>${player.stats.fka}</b> FKA</span>
        <span><b>${player.stats.cur}</b> CUR</span>
        <span><b>${player.stats.pwr}</b> PWR</span>
      </div>
    `;
  }
}
