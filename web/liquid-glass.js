/* FlClash Liquid Glass Shader Engine & Appearance Controller
 * Zero-dependency, strict-CSP safe (no innerHTML, no eval, no external assets).
 *
 * Pipeline A: Procedural Superellipse Bevel Normal Map (Canvas2D data PNG)
 *             -> SVG <filter> refraction & RGB chromatic dispersion (#lg-bar-refract,
 *                #lg-menu-refract, #lg-lens-refract). Enabled on Chromium/WebView2.
 * Pipeline B: WebGL ambient liquid caustics shader on #lgBackdropCanvas (Ultra mode),
 *             reading FlClash theme tokens and gently responding to pointer movement.
 *             Auto-pauses when hidden, reduced-motion, or mode !== 'ultra'.
 */

const STORAGE_KEYS = Object.freeze({
  theme: 'magpie_dubias_theme',
  legacyTheme: 'modeldial_detector_theme',
  accent: 'magpie_dubias_accent',
  style: 'magpie_dubias_style',
  pureBlack: 'magpie_dubias_pure_black',
  glass: 'magpie_dubias_glass',
});

export const ACCENTS = Object.freeze([
  'blue',
  'vermilion',
  'purple',
  'pink',
  'orange',
  'yellow',
  'green',
  'graphite',
]);

export const COLOR_STYLES = Object.freeze(['vivid', 'tinted', 'soft', 'monochrome']);
export const GLASS_MODES = Object.freeze(['none', 'standard', 'ultra']);
export const THEME_MODES = Object.freeze(['auto', 'light', 'dark']);

const THEME_LABELS = Object.freeze({
  auto: '自动',
  light: '浅色',
  dark: '深色',
});

function readStore(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStore(key, val) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(val));
  } catch {
    // sandboxed iframe fallback
  }
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function isChromiumEngine() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Chrome|Chromium|Edg/i.test(ua) && !/OPR\/.*Presto/i.test(ua);
}

function buildSuperellipseNormalDataUrl(width = 256, height = 128, bevel = 20) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return '';
  const canvas = document.createElement('canvas');
  if (!canvas || typeof canvas.getContext !== 'function') return '';
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.createImageData !== 'function') return '';

  const img = ctx.createImageData(width, height);
  const data = img.data;
  const halfW = width / 2;
  const halfH = height / 2;
  const radius = Math.min(halfW, halfH) - 1;
  const innerW = Math.max(0, halfW - radius);
  const innerH = Math.max(0, halfH - radius);
  const exp = 2.4; // Rounded superellipse feel (n=2.4 ~= FlClash corner-shape)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = x + 0.5 - halfW;
      const py = y + 0.5 - halfH;
      const ax = Math.max(Math.abs(px) - innerW, 0);
      const ay = Math.max(Math.abs(py) - innerH, 0);
      const dist = Math.pow(Math.pow(ax, exp) + Math.pow(ay, exp), 1 / exp);
      const signedDist = dist - radius; // <= 0 inside

      let nx = 0;
      let ny = 0;
      if (signedDist <= 0 && signedDist > -bevel) {
        // Smooth circular bevel profile: 0 at rim, peaking smoothly inward, 0 at interior edge
        const t = -signedDist / bevel; // 0 rim -> 1 interior
        const strength = Math.sin(t * Math.PI) * (1 - t * 0.35);
        const len = Math.max(Math.hypot(ax, ay), 1e-4);
        const sx = px < 0 ? -1 : 1;
        const sy = py < 0 ? -1 : 1;
        if (ax > 0 || ay > 0) {
          nx = sx * (ax / len) * strength;
          ny = sy * (ay / len) * strength;
        } else {
          // Straight edge segment
          const edgeX = halfW - Math.abs(px);
          const edgeY = halfH - Math.abs(py);
          if (edgeX < edgeY) nx = sx * strength;
          else ny = sy * strength;
        }
      }

      const idx = (y * width + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round(128 + nx * 127)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + ny * 127)));
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  try {
    return canvas.toDataURL('image/png');
  } catch {
    return '';
  }
}

