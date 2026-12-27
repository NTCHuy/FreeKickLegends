import { FOOT_SURFACES, FootSurfaceId } from '../physics/constants';
import { clamp } from '../physics/vec3';

export interface ContactWidgetState {
  strikeOffset: { x: number; y: number };
  brush: { x: number; y: number };
  footSurface: FootSurfaceId;
}

export interface ContactWidgetCallbacks {
  onChange: (state: ContactWidgetState) => void;
}

/**
 * Interactive bottom-right ball contact widget:
 * - Drag red marker to set strike point r on back face of ball
 * - Drag cyan arrowhead to set foot swing/brush vector
 * - Toggle foot contact surface (Laces / Instep / Outside)
 * - Double-click canvas to snap to dead-center flat strike (knuckleball)
 */
export class ContactWidget {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly rpmBadge: HTMLElement;
  private readonly surfaceButtons: Map<FootSurfaceId, HTMLButtonElement> = new Map();
  private readonly callbacks: ContactWidgetCallbacks;

  private state: ContactWidgetState;
  private dragMode: 'none' | 'strike' | 'brush' = 'none';
  private hoverTarget: 'none' | 'strike' | 'brush' = 'none';
  private predictedRpm = 0;
  private spinTag = 'Flat';

  private readonly size = 156;
  private readonly cx = 78;
  private readonly cy = 78;
  private readonly radius = 56;
  private readonly brushPxScale = 44;

  constructor(
    container: HTMLElement,
    initial: ContactWidgetState,
    callbacks: ContactWidgetCallbacks
  ) {
    this.state = {
      strikeOffset: { ...initial.strikeOffset },
      brush: { ...initial.brush },
      footSurface: initial.footSurface,
    };
    this.callbacks = callbacks;

    container.innerHTML = '';
    container.className = 'contact-widget glass-panel';

    // Top row: concise title + live predicted spin readout
    const header = document.createElement('div');
    header.className = 'cw-header';

    const title = document.createElement('span');
    title.className = 'cw-title';
    title.textContent = 'Contact';

    this.rpmBadge = document.createElement('span');
    this.rpmBadge.className = 'cw-rpm';
    this.rpmBadge.textContent = '0 RPM';

    header.append(title, this.rpmBadge);

    // Interactive ball face canvas
    this.canvas = document.createElement('canvas');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = this.size * dpr;
    this.canvas.height = this.size * dpr;
    this.canvas.style.width = `${this.size}px`;
    this.canvas.style.height = `${this.size}px`;
    this.canvas.className = 'cw-canvas';
    this.canvas.setAttribute('aria-label', 'Ball strike point and foot brush selector');

    this.ctx = this.canvas.getContext('2d')!;
    this.ctx.scale(dpr, dpr);

    // Foot surface segmented control
    const surfBar = document.createElement('div');
    surfBar.className = 'segmented cw-surfaces';
    surfBar.setAttribute('role', 'group');
    surfBar.setAttribute('aria-label', 'Foot surface');

    const surfaces: FootSurfaceId[] = ['laces', 'instep', 'outside'];
    for (const id of surfaces) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn';
      btn.textContent = FOOT_SURFACES[id].label;
      btn.addEventListener('click', () => {
        this.state.footSurface = id;
        this.updateSurfaceButtons();
        this.emit();
      });
      this.surfaceButtons.set(id, btn);
      surfBar.appendChild(btn);
    }

