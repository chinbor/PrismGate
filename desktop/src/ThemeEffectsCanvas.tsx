import React, { useEffect, useRef } from 'react';

export const THEME_EFFECT_PRESETS = ['particles', 'aurora', 'grid-pulse', 'rain', 'spotlight'] as const;
export type ThemeEffectPreset = (typeof THEME_EFFECT_PRESETS)[number];

export type ResolvedThemeEffects = {
  enabled: boolean;
  preset: ThemeEffectPreset | null;
  opacity: number;
  speed: number;
  density: number;
  interactive: boolean;
};

const CUSTOM_CSS_STYLE_ID = 'prismgate-custom-theme-css';
const MAX_CUSTOM_CSS_LEN = 32_768;
const UNSAFE_CSS_RE =
  /@import|url\s*\(|(?:(?:-webkit-)?image-set|src|expression)\s*\(|behavior\s*:|javascript\s*:|-moz-binding\s*:|<\/\s*style|\\|\u0000/i;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function asNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

function normalizeUnit(value: unknown, fallback: number, max = 1): number {
  const n = asNumber(value, fallback);
  if (n > 1 && n <= 100) return clamp(n / 100, 0, max);
  return clamp(n, 0, max);
}

export function isThemeEffectPreset(value: unknown): value is ThemeEffectPreset {
  return typeof value === 'string' && (THEME_EFFECT_PRESETS as readonly string[]).includes(value);
}

export function themeDefaultPreset(theme: any): ThemeEffectPreset | null {
  const effects = theme?.effects;
  if (isThemeEffectPreset(effects)) return effects;
  if (effects === 'none') return null;
  if (effects && typeof effects === 'object') {
    if (effects.preset === 'none') return null;
    if (isThemeEffectPreset(effects.preset)) return effects.preset;
    if (isThemeEffectPreset(effects.effectPreset)) return effects.effectPreset;
  }
  if (isThemeEffectPreset(theme?.effectPreset)) return theme.effectPreset;
  return null;
}

export function themeHasCustomCss(theme: any, pack?: any): boolean {
  return Boolean(readThemeCss(theme, pack));
}

export function readThemeCss(theme: any, pack?: any): string {
  const candidates = [
    theme?.css,
    theme?.themeCss,
    typeof theme?.['theme.css'] === 'string' ? theme['theme.css'] : '',
    pack?.theme?.css,
    pack?.themeCss,
    pack?.css,
    pack?.bundleFiles?.['theme.css'],
    pack?.files?.['theme.css'],
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) return item;
  }
  return '';
}

export function sanitizeCustomThemeCss(raw: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_CSS_LEN) return '';
  const withoutComments = trimmed.replace(/\/\*[\s\S]*?\*\//g, '');
  if (UNSAFE_CSS_RE.test(trimmed) || UNSAFE_CSS_RE.test(withoutComments)) return '';
  return trimmed;
}

export function applyCustomThemeCss(css: string | null | undefined): void {
  if (typeof document === 'undefined') return;
  const existing = document.getElementById(CUSTOM_CSS_STYLE_ID) as HTMLStyleElement | null;
  const next = typeof css === 'string' ? sanitizeCustomThemeCss(css) : '';
  if (!next) {
    if (existing) {
      existing.textContent = '';
      existing.remove();
    }
    return;
  }
  const el = existing ?? document.createElement('style');
  el.id = CUSTOM_CSS_STYLE_ID;
  el.textContent = next;
  if (!existing) document.head.appendChild(el);
}

export function resolveThemeEffects(theme: any, config?: Record<string, any> | null): ResolvedThemeEffects {
  const effects = theme?.effects && typeof theme.effects === 'object' ? theme.effects : {};
  const cfg = config && typeof config === 'object' ? config : {};
  const enabled = asBool(cfg.effectsEnabled, asBool(effects.enabled, asBool(effects.effectsEnabled, true)));
  const presetRaw = typeof cfg.effectPreset === 'string' ? cfg.effectPreset : 'inherit';
  let preset: ThemeEffectPreset | null = null;
  if (presetRaw === 'off' || presetRaw === 'none' || presetRaw === 'disabled') {
    preset = null;
  } else if (presetRaw === 'inherit' || !presetRaw) {
    preset = themeDefaultPreset(theme);
  } else if (isThemeEffectPreset(presetRaw)) {
    preset = presetRaw;
  } else {
    preset = themeDefaultPreset(theme);
  }
  const opacity = normalizeUnit(cfg.effectOpacity ?? effects.opacity ?? effects.effectOpacity, 0.55, 1);
  const speed = clamp(asNumber(cfg.effectSpeed ?? effects.speed ?? effects.effectSpeed, 1), 0.15, 3);
  const densityRaw = asNumber(cfg.effectDensity ?? effects.density ?? effects.effectDensity, 1);
  const density = densityRaw > 2 && densityRaw <= 100 ? clamp(densityRaw / 50, 0.2, 2) : clamp(densityRaw, 0.2, 2);
  const interactive = asBool(cfg.effectInteractive ?? effects.interactive ?? effects.effectInteractive, true);
  return {
    enabled: Boolean(enabled && preset),
    preset,
    opacity,
    speed,
    density,
    interactive,
  };
}

function readCssColor(name: string, fallback: string): string {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  } catch {
    return fallback;
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

type Particle = { x: number; y: number; vx: number; vy: number; r: number; a: number };
type RainDrop = { x: number; y: number; len: number; speed: number; a: number };

export function ThemeEffectsCanvas({
  effects,
}: {
  effects: ResolvedThemeEffects | null;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mouseRef = useRef({ x: 0.5, y: 0.5, active: false });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !effects?.enabled || !effects.preset) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let running = true;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let particles: Particle[] = [];
    let drops: RainDrop[] = [];
    let last = performance.now();
    const reduced = prefersReducedMotion();
    const interactive = effects.interactive && !reduced;

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      seed();
    };

    const seed = () => {
      const count = Math.round(clamp(36 * effects.density, 12, 90));
      particles = Array.from({ length: count }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 0.35,
        vy: (Math.random() - 0.5) * 0.35,
        r: 0.8 + Math.random() * 1.8,
        a: 0.25 + Math.random() * 0.55,
      }));
      const rainCount = Math.round(clamp(48 * effects.density, 16, 110));
      drops = Array.from({ length: rainCount }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        len: 10 + Math.random() * 22,
        speed: 2.2 + Math.random() * 3.4,
        a: 0.18 + Math.random() * 0.4,
      }));
    };

    const drawParticles = (dt: number, accent: string, bright: string) => {
      const mx = mouseRef.current.x * width;
      const my = mouseRef.current.y * height;
      for (const p of particles) {
        if (!reduced) {
          if (interactive && mouseRef.current.active) {
            const dx = mx - p.x;
            const dy = my - p.y;
            const dist = Math.hypot(dx, dy) || 1;
            if (dist < 180) {
              p.vx += (dx / dist) * 0.012 * effects.speed;
              p.vy += (dy / dist) * 0.012 * effects.speed;
            }
          }
          p.x += p.vx * dt * 0.06 * effects.speed;
          p.y += p.vy * dt * 0.06 * effects.speed;
          p.vx *= 0.995;
          p.vy *= 0.995;
          if (p.x < -8) p.x = width + 8;
          if (p.x > width + 8) p.x = -8;
          if (p.y < -8) p.y = height + 8;
          if (p.y > height + 8) p.y = -8;
        }
      }
      ctx.lineWidth = 1;
      for (let i = 0; i < particles.length; i++) {
        for (let j = i + 1; j < particles.length; j++) {
          const a = particles[i];
          const b = particles[j];
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          if (dist > 118) continue;
          ctx.strokeStyle = accent;
          ctx.globalAlpha = (1 - dist / 118) * 0.18 * effects.opacity;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
      for (const p of particles) {
        ctx.globalAlpha = p.a * effects.opacity;
        ctx.fillStyle = bright;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const drawAurora = (t: number, accent: string, bright: string, info: string) => {
      const layers = [
        { color: accent, amp: 46, y: height * 0.28, freq: 0.0016, phase: 0 },
        { color: bright, amp: 62, y: height * 0.42, freq: 0.0012, phase: 1.4 },
        { color: info, amp: 38, y: height * 0.58, freq: 0.0019, phase: 2.2 },
      ];
      for (const layer of layers) {
        ctx.beginPath();
        ctx.moveTo(0, height);
        for (let x = 0; x <= width; x += 8) {
          const wave =
            Math.sin(x * layer.freq + t * 0.00035 * effects.speed + layer.phase) * layer.amp +
            Math.sin(x * layer.freq * 1.7 + t * 0.00022 * effects.speed) * (layer.amp * 0.35);
          ctx.lineTo(x, layer.y + wave);
        }
        ctx.lineTo(width, height);
        ctx.closePath();
        const gradient = ctx.createLinearGradient(0, layer.y - 80, 0, height);
        gradient.addColorStop(0, layer.color);
        gradient.addColorStop(1, 'transparent');
        ctx.globalAlpha = 0.16 * effects.opacity;
        ctx.fillStyle = gradient;
        ctx.fill();
      }
    };

    const drawGrid = (t: number, accent: string, bright: string) => {
      const horizon = height * 0.38;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      const rows = Math.round(10 + effects.density * 6);
      for (let i = 0; i <= rows; i++) {
        const p = i / rows;
        const y = horizon + Math.pow(p, 1.45) * (height - horizon);
        ctx.globalAlpha = (0.08 + p * 0.16) * effects.opacity;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      const cols = Math.round(12 + effects.density * 8);
      for (let i = 0; i <= cols; i++) {
        const x = (i / cols) * width;
        ctx.globalAlpha = 0.12 * effects.opacity;
        ctx.beginPath();
        ctx.moveTo(width / 2, horizon);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      const scanY = reduced ? height * 0.55 : ((t * 0.08 * effects.speed) % (height + 80)) - 40;
      const scan = ctx.createLinearGradient(0, scanY - 40, 0, scanY + 40);
      scan.addColorStop(0, 'transparent');
      scan.addColorStop(0.5, bright);
      scan.addColorStop(1, 'transparent');
      ctx.globalAlpha = 0.18 * effects.opacity;
      ctx.fillStyle = scan;
      ctx.fillRect(0, scanY - 40, width, 80);
    };

    const drawRain = (dt: number, accent: string, bright: string) => {
      ctx.lineWidth = 1.15;
      ctx.lineCap = 'round';
      for (const drop of drops) {
        if (!reduced) {
          drop.y += drop.speed * dt * 0.06 * effects.speed;
          drop.x += 0.18 * dt * 0.06 * effects.speed;
          if (drop.y > height + 20) {
            drop.y = -20;
            drop.x = Math.random() * width;
          }
        }
        ctx.strokeStyle = drop.a > 0.4 ? bright : accent;
        ctx.globalAlpha = drop.a * effects.opacity;
        ctx.beginPath();
        ctx.moveTo(drop.x, drop.y);
        ctx.lineTo(drop.x + 1.4, drop.y + drop.len);
        ctx.stroke();
      }
    };

    const drawSpotlight = (accent: string, bright: string) => {
      const x = (interactive && mouseRef.current.active ? mouseRef.current.x : 0.5) * width;
      const y = (interactive && mouseRef.current.active ? mouseRef.current.y : 0.42) * height;
      const radius = Math.max(width, height) * 0.42;
      const glow = ctx.createRadialGradient(x, y, 12, x, y, radius);
      glow.addColorStop(0, bright);
      glow.addColorStop(0.28, accent);
      glow.addColorStop(1, 'transparent');
      ctx.globalAlpha = 0.22 * effects.opacity;
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, height);
    };

    const paint = (now: number) => {
      const dt = Math.min(48, now - last);
      last = now;
      ctx.clearRect(0, 0, width, height);
      const accent = readCssColor('--prism-accent', '#f05110');
      const bright = readCssColor('--prism-accent-bright', '#ff7a3d');
      const info = readCssColor('--prism-info', '#38bdf8');
      ctx.save();
      if (effects.preset === 'particles') drawParticles(dt, accent, bright);
      else if (effects.preset === 'aurora') drawAurora(now, accent, bright, info);
      else if (effects.preset === 'grid-pulse') drawGrid(now, accent, bright);
      else if (effects.preset === 'rain') drawRain(dt, accent, bright);
      else if (effects.preset === 'spotlight') drawSpotlight(accent, bright);
      ctx.restore();
      ctx.globalAlpha = 1;
    };

    const loop = (now: number) => {
      if (!running) return;
      if (document.visibilityState === 'hidden') {
        raf = 0;
        return;
      }
      paint(now);
      if (!reduced) raf = requestAnimationFrame(loop);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && running && !reduced && !raf) {
        last = performance.now();
        raf = requestAnimationFrame(loop);
      }
    };

    const onMove = (event: MouseEvent) => {
      mouseRef.current = {
        x: event.clientX / Math.max(1, window.innerWidth),
        y: event.clientY / Math.max(1, window.innerHeight),
        active: true,
      };
    };

    const onLeave = () => {
      mouseRef.current.active = false;
    };

    resize();
    paint(performance.now());
    if (!reduced) raf = requestAnimationFrame(loop);
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', onVisibility);
    if (interactive) {
      window.addEventListener('mousemove', onMove, { passive: true });
      window.addEventListener('mouseleave', onLeave);
    }

    return () => {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseleave', onLeave);
    };
  }, [effects]);

  if (!effects?.enabled || !effects.preset) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        zIndex: 0,
      }}
    />
  );
}