function mountSvgGlassFilters() {
  if (typeof document === 'undefined' || typeof document.createElementNS !== 'function') return false;
  if (document.querySelector?.('svg.lg-defs')) return true;

  const mapUrl = buildSuperellipseNormalDataUrl(256, 128, 22);
  if (!mapUrl) return false;

  const svg = svgEl('svg', {
    class: 'lg-defs',
    width: '0',
    height: '0',
    'aria-hidden': 'true',
  });
  const defs = svgEl('defs');

  // 1. Bar / capsule button subtle refraction
  const barFilter = svgEl('filter', {
    id: 'lg-bar-refract',
    x: '-12%',
    y: '-12%',
    width: '124%',
    height: '124%',
    'color-interpolation-filters': 'sRGB',
  });
  barFilter.append(
    svgEl('feImage', { href: mapUrl, result: 'map', preserveAspectRatio: 'none' }),
    svgEl('feDisplacementMap', {
      in: 'SourceGraphic',
      in2: 'map',
      scale: '10',
      xChannelSelector: 'R',
      yChannelSelector: 'G',
      result: 'refracted',
    }),
    svgEl('feColorMatrix', {
      in: 'refracted',
      type: 'saturate',
      values: '1.35',
    }),
  );

  // 2. Menu / modal frosted refraction
  const menuFilter = svgEl('filter', {
    id: 'lg-menu-refract',
    x: '-14%',
    y: '-14%',
    width: '128%',
    height: '128%',
    'color-interpolation-filters': 'sRGB',
  });
  menuFilter.append(
    svgEl('feImage', { href: mapUrl, result: 'map', preserveAspectRatio: 'none' }),
    svgEl('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: '0.8', result: 'soft' }),
    svgEl('feDisplacementMap', {
      in: 'soft',
      in2: 'map',
      scale: '14',
      xChannelSelector: 'R',
      yChannelSelector: 'G',
      result: 'refracted',
    }),
    svgEl('feColorMatrix', {
      in: 'refracted',
      type: 'saturate',
      values: '1.45',
    }),
  );

  // 3. Lens RGB chromatic dispersion (Ultra tier)
  const lensFilter = svgEl('filter', {
    id: 'lg-lens-refract',
    x: '-18%',
    y: '-18%',
    width: '136%',
    height: '136%',
    'color-interpolation-filters': 'sRGB',
  });
  lensFilter.append(
    svgEl('feImage', { href: mapUrl, result: 'map', preserveAspectRatio: 'none' }),
    svgEl('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: '18', xChannelSelector: 'R', yChannelSelector: 'G', result: 'dispR' }),
    svgEl('feColorMatrix', { in: 'dispR', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'onlyR' }),
    svgEl('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: '13', xChannelSelector: 'R', yChannelSelector: 'G', result: 'dispG' }),
    svgEl('feColorMatrix', { in: 'dispG', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'onlyG' }),
    svgEl('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: '8', xChannelSelector: 'R', yChannelSelector: 'G', result: 'dispB' }),
    svgEl('feColorMatrix', { in: 'dispB', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'onlyB' }),
    svgEl('feBlend', { in: 'onlyR', in2: 'onlyG', mode: 'screen', result: 'rg' }),
    svgEl('feBlend', { in: 'rg', in2: 'onlyB', mode: 'screen', result: 'rgb' }),
    svgEl('feColorMatrix', { in: 'rgb', type: 'saturate', values: '1.3' }),
  );

  defs.append(barFilter, menuFilter, lensFilter);
  svg.append(defs);
  document.body?.append?.(svg);
  return true;
}

function parseColorToVec3(cssColor, fallback) {
  const s = String(cssColor || '').trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (hex) {
    const raw = hex[1];
    const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw;
    return [
      parseInt(full.slice(0, 2), 16) / 255,
      parseInt(full.slice(2, 4), 16) / 255,
      parseInt(full.slice(4, 6), 16) / 255,
    ];
  }
  const rgb = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
  if (rgb) {
    return [
      Math.max(0, Math.min(255, Number(rgb[1]))) / 255,
      Math.max(0, Math.min(255, Number(rgb[2]))) / 255,
      Math.max(0, Math.min(255, Number(rgb[3]))) / 255,
    ];
  }
  const srgb = /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(s);
  if (srgb) {
    return [
      Math.max(0, Math.min(1, Number(srgb[1]))),
      Math.max(0, Math.min(1, Number(srgb[2]))),
      Math.max(0, Math.min(1, Number(srgb[3]))),
    ];
  }
  return fallback;
}

function createAmbientWebGL(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  let gl = null;
  try {
    gl = canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'low-power' })
      || canvas.getContext('webgl', { alpha: false, antialias: false, powerPreference: 'low-power' });
  } catch {
    return null;
  }
  if (!gl) return null;

  const vertSrc = `
    attribute vec2 aPos;
    void main() {
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  const fragSrc = `
    precision mediump float;
    uniform vec2 uRes;
    uniform float uTime;
    uniform vec2 uPointer;
    uniform vec3 uPage;
    uniform vec3 uPrimary;
    uniform vec3 uContainer;
    uniform float uDark;

    void main() {
      vec2 uv = gl_FragCoord.xy / max(uRes, vec2(1.0));
      vec2 p = uv;
      p.x *= uRes.x / max(uRes.y, 1.0);
      float aspect = uRes.x / max(uRes.y, 1.0);

      float t = uTime * 0.14;
      vec2 c1 = vec2(0.22 * aspect + sin(t * 1.1) * 0.22, 0.78 + cos(t * 0.9) * 0.14);
      vec2 c2 = vec2(0.80 * aspect + cos(t * 0.85) * 0.24, 0.25 + sin(t * 1.05) * 0.18);
      vec2 c3 = vec2(0.50 * aspect + sin(t * 0.65 + 2.0) * 0.26, 0.56 + cos(t * 0.75 + 1.2) * 0.16);
      vec2 ptr = vec2(uPointer.x * aspect, 1.0 - uPointer.y);

      float g1 = exp(-dot(p - c1, p - c1) * 2.2);
      float g2 = exp(-dot(p - c2, p - c2) * 2.4);
      float g3 = exp(-dot(p - c3, p - c3) * 3.0);
      float gp = exp(-dot(p - ptr, p - ptr) * 5.2);

      // Subtle caustic wave modulation
      float wave = 0.5 + 0.5 * sin(uv.x * 5.0 + t * 1.8) * cos(uv.y * 4.5 - t * 1.3);

      float s1 = uDark > 0.5 ? 0.34 : 0.42;
      float s2 = uDark > 0.5 ? 0.24 : 0.28;
      float s3 = uDark > 0.5 ? 0.16 : 0.18;
      float sp = uDark > 0.5 ? 0.14 : 0.10;

      vec3 col = uPage;
      col = mix(col, uContainer, clamp(g1 * s1 + wave * 0.04, 0.0, 0.65));
      col = mix(col, uPrimary, clamp(g2 * s2 + g3 * s3 * 0.45, 0.0, 0.42));
      col = mix(col, uPrimary, clamp(gp * sp, 0.0, 0.22));
      col = mix(col, mix(uContainer, vec3(1.0), uDark > 0.5 ? 0.08 : 0.35), g3 * 0.16);

      gl_FragColor = vec4(col, 1.0);
    }
  `;

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, vertSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fragSrc);
  if (!vs || !fs) return null;

  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    return null;
  }

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(prog);

  const loc = {
    res: gl.getUniformLocation(prog, 'uRes'),
    time: gl.getUniformLocation(prog, 'uTime'),
    pointer: gl.getUniformLocation(prog, 'uPointer'),
    page: gl.getUniformLocation(prog, 'uPage'),
    primary: gl.getUniformLocation(prog, 'uPrimary'),
    container: gl.getUniformLocation(prog, 'uContainer'),
    dark: gl.getUniformLocation(prog, 'uDark'),
  };

  let colors = {
    page: [0.937, 0.929, 0.941],
    primary: [0.0, 0.478, 1.0],
    container: [0.847, 0.886, 1.0],
    dark: 0,
  };
  let pointer = [0.5, 0.35];
  let targetPointer = [0.5, 0.35];
  let rafId = 0;
  let active = false;
  let lastDraw = 0;
  let scrollPauseUntil = 0;
  let colorDirtyUntil = 0;
  let snapTimer = 0;
  const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
  const startTime = now();

  const resize = () => {
    const dpr = Math.min(1.0, (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1) * 0.5);
    const w = Math.max(160, Math.round((window.innerWidth || 1280) * dpr));
    const h = Math.max(120, Math.round((window.innerHeight || 720) * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
  };
  resize();

  const readColors = () => {
    if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return;
    const cs = getComputedStyle(document.documentElement);
    const isDark = cs.colorScheme === 'dark'
      || document.documentElement.dataset.theme === 'dark'
      || (!document.documentElement.dataset.theme && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    colors = {
      page: parseColorToVec3(cs.getPropertyValue('--page'), isDark ? [0.075, 0.075, 0.082] : [0.937, 0.929, 0.941]),
      primary: parseColorToVec3(cs.getPropertyValue('--primary'), isDark ? [0.184, 0.514, 1.0] : [0.0, 0.478, 1.0]),
      container: parseColorToVec3(cs.getPropertyValue('--primary-container'), isDark ? [0.055, 0.267, 0.557] : [0.847, 0.886, 1.0]),
      dark: isDark ? 1 : 0,
    };
  };

  const drawFrame = (nowMs) => {
    if (nowMs <= colorDirtyUntil) readColors();
    pointer[0] += (targetPointer[0] - pointer[0]) * 0.08;
    pointer[1] += (targetPointer[1] - pointer[1]) * 0.08;
    const elapsed = (nowMs - startTime) / 1000;
    gl.uniform2f(loc.res, canvas.width, canvas.height);
    gl.uniform1f(loc.time, elapsed);
    gl.uniform2f(loc.pointer, pointer[0], pointer[1]);
    gl.uniform3f(loc.page, colors.page[0], colors.page[1], colors.page[2]);
    gl.uniform3f(loc.primary, colors.primary[0], colors.primary[1], colors.primary[2]);
    gl.uniform3f(loc.container, colors.container[0], colors.container[1], colors.container[2]);
    gl.uniform1f(loc.dark, colors.dark);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const loop = (nowMs) => {
    if (!active) return;
    if (nowMs >= scrollPauseUntil && nowMs - lastDraw >= 32) {
      lastDraw = nowMs;
      drawFrame(nowMs);
    }
    rafId = requestAnimationFrame(loop);
  };

  const scheduleColorRefresh = () => {
    colorDirtyUntil = now() + 750;
    readColors();
    if (!active) drawFrame(now());
    if (snapTimer) clearTimeout(snapTimer);
    snapTimer = setTimeout(() => {
      snapTimer = 0;
      readColors();
      drawFrame(now());
    }, 480);
  };

  const setActive = (shouldRun, reducedMotion) => {
    readColors();
    if (!shouldRun) {
      active = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      return;
    }
    if (reducedMotion) {
      active = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      drawFrame(now());
      return;
    }
    if (!active && typeof requestAnimationFrame === 'function') {
      active = true;
      lastDraw = 0;
      drawFrame(now());
      rafId = requestAnimationFrame(loop);
    }
  };

  return {
    setActive,
    refresh() {
      scheduleColorRefresh();
    },
    setPointer(nx, ny) {
      targetPointer = [Math.max(0, Math.min(1, nx)), Math.max(0, Math.min(1, ny))];
    },
    notifyScroll() {
      scrollPauseUntil = now() + 140;
    },
    resize,
  };
}

export function initLiquidGlass({ onThemeLabel } = {}) {
  const root = document.documentElement;
  if (!root.dataset) root.dataset = {};

  const savedTheme = readStore(STORAGE_KEYS.theme) || readStore(STORAGE_KEYS.legacyTheme) || 'auto';
  const savedAccent = readStore(STORAGE_KEYS.accent) || 'blue';
  const savedStyle = readStore(STORAGE_KEYS.style) || 'vivid';
  const savedPureBlack = readStore(STORAGE_KEYS.pureBlack) === '1';
  const savedGlass = readStore(STORAGE_KEYS.glass) || 'ultra';

  const state = {
    themeMode: THEME_MODES.includes(savedTheme) ? savedTheme : 'auto',
    accent: ACCENTS.includes(savedAccent) ? savedAccent : 'blue',
    style: COLOR_STYLES.includes(savedStyle) ? savedStyle : 'vivid',
    pureBlack: savedPureBlack,
    liquidGlass: GLASS_MODES.includes(savedGlass) ? savedGlass : 'ultra',
  };

  const hasBrowser = typeof window !== 'undefined';
  const reducedMotionQuery = hasBrowser && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;
  const darkQuery = hasBrowser && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

  let svgMounted = false;
  let webgl = null;
  let lastLensLeft = -1;
  let lastLensWidth = -1;

  function applyDomState() {
    if (state.themeMode === 'auto') delete root.dataset.theme;
    else root.dataset.theme = state.themeMode;

    root.dataset.accent = state.accent;
    root.dataset.style = state.style;
    root.dataset.pureBlack = state.pureBlack ? 'true' : 'false';
    root.dataset.liquidGlass = state.liquidGlass;

    if (typeof onThemeLabel === 'function') {
      onThemeLabel(THEME_LABELS[state.themeMode] || '自动');
    }

    if (hasBrowser && state.liquidGlass !== 'none') {
      if (!svgMounted) svgMounted = mountSvgGlassFilters();
      if (svgMounted && isChromiumEngine()) {
        root.dataset.lgSvg = '1';
      } else {
        delete root.dataset.lgSvg;
      }
    } else {
      delete root.dataset.lgSvg;
    }

    if (webgl) {
      const hidden = typeof document !== 'undefined' && Boolean(document.hidden);
      webgl.setActive(state.liquidGlass === 'ultra' && !hidden, Boolean(reducedMotionQuery?.matches));
    }
  }

  function updateWorkTabsLens(animate = false) {
    if (!hasBrowser) return;
    const tabs = document.getElementById('workTabs');
    const lens = document.getElementById('workTabsLens');
    if (!tabs || !lens || !lens.style) return;
    if (state.liquidGlass === 'none') {
      lens.classList.remove('is-ready', 'is-animated');
      lastLensLeft = -1;
      lastLensWidth = -1;
      return;
    }
    const activeTab = tabs.querySelector('.work-tab[aria-selected="true"]');
    if (!activeTab || typeof activeTab.offsetLeft !== 'number' || !activeTab.offsetWidth) {
      lens.classList.remove('is-ready', 'is-animated');
      lastLensLeft = -1;
      lastLensWidth = -1;
      return;
    }

    const nextLeft = activeTab.offsetLeft;
    const nextWidth = activeTab.offsetWidth;
    if (!animate && lens.classList.contains('is-ready') && nextLeft === lastLensLeft && nextWidth === lastLensWidth) {
      return;
    }

    const shouldAnimate = Boolean(animate && lens.classList.contains('is-ready') && !reducedMotionQuery?.matches);
    lens.classList.toggle('is-animated', shouldAnimate);
    lens.style.width = `${nextWidth}px`;
    lens.style.transform = `translate3d(${nextLeft}px, 0, 0)`;
    lastLensLeft = nextLeft;
    lastLensWidth = nextWidth;
    if (!lens.classList.contains('is-ready')) {
      lens.classList.add('is-ready');
    }
    if (animate && tabs.scrollWidth > tabs.clientWidth && typeof activeTab.scrollIntoView === 'function') {
      activeTab.scrollIntoView({
        behavior: reducedMotionQuery?.matches ? 'auto' : 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }

  // Apply immediately (works identically in MiniDOM & browsers)
  applyDomState();

  // Initialize browser-only shader & interactive glow layers
  if (hasBrowser) {
    const canvas = document.getElementById('lgBackdropCanvas');
    if (canvas) {
      webgl = createAmbientWebGL(canvas);
      if (webgl) {
        const hidden = Boolean(document.hidden);
        webgl.setActive(state.liquidGlass === 'ultra' && !hidden, Boolean(reducedMotionQuery?.matches));
      }
    }

    document.addEventListener?.('visibilitychange', () => {
      if (!webgl) return;
      webgl.setActive(state.liquidGlass === 'ultra' && !document.hidden, Boolean(reducedMotionQuery?.matches));
    });

    reducedMotionQuery?.addEventListener?.('change', () => {
      if (!webgl) return;
      webgl.setActive(state.liquidGlass === 'ultra' && !document.hidden, Boolean(reducedMotionQuery.matches));
    });

    darkQuery?.addEventListener?.('change', () => {
      if (state.themeMode === 'auto' && webgl) {
        webgl.refresh();
      }
    });

    const updateInteractiveGlow = event => {
      if (event.pointerType === 'touch') return;
      const btn = event.target?.closest?.('.lg-interactive');
      if (btn && btn.style && typeof btn.getBoundingClientRect === 'function') {
        const rect = btn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const px = ((event.clientX - rect.left) / rect.width) * 100;
          const py = ((event.clientY - rect.top) / rect.height) * 100;
          btn.style.setProperty('--lg-x', `${px.toFixed(1)}%`);
          btn.style.setProperty('--lg-y', `${py.toFixed(1)}%`);
        }
      }
    };

    window.addEventListener?.('pointerover', updateInteractiveGlow, { passive: true });
    window.addEventListener?.('pointermove', event => {
      if (webgl && state.liquidGlass === 'ultra' && window.innerWidth && window.innerHeight) {
        webgl.setPointer(event.clientX / window.innerWidth, event.clientY / window.innerHeight);
      }
      updateInteractiveGlow(event);
    }, { passive: true });

    window.addEventListener?.('scroll', () => {
      webgl?.notifyScroll?.();
    }, { passive: true });

    window.addEventListener?.('resize', () => {
      webgl?.resize();
      updateWorkTabsLens(false);
    }, { passive: true });

    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => updateWorkTabsLens(false));
    }
    setTimeout(() => updateWorkTabsLens(false), 120);
    document.fonts?.ready?.then(() => updateWorkTabsLens(false));
    const tabsEl = document.getElementById('workTabs');
    if (tabsEl && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => updateWorkTabsLens(false));
      ro.observe(tabsEl);
    }
  }

  return {
    getState: () => ({ ...state }),
    setThemeMode(mode) {
      if (!THEME_MODES.includes(mode)) return;
      state.themeMode = mode;
      writeStore(STORAGE_KEYS.theme, mode);
      applyDomState();
      if (webgl) webgl.refresh();
    },
    cycleThemeMode() {
      const idx = THEME_MODES.indexOf(state.themeMode);
      const next = THEME_MODES[(idx + 1) % THEME_MODES.length];
      this.setThemeMode(next);
      return next;
    },
    setAccent(accent) {
      if (!ACCENTS.includes(accent)) return;
      state.accent = accent;
      writeStore(STORAGE_KEYS.accent, accent);
      applyDomState();
      if (webgl) webgl.refresh();
    },
    setStyle(style) {
      if (!COLOR_STYLES.includes(style)) return;
      state.style = style;
      writeStore(STORAGE_KEYS.style, style);
      applyDomState();
      if (webgl) webgl.refresh();
    },
    setPureBlack(enabled) {
      state.pureBlack = Boolean(enabled);
      writeStore(STORAGE_KEYS.pureBlack, state.pureBlack ? '1' : '0');
      applyDomState();
      if (webgl) webgl.refresh();
    },
    setLiquidGlass(mode) {
      if (!GLASS_MODES.includes(mode)) return;
      state.liquidGlass = mode;
      writeStore(STORAGE_KEYS.glass, mode);
      applyDomState();
      if (webgl && mode === 'ultra') webgl.refresh();
      if (hasBrowser) {
        updateWorkTabsLens(false);
        if (mode !== 'none' && typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => updateWorkTabsLens(false));
        }
      }
    },
    updateWorkTabsLens,
    refreshShaderColors() {
      if (webgl) webgl.refresh();
    },
  };
}
