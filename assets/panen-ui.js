/* ═══════════════════════════════════════════════════════════════════════
   PANEN-AI · Editorial Cartographic Shell, Command Palette & Helpers
   assets/panen-ui.js
   ═══════════════════════════════════════════════════════════════════════ */

(function (global) {
  'use strict';

  const NAV_ITEMS = [
    { id: 'home',         href: '/',             label: 'Atlas',            icon: 'fa-compass' },
    { id: 'peta',         href: '/peta',         label: 'Peta Ketahanan',   icon: 'fa-map-location-dot' },
    { id: 'prediksi',     href: '/prediksi',     label: 'Harga & 3 Bln',    icon: 'fa-chart-line' },
    { id: 'ews',          href: '/ews',          label: 'Early Warning',    icon: 'fa-triangle-exclamation' },
    { id: 'supply-chain', href: '/supply-chain', label: 'Supply Chain MBG', icon: 'fa-route' },
    { id: 'admin',        href: '/admin',        label: 'Admin',            icon: 'fa-shield-halved' },
  ];

  // Refined Cartographic 4-Tier Palette
  const STATUS_META = {
    Krisis: {
      key: 'Krisis',
      label: 'Krisis',
      color: '#B91C1C',
      bg: 'rgba(185, 28, 28, 0.09)',
      textColor: '#991B1B',
      badgeClass: 'panen-badge-krisis',
      beaconClass: 'beacon-krisis',
      icon: 'fa-circle-exclamation',
      rank: 0,
    },
    Siaga: {
      key: 'Siaga',
      label: 'Siaga',
      color: '#C2410C',
      bg: 'rgba(194, 65, 12, 0.09)',
      textColor: '#9A3412',
      badgeClass: 'panen-badge-siaga',
      beaconClass: 'beacon-siaga',
      icon: 'fa-triangle-exclamation',
      rank: 1,
    },
    Waspada: {
      key: 'Waspada',
      label: 'Waspada',
      color: '#A16207',
      bg: 'rgba(161, 98, 7, 0.10)',
      textColor: '#854D0E',
      badgeClass: 'panen-badge-waspada',
      beaconClass: 'beacon-waspada',
      icon: 'fa-eye',
      rank: 2,
    },
    Aman: {
      key: 'Aman',
      label: 'Aman',
      color: '#156142',
      bg: 'rgba(21, 97, 66, 0.09)',
      textColor: '#143A2B',
      badgeClass: 'panen-badge-aman',
      beaconClass: 'beacon-aman',
      icon: 'fa-circle-check',
      rank: 3,
    },
  };

  const state = {
    activePage: 'home',
    liveEnabled: true,
    pollIntervalMs: 15000,
    pollTimer: null,
    lastData: null,
    lastSyncAt: null,
    isFallback: false,
    tickCount: 0,
    listeners: new Set(),
    shellInitialized: false,
    cmdIndexLoaded: false,
    cmdItems: [],
    cmdActiveIdx: 0,
  };

  function normalizeStatus(raw) {
    if (!raw) return 'Aman';
    const s = String(raw).trim().toLowerCase();
    if (s.includes('krisis') || s.includes('kritis') || s.includes('sangat rentan')) return 'Krisis';
    if (s.includes('siaga') || s === 'rentan') return 'Siaga';
    if (s.includes('waspada') || s.includes('agak rentan')) return 'Waspada';
    return 'Aman';
  }

  function getStatusMeta(raw) {
    return STATUS_META[normalizeStatus(raw)] || STATUS_META.Aman;
  }

  function statusBadgeHTML(raw, opts) {
    const o = Object.assign({ pulse: true, label: null }, opts || {});
    const m = getStatusMeta(raw);
    const dot = o.pulse
      ? `<span class="panen-beacon ${m.beaconClass}" aria-hidden="true"></span>`
      : `<span style="width:6px;height:6px;border-radius:50%;background:${m.color};display:inline-block;"></span>`;
    return `<span class="panen-badge ${m.badgeClass}">${dot}<span>${o.label || m.label}</span></span>`;
  }

  function formatNumber(val, decimals) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '—';
    const d = typeof decimals === 'number' ? decimals : 0;
    return Number(val).toLocaleString('id-ID', {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    });
  }

  function formatRupiah(val, compact) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '—';
    const n = Number(val);
    if (compact) {
      if (Math.abs(n) >= 1e12) return 'Rp ' + (n / 1e12).toFixed(2).replace('.', ',') + ' T';
      if (Math.abs(n) >= 1e9)  return 'Rp ' + (n / 1e9).toFixed(1).replace('.', ',') + ' M';
      if (Math.abs(n) >= 1e6)  return 'Rp ' + (n / 1e6).toFixed(1).replace('.', ',') + ' Jt';
      if (Math.abs(n) >= 1e3)  return 'Rp ' + (n / 1e3).toFixed(1).replace('.', ',') + ' rb';
    }
    return 'Rp ' + Math.round(n).toLocaleString('id-ID');
  }

  function formatPercent(val, showPlus) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '0,0%';
    const n = Number(val);
    const sign = (showPlus !== false && n > 0) ? '+' : '';
    return sign + n.toFixed(1).replace('.', ',') + '%';
  }

  function formatClockWIB(dateInput) {
    const d = dateInput ? new Date(dateInput) : new Date();
    if (Number.isNaN(d.getTime())) return '--:--:-- WIB';
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss} WIB`;
  }

  function animateNumber(el, target, opts) {
    const node = typeof el === 'string' ? document.querySelector(el) : el;
    if (!node) return;
    if (node._panenRafId) {
      cancelAnimationFrame(node._panenRafId);
      node._panenRafId = null;
    }
    const token = (node._panenAnimToken || 0) + 1;
    node._panenAnimToken = token;

    const o = Object.assign({
      duration: 680,
      prefix: '',
      suffix: '',
      decimals: 0,
      formatter: null,
    }, opts || {});

    const endVal = Number(target);
    if (Number.isNaN(endVal)) {
      node.textContent = String(target ?? '—');
      return;
    }
    const startVal = typeof node._panenCurrVal === 'number'
      ? node._panenCurrVal
      : Number(node.dataset.panenVal || 0);
    node.dataset.panenVal = String(endVal);

    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node._panenCurrVal = endVal;
      node.textContent = o.formatter
        ? o.formatter(endVal)
        : `${o.prefix}${formatNumber(endVal, o.decimals)}${o.suffix}`;
      return;
    }

    const startTime = performance.now();
    function step(now) {
      if (node._panenAnimToken !== token) return;
      const t = Math.min(1, (now - startTime) / o.duration);
      const eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t);
      const curr = startVal + (endVal - startVal) * eased;
      node._panenCurrVal = curr;
      node.textContent = o.formatter
        ? o.formatter(curr)
        : `${o.prefix}${formatNumber(curr, o.decimals)}${o.suffix}`;
      if (t < 1) {
        node._panenRafId = requestAnimationFrame(step);
      } else {
        node._panenCurrVal = endVal;
        node._panenRafId = null;
      }
    }
    node._panenRafId = requestAnimationFrame(step);
  }

  function sparklineSVG(values, opts) {
    const arr = Array.isArray(values) ? values.map(Number).filter(v => !Number.isNaN(v)) : [];
    const o = Object.assign({
      width: 92,
      height: 26,
      color: '#156142',
      strokeWidth: 1.8,
      fillOpacity: 0.10,
      showDot: true,
    }, opts || {});

    if (arr.length < 2) {
      return `<svg width="${o.width}" height="${o.height}" viewBox="0 0 ${o.width} ${o.height}" aria-hidden="true"></svg>`;
    }

    const min = Math.min(...arr);
    const max = Math.max(...arr);
    const span = max - min || 1;
    const pad = 4;
    const w = o.width - pad * 2;
    const h = o.height - pad * 2;

    const pts = arr.map((v, i) => {
      const x = pad + (i / (arr.length - 1)) * w;
      const y = pad + h - ((v - min) / span) * h;
      return [Number(x.toFixed(1)), Number(y.toFixed(1))];
    });

    const lineD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]},${p[1]}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1][0]},${o.height - 2} L${pts[0][0]},${o.height - 2} Z`;
    const last = pts[pts.length - 1];

    return `
      <svg width="${o.width}" height="${o.height}" viewBox="0 0 ${o.width} ${o.height}" style="display:block;overflow:visible;" aria-hidden="true">
        <path d="${areaD}" fill="${o.color}" fill-opacity="${o.fillOpacity}"></path>
        <path d="${lineD}" fill="none" stroke="${o.color}" stroke-width="${o.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"></path>
        ${o.showDot ? `<circle cx="${last[0]}" cy="${last[1]}" r="2.6" fill="${o.color}"></circle>` : ''}
      </svg>`;
  }

  // ── Horizontal Visual Price-Spread Scale across Brands ──
  function priceRangeBarHTML(brands, activeBrand, opts) {
    const list = Array.isArray(brands) ? brands.filter(b => b && typeof Number(b.price) === 'number' && !Number.isNaN(Number(b.price))) : [];
    if (!list.length) return '';
    const o = Object.assign({ unit: '', compact: false, title: 'Rentang Harga per Merk' }, opts || {});
    const sorted = [...list].sort((a, b) => Number(a.price) - Number(b.price));
    const minP = Number(sorted[0].price);
    const maxP = Number(sorted[sorted.length - 1].price);
    const span = Math.max(1, maxP - minP);
    const diffPct = minP > 0 ? ((maxP - minP) / minP) * 100 : 0;
    const unitClean = o.unit ? '/' + String(o.unit).replace(/^Rp\//i, '') : '';

    const stopsHTML = sorted.map((b, i) => {
      const p = Number(b.price);
      const pct = sorted.length === 1 ? 50 : ((p - minP) / span) * 100;
      const cls = [
        b.is_subsidi ? 'is-subsidi' : '',
        b.is_premium ? 'is-premium' : '',
        (activeBrand && b.brand === activeBrand) ? 'is-active' : '',
      ].filter(Boolean).join(' ');
      const shortName = String(b.brand || '').split('(')[0].trim();
      return `
        <span class="panen-range-stop ${cls}" style="left:${pct.toFixed(1)}%;" title="${shortName}: ${formatRupiah(p)}${unitClean}">
          <span class="panen-range-dot"></span>
        </span>`;
    }).join('');

    const legendHTML = o.compact ? '' : `
      <div class="panen-range-legend">
        ${sorted.map(b => {
          const shortName = String(b.brand || '').split('(')[0].trim();
          const cls = [
            b.is_subsidi ? 'is-subsidi' : '',
            b.is_premium ? 'is-premium' : '',
            (activeBrand && b.brand === activeBrand) ? 'is-active' : '',
          ].filter(Boolean).join(' ');
          return `
            <div class="panen-range-legend-item ${cls}">
              <span class="panen-range-legend-name" title="${b.brand}">${shortName}</span>
              <span class="panen-range-legend-price">${formatRupiah(b.price)}${unitClean}</span>
            </div>`;
        }).join('')}
      </div>`;

    return `
      <div class="panen-range-bar">
        <div class="panen-range-head">
          <span>${o.title}</span>
          <span>Selisih <strong style="color:var(--panen-ink);">${formatRupiah(maxP - minP)}</strong> (${formatPercent(diffPct, false)})</span>
        </div>
        <div class="panen-range-track">
          <div class="panen-range-rail"></div>
          <div class="panen-range-fill"></div>
          ${stopsHTML}
        </div>
        ${legendHTML}
      </div>`;
  }

  function flashElement(el) {
    const node = typeof el === 'string' ? document.querySelector(el) : el;
    if (!node) return;
    node.classList.remove('panen-flash-update');
    void node.offsetWidth;
    node.classList.add('panen-flash-update');
  }

  function initReveals(root) {
    const scope = root || document;
    const targets = scope.querySelectorAll('.panen-reveal');
    if (!targets.length) return;

    if (!('IntersectionObserver' in window) ||
        (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      targets.forEach(el => el.classList.add('is-visible'));
      return;
    }

    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.06, rootMargin: '0px 0px -16px 0px' });

    targets.forEach(el => observer.observe(el));
  }

  // ── Theme Management ──
  function getTheme() {
    return document.documentElement.getAttribute('data-theme') || 'light';
  }

  function setTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem('panen-theme', t); } catch (_) {}
    const icon = document.querySelector('#panenThemeBtn i');
    if (icon) icon.className = t === 'dark' ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
    window.dispatchEvent(new CustomEvent('panen:theme', { detail: { theme: t } }));
  }

  function initTheme() {
    let saved = 'light';
    try { saved = localStorage.getItem('panen-theme') || 'light'; } catch (_) {}
    setTheme(saved);
  }

  // ── Toast Notifications ──
  function toast(message, type, duration) {
    let container = document.getElementById('panenToastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'panenToastContainer';
      container.className = 'panen-toast-container';
      document.body.appendChild(container);
    }
    const t = type || 'info';
    const iconMap = {
      success: 'fa-circle-check',
      error:   'fa-circle-exclamation',
      warning: 'fa-triangle-exclamation',
      info:    'fa-satellite-dish',
    };
    const el = document.createElement('div');
    el.className = `panen-toast toast-${t}`;
    el.innerHTML = `<i class="fa-solid ${iconMap[t] || iconMap.info}"></i><span>${message}</span>`;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      el.style.transition = 'opacity 0.22s ease, transform 0.22s ease';
      setTimeout(() => el.remove(), 240);
    }, duration || 3200);
  }

  // ── Global Interactive Command Palette (Ctrl+K) ──
  const BASE_CMD_ACTIONS = [
    { group: 'Aksi Cepat', label: 'Bandingkan MinyakKita vs Bimoli', meta: 'Harga & Merk', href: '/prediksi?commodity=Minyak%20Goreng' },
    { group: 'Aksi Cepat', label: 'Buka Peta Papua (Pangan Pokok Sagu)', meta: 'Peta Ketahanan', href: '/peta?province=Papua' },
    { group: 'Aksi Cepat', label: 'Buka Peta NTT (Pangan Pokok Jagung)', meta: 'Peta Ketahanan', href: '/peta?province=Nusa%20Tenggara%20Timur' },
    { group: 'Aksi Cepat', label: 'Optimasi AI Supply Chain SPPG (MBG)', meta: 'Workbench', href: '/supply-chain' },
    { group: 'Aksi Cepat', label: 'Pantau Early Warning System (4-Tier)', meta: 'Dispatch Wire', href: '/ews' },
  ];

  async function ensureCmdIndex() {
    if (state.cmdIndexLoaded) return;
    state.cmdIndexLoaded = true;
    state.cmdItems = [...BASE_CMD_ACTIONS];
    try {
      const [regRes, prcRes] = await Promise.all([
        fetch('/api/staples/regions?include_kabupaten=0').catch(() => null),
        fetch('/api/staples/prices?province=Nasional').catch(() => null),
      ]);
      if (regRes && regRes.ok) {
        const regJson = await regRes.json();
        (regJson.provinces || []).forEach(p => {
          state.cmdItems.push({
            group: 'Provinsi (38)',
            label: p.province,
            meta: `${p.primary_staple} · ${normalizeStatus(p.status)}`,
            href: `/peta?province=${encodeURIComponent(p.province)}`,
          });
        });
      }
      if (prcRes && prcRes.ok) {
        const prcJson = await prcRes.json();
        (prcJson.items || []).forEach(it => {
          state.cmdItems.push({
            group: 'Komoditas (39)',
            label: it.commodity,
            meta: `${it.category_label || it.category} · ${formatRupiah(it.current_price)}`,
            href: `/prediksi?commodity=${encodeURIComponent(it.commodity)}`,
          });
        });
      }
      renderCmdList(document.getElementById('panenCmdInput')?.value || '');
    } catch (_) {}
  }

  function renderCmdList(query) {
    const listEl = document.getElementById('panenCmdList');
    if (!listEl) return;
    const q = String(query || '').trim().toLowerCase();
    const source = state.cmdItems.length ? state.cmdItems : BASE_CMD_ACTIONS;
    const filtered = q
      ? source.filter(it => `${it.label} ${it.meta} ${it.group}`.toLowerCase().includes(q)).slice(0, 18)
      : source.slice(0, 14);

    if (!filtered.length) {
      listEl.innerHTML = `<div style="padding:20px;text-align:center;color:var(--panen-muted);font-size:12.5px;">Tidak ditemukan untuk "${q}".</div>`;
      return;
    }

    state.cmdActiveIdx = Math.min(state.cmdActiveIdx, filtered.length - 1);
    let lastGroup = '';
    let idx = 0;
    listEl.innerHTML = filtered.map(it => {
      const grp = it.group !== lastGroup ? `<div class="panen-cmd-group">${it.group}</div>` : '';
      lastGroup = it.group;
      const activeCls = idx === state.cmdActiveIdx ? 'is-active' : '';
      const row = `
        ${grp}
        <button type="button" class="panen-cmd-item ${activeCls}" data-cmd-idx="${idx}" data-href="${it.href}">
          <span>${it.label}</span>
          <span class="panen-cmd-item-meta">${it.meta}</span>
        </button>`;
      idx += 1;
      return row;
    }).join('');

    listEl.querySelectorAll('.panen-cmd-item').forEach(btn => {
      btn.addEventListener('click', () => {
        window.location.href = btn.dataset.href;
      });
    });
  }

  function mountCommandPalette() {
    if (document.getElementById('panenCmdBackdrop')) return;
    const backdrop = document.createElement('div');
    backdrop.id = 'panenCmdBackdrop';
    backdrop.className = 'panen-cmd-backdrop';
    backdrop.setAttribute('aria-hidden', 'true');
    backdrop.innerHTML = `
      <div class="panen-cmd-dialog" role="dialog" aria-label="Pencarian Cepat PANEN-AI">
        <div class="panen-cmd-input-wrap">
          <i class="fa-solid fa-magnifying-glass"></i>
          <input type="search" id="panenCmdInput" class="panen-cmd-input" placeholder="Cari provinsi (Papua, NTT...), komoditas (Minyak Goreng, Sagu, Merica)..." autocomplete="off">
          <span class="panen-cmd-kbd">ESC</span>
        </div>
        <div class="panen-cmd-list" id="panenCmdList"></div>
        <div class="panen-cmd-footer">
          <span>Navigasi: Panah Atas/Bawah · Enter untuk buka</span>
          <span>PANEN-AI Atlas Index</span>
        </div>
      </div>`;
    document.body.appendChild(backdrop);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeCommandPalette();
    });

    const input = document.getElementById('panenCmdInput');
    input?.addEventListener('input', () => {
      state.cmdActiveIdx = 0;
      renderCmdList(input.value);
    });
    input?.addEventListener('keydown', (e) => {
      const items = document.querySelectorAll('#panenCmdList .panen-cmd-item');
      if (!items.length) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.cmdActiveIdx = (state.cmdActiveIdx + 1) % items.length;
        renderCmdList(input.value);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.cmdActiveIdx = (state.cmdActiveIdx - 1 + items.length) % items.length;
        renderCmdList(input.value);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const active = items[state.cmdActiveIdx] || items[0];
        if (active && active.dataset.href) window.location.href = active.dataset.href;
      }
    });
  }

  function openCommandPalette() {
    mountCommandPalette();
    const bd = document.getElementById('panenCmdBackdrop');
    const inp = document.getElementById('panenCmdInput');
    if (!bd) return;
    bd.classList.add('open');
    bd.setAttribute('aria-hidden', 'false');
    state.cmdActiveIdx = 0;
    renderCmdList(inp ? inp.value : '');
    ensureCmdIndex();
    if (inp) setTimeout(() => inp.focus(), 20);
  }

  function closeCommandPalette() {
    const bd = document.getElementById('panenCmdBackdrop');
    if (!bd) return;
    bd.classList.remove('open');
    bd.setAttribute('aria-hidden', 'true');
  }

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      const bd = document.getElementById('panenCmdBackdrop');
      if (bd && bd.classList.contains('open')) closeCommandPalette();
      else openCommandPalette();
    } else if (e.key === 'Escape') {
      closeCommandPalette();
      document.querySelectorAll('.panen-modal-backdrop.open').forEach(el => closeModal(el));
    }
  });

  // ── Realtime Telemetry Polling ──
  function buildFallbackOverview() {
    const nowIso = new Date().toISOString();
    const wib = formatClockWIB(nowIso);
    return {
      status: 'fallback',
      stream_status: 'CACHED',
      tick_id: 0,
      server_time_iso: nowIso,
      server_time_wib: wib,
      refresh_interval_sec: 15,
      summary: {
        total_provinces: 38,
        total_kabupaten: 514,
        total_commodities: 39,
        total_categories: 7,
        wilayah_levels: 4,
        tier_counts: { Krisis: 1, Siaga: 4, Waspada: 10, Aman: 23 },
        tier_counts_rice_only: { Krisis: 2, Siaga: 8, Waspada: 10, Aman: 18 },
        avg_resilience_score: 72.4,
        active_alerts_count: 12,
        active_sppg_hubs: 152,
        active_farmer_clusters: 380,
        mbg_beneficiaries_covered: 4250000,
        local_staple_coverage_pct: 84.6,
      },
      ticker: [
        { id: 't1', province: 'Nasional', commodity: 'Minyak Goreng', brand: 'MinyakKita (Subsidi 1L)', category_label: 'Minyak, Gula & Tepung', is_primary_staple: false, price: 19600, unit: 'Rp/L', delta_24h_pct: 0.4, forecast_3m_pct: 2.8, status: 'Aman', color: '#156142' },
        { id: 't2', province: 'Nasional', commodity: 'Minyak Goreng', brand: 'Bimoli / SunCo (Premium 1L)', category_label: 'Minyak, Gula & Tepung', is_primary_staple: false, price: 30950, unit: 'Rp/L', delta_24h_pct: 0.9, forecast_3m_pct: 4.1, status: 'Waspada', color: '#A16207' },
        { id: 't3', province: 'Papua', commodity: 'Sagu', brand: 'Sagu Basah Pasar', category_label: 'Pangan Pokok & Karbohidrat', is_primary_staple: true, price: 11200, unit: 'Rp/kg', delta_24h_pct: 0.8, forecast_3m_pct: 2.1, status: 'Aman', color: '#156142' },
        { id: 't4', province: 'Nusa Tenggara Timur', commodity: 'Jagung Pipilan', brand: 'Jagung Pipilan Lokal', category_label: 'Pangan Pokok & Karbohidrat', is_primary_staple: true, price: 7400, unit: 'Rp/kg', delta_24h_pct: 1.9, forecast_3m_pct: 5.4, status: 'Waspada', color: '#A16207' },
        { id: 't5', province: 'Jawa Timur', commodity: 'Tepung Terigu', brand: 'Segitiga Biru', category_label: 'Minyak, Gula & Tepung', is_primary_staple: false, price: 13500, unit: 'Rp/kg', delta_24h_pct: 0.5, forecast_3m_pct: 2.5, status: 'Aman', color: '#156142' },
        { id: 't6', province: 'DKI Jakarta', commodity: 'Tempe Kedelai', brand: 'Tempe Kedelai Lokal', category_label: 'Protein Nabati (Tahu & Tempe)', is_primary_staple: false, price: 16200, unit: 'Rp/kg', delta_24h_pct: 0.7, forecast_3m_pct: 3.0, status: 'Aman', color: '#156142' },
      ],
      alerts: [],
      feeds: [
        { source: 'PIHPS / Panel Harga 4-Level Wilayah', status: 'ONLINE', latency_ms: 42, last_sync_wib: wib },
        { source: 'FSVA Nowcast + BMKG', status: 'ONLINE', latency_ms: 68, last_sync_wib: wib },
        { source: 'SPPG MBG Stock Telemetry', status: 'ONLINE', latency_ms: 35, last_sync_wib: wib },
      ],
    };
  }

  function updateLivePillUI() {
    const pill = document.getElementById('panenLivePill');
    const labelEl = document.getElementById('panenLiveLabel');
    const clockEl = document.getElementById('panenLiveClock');
    if (!pill) return;

    pill.classList.toggle('is-paused', !state.liveEnabled);
    pill.classList.toggle('is-fallback', state.liveEnabled && state.isFallback);

    if (labelEl) {
      labelEl.textContent = !state.liveEnabled ? 'PAUSED' : (state.isFallback ? 'SYNC' : 'LIVE');
    }
    if (clockEl) {
      const rawWib = (state.lastData && state.lastData.server_time_wib)
        ? String(state.lastData.server_time_wib)
        : (state.lastSyncAt ? formatClockWIB(state.lastSyncAt) : formatClockWIB());
      const timeMatch = rawWib.match(/\d{2}:\d{2}(?::\d{2})?/);
      clockEl.textContent = timeMatch ? `${timeMatch[0]} WIB` : rawWib;
      clockEl.title = rawWib;
    }
  }

  function updateGlobalTickerUI(data) {
    const track = document.getElementById('panenGlobalTickerTrack');
    if (!track || !data) return;
    const rawItems = data.ticker || data.ticker_items || [];
    if (!Array.isArray(rawItems) || !rawItems.length) return;

    const renderItem = (item) => {
      if (typeof item === 'string') {
        return `<span class="panen-ticker-item">${item}</span><span class="panen-ticker-sep">/</span>`;
      }
      const prov = item.province ? `${item.province} · ` : '';
      const name = item.commodity || item.label || 'Komoditas';
      const brandTxt = item.brand ? ` (${item.brand})` : '';
      const priceStr = typeof item.price === 'number' ? formatRupiah(item.price) : (item.value || '');
      const f3m = typeof item.forecast_3m_pct === 'number' ? `3B ${formatPercent(item.forecast_3m_pct)}` : (item.delta || '');
      const tier = normalizeStatus(item.status || item.tier || 'Aman');
      const m = STATUS_META[tier];
      const isUp = typeof item.forecast_3m_pct === 'number' ? item.forecast_3m_pct > 0 : String(f3m).startsWith('+');
      return `
        <span class="panen-ticker-item">
          <span style="width:6px;height:6px;border-radius:50%;background:${m.color};display:inline-block;"></span>
          <strong style="color:var(--panen-ink);">${prov}${name}</strong><span style="color:var(--panen-muted);">${brandTxt}</span>
          <span style="color:var(--panen-ink);font-weight:600;">${priceStr}</span>
          ${f3m ? `<span style="color:${isUp ? 'var(--status-krisis)' : 'var(--status-aman)'};font-weight:700;">${f3m}</span>` : ''}
          ${item.is_primary_staple ? `<span style="font-size:9px;padding:1px 4px;border-radius:3px;border:1px solid var(--status-aman-border);color:var(--status-aman-text);">POKOK</span>` : ''}
        </span>
        <span class="panen-ticker-sep">/</span>`;
    };

    const html = rawItems.map(renderItem).join('');
    track.innerHTML = html + html;
  }

  async function refreshRealtime(manual) {
    const btn = document.getElementById('panenRefreshBtn');
    if (btn) btn.classList.add('is-spinning');

    let payload = null;
    try {
      const res = await fetch('/api/realtime/overview', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      payload = await res.json();
      state.isFallback = false;
    } catch (_) {
      payload = state.lastData || buildFallbackOverview();
      state.isFallback = true;
    } finally {
      if (btn) setTimeout(() => btn.classList.remove('is-spinning'), 300);
    }

    state.tickCount += 1;
    state.lastData = payload;
    state.lastSyncAt = payload.server_time_iso || payload.timestamp || payload.updated_at || new Date().toISOString();

    updateLivePillUI();
    updateGlobalTickerUI(payload);

    state.listeners.forEach(fn => {
      try { fn(payload, { manual: !!manual, tick: state.tickCount, isFallback: state.isFallback }); } catch (_) {}
    });
    window.dispatchEvent(new CustomEvent('panen:realtime', {
      detail: { data: payload, manual: !!manual, tick: state.tickCount, isFallback: state.isFallback },
    }));

    return payload;
  }

  function startRealtimePolling(callback, intervalMs) {
    if (typeof callback === 'function') {
      state.listeners.add(callback);
      if (state.lastData) {
        try { callback(state.lastData, { manual: false, tick: state.tickCount, isFallback: state.isFallback }); } catch (_) {}
      }
    }
    if (typeof intervalMs === 'number' && intervalMs >= 3000) {
      state.pollIntervalMs = intervalMs;
    }
    if (state.pollTimer) clearInterval(state.pollTimer);
    if (state.liveEnabled) {
      state.pollTimer = setInterval(() => {
        if (state.liveEnabled && !document.hidden) refreshRealtime(false);
      }, state.pollIntervalMs);
    }
    if (!state.lastData) {
      refreshRealtime(false);
    }
  }

  function onRealtime(callback) {
    if (typeof callback === 'function') {
      state.listeners.add(callback);
      if (state.lastData) {
        try { callback(state.lastData, { manual: false, tick: state.tickCount, isFallback: state.isFallback }); } catch (_) {}
      }
    }
    return () => state.listeners.delete(callback);
  }

  function toggleLive(forceState) {
    state.liveEnabled = typeof forceState === 'boolean' ? forceState : !state.liveEnabled;
    updateLivePillUI();
    if (state.liveEnabled) {
      startRealtimePolling(null, state.pollIntervalMs);
      refreshRealtime(true);
      toast('Telemetry realtime diaktifkan', 'success', 2000);
    } else if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      toast('Auto-refresh dijeda', 'info', 2000);
    }
    return state.liveEnabled;
  }

  // ── Shared Editorial Navbar Shell Injection ──
  function initShell(activePage, options) {
    const opts = Object.assign({
      fullBleed: false,
      showTicker: false,
      pollIntervalMs: 15000,
      onRealtimeUpdate: null,
    }, options || {});

    state.activePage = activePage || 'home';
    document.body.classList.add('panen-body');
    if (opts.fullBleed) {
      document.body.classList.add('panen-fullbleed-body');
    } else {
      document.body.classList.add('panen-bg-topo');
    }

    initTheme();

    if (!document.querySelector('.panen-navbar')) {
      const linksHTML = NAV_ITEMS.map(item => `
        <a class="panen-nav-link ${item.id === state.activePage ? 'active' : ''}" href="${item.href}" data-nav-id="${item.id}">
          <i class="fa-solid ${item.icon}"></i>
          <span>${item.label}</span>
        </a>`).join('');

      const header = document.createElement('header');
      header.className = 'panen-navbar';
      header.innerHTML = `
        <a class="panen-brand" href="/">
          <div class="panen-brand-mark"><i class="fa-solid fa-compass-drafting"></i></div>
          <div class="panen-brand-text">
            <span class="panen-brand-name">PANEN-AI <span class="panen-brand-tag">ATLAS</span></span>
            <span class="panen-brand-sub">Ketahanan Pangan Nusantara</span>
          </div>
        </a>
        <nav class="panen-nav-links" aria-label="Navigasi Utama">
          ${linksHTML}
        </nav>
        <div class="panen-nav-actions">
          <button type="button" class="panen-cmd-trigger" id="panenCmdTrigger" title="Cari provinsi atau komoditas (Ctrl+K)">
            <i class="fa-solid fa-magnifying-glass"></i>
            <span class="panen-cmd-label">Cari</span>
            <span class="panen-cmd-kbd">Ctrl K</span>
          </button>
          <button type="button" class="panen-live-pill" id="panenLivePill" title="Klik untuk jeda atau lanjutkan sinkronisasi realtime">
            <span class="panen-live-dot"></span>
            <span id="panenLiveLabel">LIVE</span>
            <span class="panen-live-clock" id="panenLiveClock">${formatClockWIB()}</span>
          </button>
          <button type="button" class="panen-icon-btn" id="panenRefreshBtn" title="Sinkronkan sekarang" aria-label="Refresh Realtime">
            <i class="fa-solid fa-rotate"></i>
          </button>
          <button type="button" class="panen-icon-btn" id="panenThemeBtn" title="Ubah tema kertas peta / malam" aria-label="Toggle Tema">
            <i class="fa-solid ${getTheme() === 'dark' ? 'fa-sun' : 'fa-moon'}"></i>
          </button>
          <button type="button" class="panen-icon-btn panen-mobile-toggle" id="panenMobileToggle" aria-label="Menu Navigasi">
            <i class="fa-solid fa-bars"></i>
          </button>
        </div>
      `;

      const drawer = document.createElement('div');
      drawer.className = 'panen-mobile-drawer';
      drawer.id = 'panenMobileDrawer';
      drawer.innerHTML = linksHTML;

      document.body.prepend(drawer);
      document.body.prepend(header);

      if (opts.showTicker && !document.getElementById('panenGlobalTicker')) {
        const ticker = document.createElement('div');
        ticker.id = 'panenGlobalTicker';
        ticker.className = 'panen-ticker-bar';
        ticker.innerHTML = `
          <div class="panen-ticker-label"><i class="fa-solid fa-wave-square"></i> WIRE</div>
          <div class="panen-ticker-viewport">
            <div class="panen-ticker-track" id="panenGlobalTickerTrack">
              <span class="panen-ticker-item">Menyinkronkan indeks ketahanan pangan 38 provinsi, 39 komoditas multi-merk &amp; koridor SPPG MBG...</span>
            </div>
          </div>`;
        header.insertAdjacentElement('afterend', ticker);
      }

      document.getElementById('panenCmdTrigger')?.addEventListener('click', openCommandPalette);
      document.getElementById('panenLivePill')?.addEventListener('click', () => toggleLive());
      document.getElementById('panenRefreshBtn')?.addEventListener('click', () => {
        refreshRealtime(true);
        toast('Data realtime diperbarui', 'info', 1800);
      });
      document.getElementById('panenThemeBtn')?.addEventListener('click', () => {
        setTheme(getTheme() === 'dark' ? 'light' : 'dark');
      });
      document.getElementById('panenMobileToggle')?.addEventListener('click', () => {
        drawer.classList.toggle('open');
      });
    }

    state.shellInitialized = true;
    initReveals(document);
    startRealtimePolling(opts.onRealtimeUpdate, opts.pollIntervalMs);
    return state;
  }

  // ── Modal & Brand Pill Helpers ──
  function openModal(idOrEl) {
    const el = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    if (!el) return;
    el.classList.add('open');
    el.setAttribute('aria-hidden', 'false');
    if (!el._panenBackdropWired) {
      el._panenBackdropWired = true;
      el.addEventListener('click', (e) => {
        if (e.target === el) closeModal(el);
      });
    }
  }

  function closeModal(idOrEl) {
    const el = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    if (!el) return;
    el.classList.remove('open');
    el.setAttribute('aria-hidden', 'true');
  }

  function brandPillHTML(label, tier) {
    const t = String(tier || '').toLowerCase();
    const cls = (t.includes('subsidi') || t.includes('ekonomis') || t.includes('lokal') || t.includes('curah'))
      ? 'is-subsidi'
      : ((t.includes('premium') || t.includes('super')) ? 'is-premium' : '');
    return `<span class="panen-brand-pill ${cls}">${label}</span>`;
  }

  global.PanenUI = {
    NAV_ITEMS,
    STATUS_META,
    initShell,
    startRealtimePolling,
    onRealtime,
    refreshRealtime,
    toggleLive,
    getRealtimeData: () => state.lastData,
    normalizeStatus,
    getStatusMeta,
    statusBadgeHTML,
    animateNumber,
    formatNumber,
    formatRupiah,
    formatPercent,
    formatClockWIB,
    sparklineSVG,
    priceRangeBarHTML,
    openCommandPalette,
    closeCommandPalette,
    initReveals,
    flashElement,
    setTheme,
    getTheme,
    toast,
    openModal,
    closeModal,
    brandPillHTML,
  };
})(window);
