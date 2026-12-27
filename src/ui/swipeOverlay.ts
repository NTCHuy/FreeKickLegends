import { SwipeAnalysis, SwipePoint, SwipeShotStyle } from '../sim/swipeKick';
import { clamp } from '../physics/vec3';

interface Point2D {
  x: number;
  y: number;
}

/**
 * Retina 2D Canvas overlay for Swipe-to-Kick mode:
 * - Glowing tapered curved trail under the player's finger
 * - Minimalist live shot-style/power pill offset above the swipe tip
 * - Subtle idle chevron over the ball before the first shot (zero clutter)
 * - Animated golden Ghost Guide curve when tapping the ★ guide button
 */
export class SwipeOverlay {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private width = 1;
  private height = 1;
  private dpr = 1;

  private activePoints: SwipePoint[] = [];
  private activeAnalysis: SwipeAnalysis | null = null;
  private activeNearStar = false;
  private isSwiping = false;

  // Brief fade-out trail after releasing a kick (juicy follow-through!)
  private releaseTrail: Point2D[] = [];
  private releaseColor = '#38bdf8';
  private releaseFade = 0;

  // Animated golden Ghost Curve Hint (from ★ Guide button)
  private ghostPoints: Point2D[] = [];
  private ghostTimer = 0;
  private ghostDuration = 3.2;

  // Subtle idle chevron above the ball before first swipe
  private showIdleHint = true;
  private idleBallPos: Point2D | null = null;
  private animTime = 0;

  // Subtle brief outcome callout flash (non-blocking, fades automatically)
  private flashText = '';
  private flashColor = '#f8fafc';
  private flashTimer = 0;
  private flashDuration = 1.05;

  private enabled = false;

  constructor(root: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'swipe-canvas hidden';
    this.canvas.setAttribute('aria-hidden', 'true');
    root.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.resize(window.innerWidth, window.innerHeight);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.canvas.classList.toggle('hidden', !enabled);
    if (!enabled) {
      this.clearActiveSwipe();
      this.ghostPoints = [];
      this.ghostTimer = 0;
    }
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
  }

  setIdleHintVisible(visible: boolean): void {
    this.showIdleHint = visible;
  }

  setBallScreenPos(pos: Point2D | null): void {
    this.idleBallPos = pos;
  }

  updateSwipe(points: SwipePoint[], analysis: SwipeAnalysis | null, nearStar = false): void {
    this.isSwiping = points.length > 0;
    this.activePoints = points;
    this.activeAnalysis = analysis;
    this.activeNearStar = Boolean(nearStar && analysis && analysis.valid);
    if (this.isSwiping) {
      this.showIdleHint = false;
      this.flashTimer = 0;
    }
  }

  commitSwipeVisual(points: SwipePoint[], style: SwipeShotStyle, power: number): void {
    this.releaseTrail = points.map((p) => ({ x: p.x, y: p.y }));
    this.releaseColor = this.pickTrailColor(style, power);
    this.releaseFade = 1.0;
    this.isSwiping = false;
    this.activePoints = [];
    this.activeAnalysis = null;
    this.activeNearStar = false;
    this.ghostPoints = [];
    this.ghostTimer = 0;
  }

  clearActiveSwipe(): void {
    this.isSwiping = false;
    this.activePoints = [];
    this.activeAnalysis = null;
    this.activeNearStar = false;
  }

  showGhostCurve(points: Point2D[], duration = 3.4): void {
    this.ghostPoints = points;
    this.ghostDuration = duration;
    this.ghostTimer = duration;
  }

  clearGhostCurve(): void {
    this.ghostPoints = [];
    this.ghostTimer = 0;
  }

  showOutcomeFlash(label: string, color: string): void {
    this.flashText = label;
    this.flashColor = color;
    this.flashTimer = this.flashDuration;
  }

  private pickTrailColor(style: SwipeShotStyle, power: number): string {
    if (style === 'KNUCKLE') return '#f97316';
    if (style === 'LOW') return '#34d399';
    if (power >= 0.88) return '#facc15';
    if (power >= 0.72) return '#22d3ee';
    return '#38bdf8';
  }

  private pickStyleLabel(style: SwipeShotStyle): string {
    switch (style) {
      case 'KNUCKLE':
        return '⚡ KNUCKLE';
      case 'CURL L':
        return '↶ CURL';
      case 'CURL R':
        return '↷ CURL';
      case 'LOW':
        return 'LOW';
      default:
        return 'DIP';
    }
  }