    container.append(header, this.canvas, surfBar);
    this.updateSurfaceButtons();
    this.bindPointerEvents();
    this.draw();
  }

  setState(next: Partial<ContactWidgetState>): void {
    if (next.strikeOffset) this.state.strikeOffset = { ...next.strikeOffset };
    if (next.brush) this.state.brush = { ...next.brush };
    if (next.footSurface) this.state.footSurface = next.footSurface;
    this.updateSurfaceButtons();
    this.draw();
  }

  setSpinPreview(rpm: number, tag: string): void {
    this.predictedRpm = Math.round(rpm);
    this.spinTag = tag;
    this.rpmBadge.textContent = `${this.predictedRpm} RPM · ${this.spinTag}`;
  }

  private updateSurfaceButtons(): void {
    for (const [id, btn] of this.surfaceButtons) {
      btn.classList.toggle('active', id === this.state.footSurface);
      btn.setAttribute('aria-pressed', String(id === this.state.footSurface));
    }
  }

  private emit(): void {
    this.draw();
    this.callbacks.onChange({
      strikeOffset: { ...this.state.strikeOffset },
      brush: { ...this.state.brush },
      footSurface: this.state.footSurface,
    });
  }

  private getCanvasCoords(ev: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: ((ev.clientX - rect.left) / rect.width) * this.size,
      y: ((ev.clientY - rect.top) / rect.height) * this.size,
    };
  }

  private getStrikePixel(): { x: number; y: number } {
    return {
      x: this.cx + this.state.strikeOffset.x * this.radius,
      y: this.cy - this.state.strikeOffset.y * this.radius,
    };
  }

  private getBrushTipPixel(): { x: number; y: number } {
    const sp = this.getStrikePixel();
    return {
      x: sp.x + this.state.brush.x * this.brushPxScale,
      y: sp.y - this.state.brush.y * this.brushPxScale,
    };
  }

  private hitTestHandle(pt: { x: number; y: number }, shiftKey: boolean, isTouch = false): 'strike' | 'brush' {
    if (shiftKey) return 'brush';
    const sp = this.getStrikePixel();
    const tip = this.getBrushTipPixel();
    const dStrike = Math.hypot(pt.x - sp.x, pt.y - sp.y);
    const dTip = Math.hypot(pt.x - tip.x, pt.y - tip.y);
    const brushMag = Math.hypot(this.state.brush.x, this.state.brush.y);
    const strikeR = isTouch ? 13 : 9;
    const tipR = isTouch ? 24 : 18;
    const ringR = isTouch ? 26 : 19;

    // Clicking directly on the crimson strike dot ALWAYS moves the strike point
    if (dStrike <= strikeR) {
      return 'strike';
    }
    // Dragging the cyan arrowhead tip (when brush > 0) or outer cyan ring (when brush ~ 0) sets the brush vector
    if (brushMag > 0.12 && dTip <= tipR && dTip < dStrike + 6) {
      return 'brush';
    }
    if (brushMag <= 0.12 && dStrike <= ringR) {
      return 'brush';
    }
    return 'strike';
  }

  private bindPointerEvents(): void {
    this.canvas.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      this.canvas.setPointerCapture(ev.pointerId);
      const pt = this.getCanvasCoords(ev);
      this.dragMode = this.hitTestHandle(pt, ev.shiftKey, ev.pointerType === 'touch');
      if (this.dragMode === 'brush') {
        this.updateBrushFromPointer(pt);
      } else {
        this.updateStrikeFromPointer(pt);
      }
    });

    this.canvas.addEventListener('pointermove', (ev) => {
      const pt = this.getCanvasCoords(ev);
      if (this.dragMode === 'none') {
        const sp = this.getStrikePixel();
        const tip = this.getBrushTipPixel();
        const dStrike = Math.hypot(pt.x - sp.x, pt.y - sp.y);
        const dTip = Math.hypot(pt.x - tip.x, pt.y - tip.y);
        const brushMag = Math.hypot(this.state.brush.x, this.state.brush.y);
        let nextHover: 'none' | 'strike' | 'brush' = 'none';
        if (dStrike <= 9) nextHover = 'strike';
        else if ((brushMag > 0.12 && dTip <= 18) || (brushMag <= 0.12 && dStrike <= 19)) {
          nextHover = 'brush';
        }
        if (nextHover !== this.hoverTarget) {
          this.hoverTarget = nextHover;
          this.draw();
        }
        return;
      }
      ev.stopPropagation();
      if (this.dragMode === 'strike') {
        this.updateStrikeFromPointer(pt);
      } else {
        this.updateBrushFromPointer(pt);
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      if (this.hoverTarget !== 'none') {
        this.hoverTarget = 'none';
        this.draw();
      }
    });

    const endDrag = (ev: PointerEvent) => {
      if (this.dragMode !== 'none') {
        ev.stopPropagation();
        this.dragMode = 'none';
        this.draw();
      }
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);

    // Double-click resets to dead-center flat strike (pure knuckleball setup)
    this.canvas.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      this.state.strikeOffset = { x: 0, y: 0 };
      this.state.brush = { x: 0, y: 0 };
      this.emit();
    });
  }

  private updateStrikeFromPointer(pt: { x: number; y: number }): void {
    let nx = (pt.x - this.cx) / this.radius;
    let ny = -(pt.y - this.cy) / this.radius;
    const mag = Math.hypot(nx, ny);
    const maxR = 0.72;
    if (mag > maxR) {
      nx = (nx / mag) * maxR;
      ny = (ny / mag) * maxR;
    }
    this.state.strikeOffset = { x: nx, y: ny };
    this.emit();
  }

  private updateBrushFromPointer(pt: { x: number; y: number }): void {
    const sp = this.getStrikePixel();
    let bx = (pt.x - sp.x) / this.brushPxScale;
    let by = -(pt.y - sp.y) / this.brushPxScale;
    const mag = Math.hypot(bx, by);
    if (mag < 0.08) {
      bx = 0;
      by = 0;
    } else if (mag > 1.15) {
      bx = (bx / mag) * 1.15;
      by = (by / mag) * 1.15;
    }
    this.state.brush = {
      x: clamp(bx, -1.15, 1.15),
      y: clamp(by, -1.15, 1.15),
    };
    this.emit();
  }

  private draw(): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.size, this.size);

    // Ball sphere shading
    const grad = ctx.createRadialGradient(
      this.cx - 16,
      this.cy - 18,
      8,
      this.cx,
      this.cy,
      this.radius
    );
    grad.addColorStop(0, '#f8fafc');
    grad.addColorStop(0.75, '#cbd5e1');
    grad.addColorStop(1, '#64748b');

    ctx.save();
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, this.radius, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.clip();

    // Subtle classic pentagon motif on back face
    ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
    ctx.beginPath();
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 5;
      const px = this.cx + Math.cos(a) * 18;
      const py = this.cy + Math.sin(a) * 18;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();

    // Crosshair reference lines
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(this.cx - this.radius, this.cy);
    ctx.lineTo(this.cx + this.radius, this.cy);
    ctx.moveTo(this.cx, this.cy - this.radius);
    ctx.lineTo(this.cx, this.cy + this.radius);
    ctx.stroke();

    // Active strike-zone ring (0.72R)
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.25)';
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, this.radius * 0.72, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // Crisp rim
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, this.radius, 0, Math.PI * 2);
    ctx.stroke();

    // Strike point & brush vector
    const sp = this.getStrikePixel();
    const tip = this.getBrushTipPixel();
    const brushMag = Math.hypot(this.state.brush.x, this.state.brush.y);

    if (brushMag > 0.05) {
      const angle = Math.atan2(tip.y - sp.y, tip.x - sp.x);
      // Arrow shaft
      ctx.strokeStyle = '#06b6d4';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(sp.x, sp.y);
      ctx.lineTo(tip.x, tip.y);
      ctx.stroke();

      // Arrowhead handle
      const headLen = 10;
      ctx.fillStyle = '#22d3ee';
      ctx.beginPath();
      ctx.moveTo(tip.x, tip.y);
      ctx.lineTo(
        tip.x - headLen * Math.cos(angle - 0.5),
        tip.y - headLen * Math.sin(angle - 0.5)
      );
      ctx.lineTo(
        tip.x - headLen * Math.cos(angle + 0.5),
        tip.y - headLen * Math.sin(angle + 0.5)
      );
      ctx.closePath();
      ctx.fill();

      // Grab halo on tip
      const brushHot = this.dragMode === 'brush' || this.hoverTarget === 'brush';
      ctx.strokeStyle = brushHot ? 'rgba(34, 211, 238, 0.9)' : 'rgba(34, 211, 238, 0.45)';
      ctx.lineWidth = brushHot ? 2.2 : 1.5;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, brushHot ? 8.5 : 7, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      // Outer cyan ring around strike point for pulling out brush vector (center red dot stays strike drag)
      const brushHot = this.dragMode === 'brush' || this.hoverTarget === 'brush';
      ctx.strokeStyle = brushHot ? 'rgba(34, 211, 238, 0.92)' : 'rgba(34, 211, 238, 0.55)';
      ctx.lineWidth = brushHot ? 2.4 : 1.6;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 13.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Strike point marker (crimson)
    const strikeHot = this.dragMode === 'strike' || this.hoverTarget === 'strike';
    ctx.fillStyle = '#f43f5e';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = strikeHot ? 2.5 : 2;
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, strikeHot ? 6.5 : 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
}
