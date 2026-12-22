// Prosty panel UI w 3D (canvas jako tekstura), obsługiwany promieniem kontrolera lub dłoni.
import * as THREE from 'three';

const PX_W = 1024;
const PAD = 28;
const ROW_H = 92;
const GAP = 14;
const LINE_H = 40;

export class Panel3D {
  constructor({ width = 0.36 } = {}) {
    this.widthM = width;
    this.canvas = document.createElement('canvas');
    this.canvas.width = PX_W;
    this.canvas.height = 600;
    this.ctx = this.canvas.getContext('2d');
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    // panel zawsze na wierzchu (bez testu głębi), rysowany po etykietach
    this.material = new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
    // zaczepiony górną krawędzią: zmiana wysokości strony nie przesuwa zakładek i przycisków
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).translate(0, -0.5, 0), this.material);
    this.mesh.renderOrder = 100;
    this.mesh.userData.isPanel = true;
    this.page = { title: '', lines: [], rows: [] };
    this.buttons = [];
    this.hoverId = null;
    this.onAction = null;
  }

  /** `top` — rząd zakładek nad tytułem (stałe miejsce), `notice` — krótki komunikat na dole. page = { top?, notice?, title, lines: [string], rows: [[{ id, label, style?: 'primary'|'danger'|'active'|'muted', disabled? }]] } */
  setPage(page) {
    const key = JSON.stringify(page, (k, v) => (k === 'image' && v ? v.length : v));
    if (key === this.pageKey) return; // bez zmian: nie rysuj i nie wysyłaj tekstury do GPU
    this.pageKey = key;
    this.page = page;
    this.layout();
    this.draw();
  }

  layout() {
    const ctx = this.ctx;
    const lines = [];
    ctx.font = '30px system-ui, sans-serif';
    for (const l of this.page.lines || []) lines.push(...this.wrap(l, PX_W - PAD * 2));
    this.wrapped = lines;
    const top = this.page.top || [];
    this.topH = top.length ? ROW_H + GAP * 2 : 0;
    this.noticeLines = this.page.notice ? this.wrap(this.page.notice, PX_W - PAD * 2 - 32) : [];
    let y = PAD + this.topH + (this.page.title ? 56 : 0) + lines.length * LINE_H + (lines.length ? GAP : 0);
    // miniatura zdjęcia (page.image = data URL)
    this.imgBox = null;
    if (this.page.image) {
      if (!this._img || this._img.src !== this.page.image) {
        const el = new Image();
        el.onload = () => { if (this.page.image === el.src) { this.layout(); this.draw(); } };
        el.src = this.page.image;
        this._img = el;
      }
      if (this._img.complete && this._img.naturalWidth) {
        const iw = this._img.naturalWidth, ih = this._img.naturalHeight;
        const maxW = PX_W - PAD * 2, maxH = 320;
        const k = Math.min(maxW / iw, maxH / ih);
        this.imgBox = { x: PAD + (maxW - iw * k) / 2, y, w: iw * k, h: ih * k };
        y += ih * k + GAP;
      }
    }
    this.buttons = [];
    const addRow = (row, ry) => {
      const n = row.length;
      const w = (PX_W - PAD * 2 - GAP * (n - 1)) / n;
      row.forEach((b, i) => this.buttons.push({ ...b, x: PAD + i * (w + GAP), y: ry, w, h: ROW_H }));
    };
    if (top.length) addRow(top, PAD);
    for (const row of this.page.rows || []) { addRow(row, y); y += ROW_H + GAP; }
    this.noticeY = y;
    if (this.noticeLines.length) y += this.noticeLines.length * LINE_H + 24 + GAP;
    const h = Math.max(160, Math.ceil(y + PAD - GAP));
    if (this.canvas.height !== h) {
      this.canvas.height = h;
      this.texture.dispose();
      this.texture = new THREE.CanvasTexture(this.canvas);
      this.texture.colorSpace = THREE.SRGBColorSpace;
      this.material.map = this.texture;
    }
    this.mesh.scale.set(this.widthM, this.widthM * (h / PX_W), 1);
  }

  wrap(text, maxW) {
    const words = String(text).split(' ');
    const out = [];
    let cur = '';
    for (const w of words) {
      const t = cur ? cur + ' ' + w : w;
      if (this.ctx.measureText(t).width > maxW && cur) { out.push(cur); cur = w; } else cur = t;
    }
    if (cur) out.push(cur);
    return out;
  }

  draw() {
    const ctx = this.ctx;
    const W = PX_W, H = this.canvas.height;
    ctx.clearRect(0, 0, W, H);
    roundRect(ctx, 0, 0, W, H, 36);
    ctx.fillStyle = 'rgba(20,24,30,0.92)';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.stroke();
    let y = PAD + (this.topH || 0);
    if (this.page.title) {
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 40px system-ui, sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText(this.page.title, PAD, y);
      y += 56;
    }
    ctx.font = '30px system-ui, sans-serif';
    ctx.fillStyle = '#c9d1db';
    ctx.textBaseline = 'top';
    for (const l of this.wrapped || []) { ctx.fillText(l, PAD, y); y += LINE_H; }
    if (this.imgBox && this._img) {
      const b = this.imgBox;
      ctx.drawImage(this._img, b.x, b.y, b.w, b.h);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(255,255,255,0.4)';
      ctx.strokeRect(b.x, b.y, b.w, b.h);
    }
    if (this.noticeLines && this.noticeLines.length) {
      roundRect(ctx, PAD, this.noticeY, W - PAD * 2, this.noticeLines.length * LINE_H + 24, 14);
      ctx.fillStyle = '#ffd400';
      ctx.fill();
      ctx.fillStyle = '#15191f';
      this.noticeLines.forEach((l, i) => ctx.fillText(l, PAD + 16, this.noticeY + 15 + i * LINE_H));
    }
    for (const b of this.buttons) {
      const hover = b.id === this.hoverId && !b.disabled;
      const colors = {
        primary: ['#2f6fde', '#4a86f0'],
        danger: ['#7a2424', '#a33434'],
        active: ['#c99a00', '#e0b000'],
        muted: ['#2a3038', '#3a424d'],
        tab: ['#232a33', '#323b47'],
        tabActive: ['#2f6fde', '#4a86f0'],
      }[b.style] || ['#353d48', '#4a5563'];
      roundRect(ctx, b.x, b.y, b.w, b.h, b.style && b.style.startsWith('tab') ? 12 : 18);
      // przycisk-próbka koloru: wypełniony kolorem, zaznaczony grubą ramką
      ctx.fillStyle = b.color ? b.color : hover ? colors[1] : colors[0];
      ctx.globalAlpha = b.disabled ? 0.4 : 1;
      ctx.fill();
      if (b.color && (b.selected || hover)) {
        ctx.lineWidth = b.selected ? 10 : 5;
        ctx.strokeStyle = b.selected ? '#ffffff' : 'rgba(255,255,255,0.6)';
        ctx.stroke();
      }
      // wskazany przycisk: gruba żółta ramka
      if (hover) {
        ctx.lineWidth = 7;
        ctx.strokeStyle = '#ffd400';
        ctx.stroke();
      }
      if (b.style === 'tabActive') {
        ctx.fillStyle = '#ffd400';
        ctx.fillRect(b.x + 14, b.y + b.h - 8, b.w - 28, 6);
      }
      if (b.color && !b.label) { ctx.globalAlpha = 1; continue; }
      ctx.fillStyle = b.color ? (isLight(b.color) ? '#111111' : '#ffffff') : '#ffffff';
      ctx.font = `${b.label.length > 16 ? 26 : 32}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const two = twoLines(ctx, b.label, b.w - 16);
      if (two) {
        ctx.font = '26px system-ui, sans-serif';
        two.forEach((l, i) => ctx.fillText(fit(ctx, l, (b.w - 16) * 1.2), b.x + b.w / 2, b.y + b.h / 2 + (i ? 16 : -14), b.w - 16));
      } else ctx.fillText(fit(ctx, b.label, (b.w - 16) * 1.3), b.x + b.w / 2, b.y + b.h / 2 + 1, b.w - 16);
      ctx.textAlign = 'left';
      ctx.globalAlpha = 1;
    }
    this.texture.needsUpdate = true;
  }

  buttonAtUV(uv) {
    const x = uv.x * PX_W;
    const y = (1 - uv.y) * this.canvas.height;
    return this.buttons.find((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) || null;
  }

  setHover(id) {
    if (id === this.hoverId) return;
    this.hoverId = id;
    this.draw();
  }

  /** Zwraca true, jeśli trafiono przycisk. */
  click(uv) {
    const b = this.buttonAtUV(uv);
    if (b && !b.disabled && this.onAction) {
      this.onAction(b.id, b);
      return true;
    }
    return !!b;
  }
}

/** Długi napis dzieli na dwa możliwie równe wiersze; null, gdy mieści się w jednym albo nie ma gdzie podzielić. */
function twoLines(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW * 1.05) return null;
  const words = text.split(' ');
  let best = null;
  for (let i = 1; i < words.length; i++) {
    const l = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
    if (/^\S$/.test(l[0]) || /^[\d▸]+$/.test(l[1])) continue; // sama ikona albo liczba w osobnym wierszu
    const w = Math.max(...l.map((s) => ctx.measureText(s).width));
    if (!best || w < best.w) best = { l, w };
  }
  return best && best.l;
}

/** Skraca za długi napis (np. nazwę wersji) zamiast ściskać litery do nieczytelności. */
function fit(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
  return t.trimEnd() + '…';
}

function isLight(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Tekstury etykiet są współdzielone: przy przeciąganiu mebla te same napisy wracają co klatkę.
const spriteTex = new Map();

/** Zwalnia tekstury etykiet, gdy się ich nazbiera — wołać, gdy żadna etykieta nie jest na scenie. */
export function trimSpriteTextures(max = 150) {
  if (spriteTex.size <= max) return;
  for (const t of spriteTex.values()) t.tex.dispose();
  spriteTex.clear();
}

function spriteTexture(text, color, bg) {
  const key = `${text}|${color}|${bg}`;
  let t = spriteTex.get(key);
  if (t) return t;
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  ctx.font = 'bold 48px system-ui, sans-serif';
  const w = Math.ceil(ctx.measureText(text).width) + 40;
  c.width = w;
  c.height = 72;
  ctx.font = 'bold 48px system-ui, sans-serif';
  ctx.fillStyle = bg;
  roundRect(ctx, 0, 0, w, 72, 20);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 20, 38);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  t = { tex, w };
  spriteTex.set(key, t);
  return t;
}

/** Etykieta tekstowa (sprite) do pokazania nad meblem w MR. */
export function makeTextSprite(text, { color = '#ffffff', bg = 'rgba(0,0,0,0.7)', height = 0.06 } = {}) {
  const { tex, w } = spriteTexture(text, color, bg);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.scale.set(height * (w / 72), height, 1);
  s.renderOrder = 30;
  return s;
}