  render(dt: number, canSwipeNow: boolean): void {
    if (!this.enabled) return;

    this.animTime += dt;
    if (this.releaseFade > 0) {
      this.releaseFade = Math.max(0, this.releaseFade - dt * 2.8);
    }
    if (this.ghostTimer > 0) {
      this.ghostTimer = Math.max(0, this.ghostTimer - dt);
    }
    if (this.flashTimer > 0) {
      this.flashTimer = Math.max(0, this.flashTimer - dt);
    }

    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    // 1. Subtle idle affordance above the ball (only before player's first swipe)
    if (this.showIdleHint && canSwipeNow && !this.isSwiping && this.idleBallPos && this.ghostTimer <= 0) {
      this.drawIdleChevron(ctx, this.idleBallPos);
    }

    // 2. Animated Golden Ghost Guide Curve (from ★ button)
    if (this.ghostTimer > 0 && this.ghostPoints.length >= 2) {
      const fadeOut = clamp(this.ghostTimer / 0.6, 0, 1);
      const dimWhileTracing = this.isSwiping ? 0.36 : 0.92;
      this.drawGhostCurve(ctx, this.ghostPoints, fadeOut * dimWhileTracing);
    }

    // 3. Fading release follow-through trail
    if (this.releaseFade > 0.01 && this.releaseTrail.length >= 2) {
      this.drawRibbon(ctx, this.releaseTrail, this.releaseColor, this.releaseFade * 0.65, false);
    }

    // 4. Active live swipe ribbon + minimalist tip pill
    if (this.isSwiping && this.activePoints.length >= 2) {
      const a = this.activeAnalysis;
      const valid = Boolean(a && a.valid);
      const color = valid && a ? this.pickTrailColor(a.shotStyle, a.power) : '#94a3b8';
      this.drawRibbon(ctx, this.activePoints, color, valid ? 0.96 : 0.45, !valid);
      this.drawTipBadge(ctx, this.activePoints[this.activePoints.length - 1], a);
    }

    // 5. Brief non-blocking outcome callout (WALL / SAVED / POST / MISS)
    if (this.flashTimer > 0.01 && this.flashText) {
      this.drawOutcomeFlash(ctx);
    }
  }

  private drawIdleChevron(ctx: CanvasRenderingContext2D, ball: Point2D): void {
    const cycle = (this.animTime * 1.15) % 1;
    const lift = cycle * 44;
    const alpha = Math.sin(cycle * Math.PI) * 0.62;

    ctx.save();
    ctx.strokeStyle = `rgba(248, 250, 252, ${alpha.toFixed(3)})`;
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const cx = ball.x;
    const baseY = ball.y - 26 - lift;

    for (let i = 0; i < 2; i++) {
      const y = baseY - i * 11;
      const a2 = alpha * (i === 0 ? 1 : 0.55);
      ctx.strokeStyle = `rgba(56, 189, 248, ${a2.toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(cx - 10, y + 6);
      ctx.lineTo(cx, y);
      ctx.lineTo(cx + 10, y + 6);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawGhostCurve(ctx: CanvasRenderingContext2D, pts: Point2D[], alpha: number): void {
    const elapsed = this.ghostDuration - this.ghostTimer;
    const revealFrac = clamp(elapsed / 0.55, 0.08, 1);
    const maxIdx = Math.max(2, Math.floor(pts.length * revealFrac));

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Soft golden glow under-stroke
    ctx.strokeStyle = `rgba(250, 204, 21, ${(alpha * 0.30).toFixed(3)})`;
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < maxIdx; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.stroke();

    // Animated marching golden dashes
    ctx.strokeStyle = `rgba(254, 240, 138, ${(alpha * 0.95).toFixed(3)})`;
    ctx.lineWidth = 3.2;
    ctx.setLineDash([9, 8]);
    ctx.lineDashOffset = -this.animTime * 48;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < maxIdx; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Moving golden bead gliding along the guide path
    const beadT = (this.animTime * 0.95) % 1;
    const beadIdx = Math.min(pts.length - 1, Math.floor(beadT * (pts.length - 1)));
    const bp = pts[beadIdx];
    ctx.fillStyle = `rgba(254, 240, 138, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(bp.x, bp.y, 5.5, 0, Math.PI * 2);
    ctx.fill();

    // Arrowhead at end of guide
    if (maxIdx >= 3) {
      const tip = pts[maxIdx - 1];
      const prev = pts[maxIdx - 2];
      const angle = Math.atan2(tip.y - prev.y, tip.x - prev.x);
      ctx.fillStyle = `rgba(250, 204, 21, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(tip.x + Math.cos(angle) * 5, tip.y + Math.sin(angle) * 5);
      ctx.lineTo(tip.x - Math.cos(angle - 0.55) * 12, tip.y - Math.sin(angle - 0.55) * 12);
      ctx.lineTo(tip.x - Math.cos(angle + 0.55) * 12, tip.y - Math.sin(angle + 0.55) * 12);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }

  private drawRibbon(
    ctx: CanvasRenderingContext2D,
    pts: Point2D[],
    color: string,
    alpha: number,
    dashed: boolean
  ): void {
    const n = pts.length;
    if (n < 2) return;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const traceSmoothPath = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < n - 1; i++) {
        const midX = (pts[i].x + pts[i + 1].x) * 0.5;
        const midY = (pts[i].y + pts[i + 1].y) * 0.5;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
      }
      ctx.lineTo(pts[n - 1].x, pts[n - 1].y);
    };

    // Start anchor halo
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha * 0.35;
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, 7, 0, Math.PI * 2);
    ctx.fill();

    // Outer luminous glow
    ctx.globalAlpha = alpha * 0.28;
    ctx.strokeStyle = color;
    ctx.lineWidth = dashed ? 8 : 13;
    if (dashed) ctx.setLineDash([6, 6]);
    traceSmoothPath();
    ctx.stroke();

    // Crisp inner core
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = dashed ? 3 : 4.5;
    traceSmoothPath();
    ctx.stroke();

    // Bright white highlight thread when valid
    if (!dashed) {
      ctx.globalAlpha = alpha * 0.72;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.6;
      traceSmoothPath();
      ctx.stroke();
    }

    ctx.setLineDash([]);

    // Directional arrowhead at tip
    const tip = pts[n - 1];
    let backIdx = Math.max(0, n - 4);
    while (backIdx > 0 && Math.hypot(tip.x - pts[backIdx].x, tip.y - pts[backIdx].y) < 10) {
      backIdx--;
    }
    const prev = pts[backIdx];
    const segLen = Math.hypot(tip.x - prev.x, tip.y - prev.y);
    if (segLen > 4) {
      const angle = Math.atan2(tip.y - prev.y, tip.x - prev.x);
      const headLen = dashed ? 10 : 14;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = dashed ? '#94a3b8' : '#ffffff';
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(tip.x + Math.cos(angle) * 4, tip.y + Math.sin(angle) * 4);
      ctx.lineTo(tip.x - Math.cos(angle - 0.52) * headLen, tip.y - Math.sin(angle - 0.52) * headLen);
      ctx.lineTo(tip.x - Math.cos(angle + 0.52) * headLen, tip.y - Math.sin(angle + 0.52) * headLen);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawTipBadge(
    ctx: CanvasRenderingContext2D,
    tip: Point2D,
    analysis: SwipeAnalysis | null
  ): void {
    const starPrefix = this.activeNearStar ? '★ ' : '';
    const label =
      analysis && analysis.valid
        ? `${starPrefix}${this.pickStyleLabel(analysis.shotStyle)}  ${Math.round(analysis.power * 100)}%`
        : analysis && analysis.cancelled
          ? '✕ Cancel'
          : '';

    if (!label) return;

    ctx.save();
    ctx.font = '700 11px Inter, -apple-system, sans-serif';
    const textW = ctx.measureText(label).width;
    const padX = 9;
    const pillW = textW + padX * 2;
    const pillH = 24;

    // Position cleanly above the fingertip so thumb never obscures it
    const cx = clamp(tip.x, pillW * 0.5 + 12, this.width - pillW * 0.5 - 12);
    const cy = clamp(tip.y - 34, 58, this.height - 28);
    const rx = cx - pillW * 0.5;
    const ry = cy - pillH * 0.5;

    ctx.fillStyle = this.activeNearStar ? 'rgba(30, 24, 6, 0.90)' : 'rgba(10, 18, 34, 0.84)';
    ctx.strokeStyle =
      analysis && analysis.valid
        ? this.activeNearStar
          ? '#facc15'
          : this.pickTrailColor(analysis.shotStyle, analysis.power)
        : 'rgba(148, 163, 184, 0.45)';
    ctx.lineWidth = this.activeNearStar ? 1.8 : 1.4;

    this.roundRect(ctx, rx, ry, pillW, pillH, 999);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle =
      analysis && analysis.valid ? (this.activeNearStar ? '#fef08a' : '#f8fafc') : '#94a3b8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx, cy + 0.5);
    ctx.restore();
  }

  private drawOutcomeFlash(ctx: CanvasRenderingContext2D): void {
    const t = 1 - this.flashTimer / this.flashDuration; // 0 -> 1
    const alpha = t < 0.14 ? t / 0.14 : t > 0.65 ? (1 - t) / 0.35 : 1;
    const rise = t * 14;
    const scale = t < 0.15 ? 0.88 + (t / 0.15) * 0.12 : 1;

    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.translate(this.width * 0.5, this.height * 0.34 - rise);
    ctx.scale(scale, scale);

    ctx.font = '900 22px Inter, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = 'rgba(2, 6, 23, 0.78)';
    ctx.lineWidth = 5;
    ctx.strokeText(this.flashText, 0, 0);
    ctx.fillStyle = this.flashColor;
    ctx.fillText(this.flashText, 0, 0);
    ctx.restore();
  }

  private roundRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ): void {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }
}
