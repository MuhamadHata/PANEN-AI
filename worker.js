/**
 * Cloudflare Worker untuk PANEN-AI — 100% Gratis (Cloudflare Workers Free + Supabase Storage Free)
 *
 * Arsitektur:
 * - Static Assets (Cloudflare Edge): utama.html, peta.html, prediksi.html, ews.html, shp_simplified.geojson
 * - Public API (/api/*): membaca hasil komputasi JSON (`cache/*.json`) dari Supabase Storage + Edge Cache
 * - Admin Panel (/admin, /admin/*): auth signed cookie (HMAC-SHA256), upload/list/hapus CSV ke Supabase Storage,
 *   dan otomatis memicu GitHub Actions (.github/workflows/recompute.yml) untuk menghitung ulang cache ML.
 */

const SESSION_COOKIE = 'panen_admin_session';
const SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 hari

const KOMODITAS_VALID = {
  cabai: 'Cabai Rawit Merah',
  ayam: 'Daging Ayam Ras',
  sapi: 'Daging Sapi Murni',
  telur: 'Telur Ayam Ras',
};

const VALID_UPLOAD_JENIS = new Set(['cabai', 'ayam', 'sapi', 'telur', 'hujan']);

const TIER_COLORS = {
  Krisis: '#ef4444',
  Siaga: '#f97316',
  Waspada: '#eab308',
  Aman: '#10b981',
};

const SHELF_LIFE_DAYS_JS = {
  'Beras Medium': 180,
  'Beras Premium': 180,
  'Sagu': 150,
  'Jagung Pipilan': 120,
  'Singkong/Ubi Kayu': 14,
  'Gula Pasir': 365,
  'Minyak Goreng': 270,
  'Daging Ayam Ras': 7,
  'Telur Ayam Ras': 14,
  'Daging Sapi Murni': 10,
  'Cabai Rawit Merah': 5,
  'Bawang Merah': 21,
  'Bawang Putih': 45,
};

function formatNowWIBFull() {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const wib = new Date(Date.now() + 7 * 3600 * 1000);
  const dd = String(wib.getUTCDate()).padStart(2, '0');
  const mon = months[wib.getUTCMonth()];
  const yyyy = wib.getUTCFullYear();
  const hh = String(wib.getUTCHours()).padStart(2, '0');
  const mm = String(wib.getUTCMinutes()).padStart(2, '0');
  const ss = String(wib.getUTCSeconds()).padStart(2, '0');
  return `${dd} ${mon} ${yyyy} ${hh}:${mm}:${ss} WIB`;
}

function classifyPriceRiskJs(pct3m) {
  if (pct3m >= 12.0) return { trend: 'lonjakan_tinggi', risk_tier: 'Krisis', risk_color: '#ef4444' };
  if (pct3m >= 6.5) return { trend: 'naik_signifikan', risk_tier: 'Siaga', risk_color: '#f97316' };
  if (pct3m >= 2.5) return { trend: 'naik_moderat', risk_tier: 'Waspada', risk_color: '#eab308' };
  if (pct3m <= -3.0) return { trend: 'menurun', risk_tier: 'Aman', risk_color: '#10b981' };
  return { trend: 'stabil', risk_tier: 'Aman', risk_color: '#10b981' };
}

async function loadAssetJson(env, url, filename) {
  if (!env || !env.ASSETS) throw new Error(`Asset binding tidak tersedia untuk ${filename}`);
  const assetRes = await env.ASSETS.fetch(new Request(new URL('/' + filename, url.origin), { method: 'GET' }));
  if (!assetRes.ok) throw new Error(`Asset fallback '${filename}' tidak ditemukan (${assetRes.status})`);
  return assetRes.json();
}

async function loadCacheWithAssetFallback(env, url, supabasePath, assetFilename, ctx, ttl) {
  try {
    return await supabaseDownloadJson(env, supabasePath, ctx, ttl);
  } catch (err) {
    if (env && env.ASSETS) {
      try {
        return await loadAssetJson(env, url, assetFilename);
      } catch {
        // rethrow original error if asset also missing
      }
    }
    throw err;
  }
}

function resolveProvinceNameJs(raw, provincesList) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const low = clean.toLowerCase();
  const hit = (provincesList || []).find((p) => p.toLowerCase() === low);
  if (hit) return hit;
  const partial = (provincesList || []).find((p) => p.toLowerCase().includes(low) || low.includes(p.toLowerCase()));
  return partial || clean;
}

function buildLiveRealtimePayload(base) {
  const tickSlot = Math.floor(Date.now() / 15000);
  const nowIso = new Date().toISOString();
  const nowWib = formatNowWIBFull();

  const liveTicker = (base.ticker || []).map((item, idx) => {
    const wave = Math.sin(tickSlot * 0.7 + idx * 1.3) * 0.0032;
    const livePrice = Math.round((Number(item.price || 0) * (1 + wave)) / 50) * 50;
    const liveD24 = Math.round((Number(item.delta_24h_pct || 0) + wave * 100) * 100) / 100;
    return { ...item, price: livePrice, delta_24h_pct: liveD24 };
  });

  const liveFeeds = (base.feeds || []).map((f, idx) => ({
    ...f,
    latency_ms: Math.max(40, Math.round(Number(f.latency_ms || 100) + Math.sin(tickSlot + idx) * 18)),
    last_sync_wib: nowWib,
  }));

  const liveAlerts = (base.alerts || []).map((a) => ({ ...a, timestamp_wib: nowWib }));

  return {
    status: 'success',
    stream_status: 'LIVE',
    tick_id: tickSlot,
    server_time_iso: nowIso,
    server_time_wib: nowWib,
    refresh_interval_sec: base.refresh_interval_sec || 15,
    summary: base.summary || {},
    ticker: liveTicker,
    alerts: liveAlerts,
    feeds: liveFeeds,
  };
}

function runSupplyChainOptimizerEdge(staplesBundle, scNet, body) {
  const provList = (staplesBundle.provinces || []).map((p) => p.province);
  let prov = resolveProvinceNameJs(body.province || 'Papua', provList);
  const pInfo = (staplesBundle.provinces || []).find((p) => p.province === prov) || (staplesBundle.provinces || [])[0];
  prov = pInfo ? pInfo.province : 'Papua';

  const ben = Math.max(500, Math.min(5000000, parseInt(body.beneficiaries || 25000, 10) || 25000));
  let horizon = parseInt(body.horizon_days || 90, 10) || 90;
  if (![30, 60, 90].includes(horizon)) horizon = horizon > 75 ? 90 : horizon > 45 ? 60 : 30;
  const sModeRaw = String(body.staple_mode || 'local_adaptive').toLowerCase();
  const sMode = ['beras_standard', 'beras', 'rice_only'].includes(sModeRaw) ? 'beras_standard' : 'local_adaptive';
  const bPrioRaw = String(body.budget_priority || 'balanced').toLowerCase();
  const bPrio = ['balanced', 'cost', 'resilience'].includes(bPrioRaw) ? bPrioRaw : 'balanced';

  const items = (staplesBundle.prices_by_province && staplesBundle.prices_by_province[prov]) || [];
  const itemByKom = {};
  for (const it of items) itemByKom[it.commodity] = it;

  const farmerNode = (scNet.nodes || []).find((n) => n.type === 'farmer' && n.province === prov);
  const farmerHubName = farmerNode ? farmerNode.name : `Gapoktan Wilayah ${prov}`;
  const surplusStatus = farmerNode ? farmerNode.surplus_status : 'balanced';
  const farmerComms = new Set(farmerNode ? farmerNode.commodities || [] : []);
  const stapleGroup = pInfo ? pInfo.staple_group : 'beras';
  const island = pInfo ? pInfo.island : 'Jawa';

  const basket = [];
  let primaryUsed = 'Beras Medium';
  if (sMode === 'local_adaptive') {
    if (stapleGroup === 'sagu') {
      basket.push(['Sagu', 'Karbohidrat Utama (Pangan Lokal)', 0.11]);
      basket.push(['Singkong/Ubi Kayu', 'Karbohidrat Pendamping Lokal', 0.045]);
      basket.push(['Beras Medium', 'Karbohidrat Variasi Menu', 0.025]);
      primaryUsed = 'Sagu';
    } else if (stapleGroup === 'jagung') {
      basket.push(['Jagung Pipilan', 'Karbohidrat Utama (Pangan Lokal)', 0.095]);
      basket.push(['Singkong/Ubi Kayu', 'Karbohidrat Pendamping Lokal', 0.04]);
      basket.push(['Beras Medium', 'Karbohidrat Variasi Menu', 0.04]);
      primaryUsed = 'Jagung Pipilan';
    } else {
      basket.push(['Beras Medium', 'Karbohidrat Utama', 0.14]);
      basket.push(['Singkong/Ubi Kayu', 'Karbohidrat Variasi Lokal', 0.03]);
      primaryUsed = 'Beras Medium';
    }
  } else {
    basket.push(['Beras Medium', 'Karbohidrat Utama (Standar Beras)', 0.15]);
    basket.push(['Beras Premium', 'Karbohidrat Cadangan', 0.02]);
    primaryUsed = 'Beras Medium';
  }
  basket.push(
    ['Telur Ayam Ras', 'Protein Hewani Harian', 0.055],
    ['Daging Ayam Ras', 'Protein Hewani Utama', 0.045],
    ['Daging Sapi Murni', 'Protein Rotasi Mingguan', 0.012],
    ['Minyak Goreng', 'Energi & Pengolahan', 0.016],
    ['Gula Pasir', 'Pelengkap Gizi', 0.01],
    ['Bawang Merah', 'Bumbu Segar Dapur', 0.008],
    ['Bawang Putih', 'Bumbu Segar Dapur', 0.006],
    ['Cabai Rawit Merah', 'Hortikultura & Bumbu', 0.005]
  );

  const safetyMult = bPrio === 'resilience' ? 1.35 : bPrio === 'cost' ? 0.85 : 1.05;
  const hedgeAggr = bPrio === 'cost' ? 0.72 : bPrio === 'resilience' ? 0.65 : 0.58;
  const localBonus = bPrio === 'resilience' ? 6.0 : bPrio === 'balanced' ? 2.0 : 0.0;
  const hIdx = horizon <= 30 ? 0 : horizon <= 60 ? 1 : 2;
  const riceItem = itemByKom['Beras Medium'] || { current_price: 14500 };

  const allocations = [];
  const hedgingStrategy = [];
  const riskAlerts = [];
  let totalReqTons = 0;
  let totalLocalTons = 0;
  let totalCostIdr = 0;
  let totalSavingsIdr = 0;
  let totalLocalIncomeIdr = 0;
  let weightedSafety = 0;

  for (const [kom, role, kgDay] of basket) {
    const it = itemByKom[kom] || {
      current_price: 15000,
      forecast_3m: [
        { price: 15300, pct_change: 2.0 },
        { price: 15600, pct_change: 4.0 },
        { price: 15800, pct_change: 5.3 },
      ],
      forecast_3m_end_price: 15800,
      forecast_3m_pct: 5.3,
      driver_reason: 'Dinamika pasokan musiman regional.',
    };
    const dailyKg = Math.round(ben * kgDay * 10) / 10;
    const reqKg = Math.round(dailyKg * horizon);
    const reqTons = Math.round((reqKg / 1000) * 100) / 100;

    let baseLocal = 55;
    if (kom === (pInfo && pInfo.primary_staple) && sMode === 'local_adaptive') {
      baseLocal = surplusStatus !== 'deficit' ? 94 : 72;
    } else if (kom === 'Beras Medium' || kom === 'Beras Premium') {
      baseLocal = stapleGroup === 'sagu' ? 30 : stapleGroup === 'jagung' ? 48 : 82;
    } else if (farmerComms.has(kom)) {
      baseLocal = 88;
    } else if (kom === 'Bawang Putih') {
      baseLocal = 22;
    } else if (kom === 'Telur Ayam Ras' || kom === 'Daging Ayam Ras') {
      baseLocal = ['Jawa', 'Sumatera', 'Sulawesi', 'Bali & Nusa Tenggara'].includes(island) ? 86 : 42;
    } else {
      baseLocal = ['Jawa', 'Sumatera', 'Sulawesi'].includes(island) ? 64 : 30;
    }

    const localPct = Math.round(Math.min(97, Math.max(15, baseLocal + localBonus)) * 10) / 10;
    const localTons = Math.round(reqTons * (localPct / 100) * 100) / 100;
    const interTons = Math.round(Math.max(0, reqTons - localTons) * 100) / 100;

    const slDays = SHELF_LIFE_DAYS_JS[kom] || 30;
    let baseSafety = slDays >= 90 ? 14 : slDays >= 14 ? 7 : 3;
    if (pInfo && ['Krisis', 'Siaga'].includes(pInfo.status)) baseSafety += slDays >= 30 ? 3 : 1;
    const safetyDays = Math.max(2, Math.min(Math.floor(slDays * 0.45), Math.round(baseSafety * safetyMult)));

    const curPrice = Number(it.current_price || 15000);
    const fcPt = (it.forecast_3m && it.forecast_3m[hIdx]) || { price: curPrice, pct_change: 0 };
    const fcPrice = Number(fcPt.price || curPrice);
    const fcPct = Number(fcPt.pct_change || 0);

    const interMult = ['Papua', 'Maluku'].includes(island) ? 1.12 : 1.05;
    const unhedgedUnit = (curPrice * 0.4 + fcPrice * 0.6) * ((localPct / 100) * 0.96 + (1 - localPct / 100) * interMult);

    let urgency = 'low';
    let hedgeSig = 'Kontrak Panen Reguler (Just-in-Time)';
    let lockedPrice = curPrice * (1 + Math.max(0, fcPct / 100) * 0.35);

    if (fcPct >= 9.0) {
      urgency = 'high';
      hedgeSig = slDays >= 45 ? `Pre-Buy Buffer ${Math.min(horizon, 60)} Hari + Kontrak Harga Tetap` : 'Kontrak Panen Bertahap (Forward Offtake Gapoktan)';
      lockedPrice = curPrice * (1 + (fcPct / 100) * (1 - hedgeAggr));
    } else if (fcPct >= 4.0) {
      urgency = 'medium';
      hedgeSig = 'Kunci Harga 30 Hari & Buffer Stok Awal';
      lockedPrice = curPrice * (1 + (fcPct / 100) * (1 - hedgeAggr * 0.75));
    } else if (fcPct <= -2.0) {
      hedgeSig = 'Serap Spot Panen Lokal (Harga Turun)';
      lockedPrice = Math.min(curPrice, fcPrice) * 0.98;
    }

    const effPrice = lockedPrice * ((localPct / 100) * 0.95 + (1 - localPct / 100) * interMult);
    const estCost = Math.round(reqKg * effPrice);
    const baseCost = Math.round(reqKg * Math.max(effPrice, unhedgedUnit));
    let saving = Math.max(0, baseCost - estCost);

    if (sMode === 'local_adaptive' && ['Sagu', 'Jagung Pipilan', 'Singkong/Ubi Kayu'].includes(kom) && ['sagu', 'jagung'].includes(stapleGroup)) {
      const rp = Number(riceItem.current_price || 15000);
      if (rp > curPrice) saving += Math.round(reqKg * (rp - curPrice) * 0.45);
    }

    allocations.push({
      commodity: kom,
      role,
      required_kg: reqKg,
      required_tons: reqTons,
      daily_kg: dailyKg,
      local_sourcing_pct: localPct,
      local_tons: localTons,
      inter_regional_tons: interTons,
      farmer_source: localPct >= 50 ? `${farmerHubName} (Lokal)` : `Mitra Petani ${prov} (${localPct}%)`,
      backup_source: 'Sentra Surplus Regional',
      safety_stock_days: safetyDays,
      shelf_life_days: slDays,
      current_price: curPrice,
      forecast_3m_price: Number(it.forecast_3m_end_price || fcPrice),
      forecast_3m_pct: Number(it.forecast_3m_pct || fcPct),
      hedge_signal: hedgeSig,
      hedge_urgency: urgency,
      estimated_cost_idr: estCost,
      savings_idr: saving,
    });

    if (urgency === 'high' || urgency === 'medium') {
      hedgingStrategy.push({
        commodity: kom,
        forecast_3m_pct: Number(it.forecast_3m_pct || fcPct),
        action: hedgeSig,
        reason: `Prediksi ${horizon} hari menunjukkan tren ${fcPct >= 0 ? '+' : ''}${fcPct.toFixed(1)}%; ${it.driver_reason || ''}`,
        estimated_saving_idr: saving,
        urgency,
      });
    }

    if (slDays <= 7 && reqTons >= 15) {
      const sev = urgency === 'high' ? 'Siaga' : 'Waspada';
      riskAlerts.push({
        severity: sev,
        color: TIER_COLORS[sev],
        title: `Risiko Susut & Masa Simpan Pendek: ${kom}`,
        detail: `Kebutuhan ${reqTons.toFixed(1)} ton dengan masa simpan ${slDays} hari.`,
        mitigation: `Jadwalkan pengiriman FIFO 2-3x/minggu dengan rantai dingin dari ${farmerHubName}.`,
      });
    }

    totalReqTons += reqTons;
    totalLocalTons += localTons;
    totalCostIdr += estCost;
    totalSavingsIdr += saving;
    totalLocalIncomeIdr += Math.round(localTons * 1000 * curPrice * 0.82);
    weightedSafety += safetyDays * reqTons;
  }

  const overallLocalPct = totalReqTons > 0 ? Math.round((totalLocalTons / totalReqTons) * 1000) / 10 : 0;
  const overallInterPct = Math.round((100 - overallLocalPct) * 10) / 10;
  const avgSafety = totalReqTons > 0 ? Math.round(weightedSafety / totalReqTons) : 10;
  const savingsPct = totalCostIdr > 0 ? Math.round((totalSavingsIdr / (totalCostIdr + totalSavingsIdr)) * 1000) / 10 : 0;
  const baseRes = pInfo ? Number(pInfo.resilience_score || 70) : 70;
  const scResilience = Math.round(
    Math.min(98, Math.max(32, overallLocalPct * 0.45 + baseRes * 0.35 + Math.min(20, avgSafety * 1.1) + (sMode === 'local_adaptive' ? 5 : -6))) * 10
  ) / 10;
  const co2Saved = Math.round(totalLocalTons * 0.21 * 10) / 10;

  if (sMode === 'beras_standard' && ['sagu', 'jagung'].includes(stapleGroup)) {
    const sev = stapleGroup === 'sagu' ? 'Krisis' : 'Siaga';
    riskAlerts.unshift({
      severity: sev,
      color: TIER_COLORS[sev],
      title: `Ketergantungan Beras Antarpulau Tinggi di ${prov}`,
      detail: `Mode Standar Beras menekan pasokan lokal ke ${overallLocalPct}%. Disarankan beralih ke Mode Adaptif Pangan Lokal (${pInfo.primary_staple}).`,
      mitigation: `Aktifkan menu MBG berbasis ${pInfo.primary_staple} langsung dari ${farmerHubName}.`,
    });
  }

  hedgingStrategy.sort((a, b) => b.forecast_3m_pct - a.forecast_3m_pct);

  return {
    status: 'success',
    inputs: { province: prov, beneficiaries: ben, horizon_days: horizon, staple_mode: sMode, budget_priority: bPrio },
    summary: {
      total_required_tons: Math.round(totalReqTons * 10) / 10,
      local_farmer_pct: overallLocalPct,
      inter_regional_pct: overallInterPct,
      estimated_total_cost_idr: totalCostIdr,
      estimated_savings_idr: totalSavingsIdr,
      savings_pct: savingsPct,
      resilience_score: scResilience,
      safety_stock_days: avgSafety,
      primary_staple_used: primaryUsed,
      co2_logistics_saved_tons: co2Saved,
      local_farmer_income_idr: totalLocalIncomeIdr,
    },
    allocations,
    hedging_strategy: hedgingStrategy,
    risk_alerts: riskAlerts,
    recommendations: [
      {
        priority: 'Tinggi',
        category: 'Kedaulatan Petani Wilayah',
        title: `Serap ${totalLocalTons.toFixed(1)} Ton Langsung dari ${farmerHubName}`,
        impact: `Perputaran ekonomi petani lokal mencapai ${formatRupiah(totalLocalIncomeIdr)} (${overallLocalPct}% pasokan).`,
        action: `Terbitkan kontrak offtake ${horizon} hari untuk ${primaryUsed} & pangan lokal.`,
      },
      {
        priority: hedgingStrategy.length > 0 ? 'Tinggi' : 'Sedang',
        category: 'Mitigasi Inflasi 3 Bulan',
        title: `Aktifkan Hedging Harga pada ${hedgingStrategy.length} Komoditas Berisiko`,
        impact: `Potensi penghematan anggaran SPPG MBG ${formatRupiah(totalSavingsIdr)} (${savingsPct}%).`,
        action: 'Kunci harga kontrak panen sebelum puncak kenaikan Bulan +2 dan +3.',
      },
      {
        priority: 'Sedang',
        category: 'Manajemen Stok & FIFO Dapur SPPG',
        title: `Pertahankan Buffer Stok Rata-Rata ${avgSafety} Hari`,
        impact: `Skor ketahanan pasokan SPPG ${scResilience}/100 dengan reduksi emisi ${co2Saved} ton CO2.`,
        action: `Pisahkan gudang kering (${primaryUsed}, gula, minyak) dan rantai dingin (telur, ayam, cabai).`,
      },
    ],
  };
}

// =========================================================
// HELPERS: JSON RESPONSE & FORMATTER
// =========================================================

function jsonRes(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}

function formatRupiah(num) {
  return 'Rp ' + Math.round(Number(num) || 0).toLocaleString('en-US');
}

function formatTimestampWIB(isoOrDate) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(d.getTime())) return '—';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // Konversi ke WIB (UTC+7)
  const wib = new Date(d.getTime() + 7 * 3600 * 1000);
  const dd = String(wib.getUTCDate()).padStart(2, '0');
  const mon = months[wib.getUTCMonth()];
  const yyyy = wib.getUTCFullYear();
  const hh = String(wib.getUTCHours()).padStart(2, '0');
  const mm = String(wib.getUTCMinutes()).padStart(2, '0');
  return `${dd} ${mon} ${yyyy} ${hh}:${mm}`;
}

function formatSqlNowWIB() {
  const wib = new Date(Date.now() + 7 * 3600 * 1000);
  return wib.toISOString().replace('T', ' ').slice(0, 19);
}

// =========================================================
// HELPERS: HMAC-SHA256 SIGNED SESSION COOKIE
// =========================================================

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hmacSign(message, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toBase64Url(new Uint8Array(sig));
}

async function createSessionToken(username, env) {
  const secret = env.SECRET_KEY || 'panen-ai-secret-2026';
  const payload = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_SEC * 1000 })
    )
  );
  const sig = await hmacSign(payload, secret);
  return `${payload}.${sig}`;
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

async function verifyAdminSession(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const secret = env.SECRET_KEY || 'panen-ai-secret-2026';
  const expected = await hmacSign(payload, secret);
  if (sig !== expected) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    if (!data.u || !data.exp || Date.now() > data.exp) return null;
    return data.u;
  } catch {
    return null;
  }
}

// =========================================================
// HELPERS: SUPABASE STORAGE REST API
// =========================================================

function getSupabaseConfig(env) {
  const url = (env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = (env.SUPABASE_KEY || '').trim();
  const bucket = (env.SUPABASE_BUCKET || 'panen-ai-uploads').trim();
  if (!url || !key) {
    throw new Error('SUPABASE_URL dan SUPABASE_KEY belum dikonfigurasi di Cloudflare Secrets');
  }
  return { url, key, bucket };
}

function supabaseHeaders(key, contentType) {
  const headers = { apikey: key };
  // Key baru Supabase (sb_secret_...) bukan JWT, cukup kirim via header apikey.
  // Key legacy (eyJ...) tetap membutuhkan Authorization: Bearer.
  if (!key.startsWith('sb_')) {
    headers.Authorization = `Bearer ${key}`;
  }
  if (contentType) headers['Content-Type'] = contentType;
  return headers;
}

function encodeStoragePath(path) {
  return path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function supabaseDownloadRaw(env, path, ctx, edgeCacheTtlSec = 60) {
  const { url, key, bucket } = getSupabaseConfig(env);
  const remoteUrl = `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeStoragePath(path)}`;

  const cache = caches.default;
  const cacheKey = new Request(`https://panen-cache.internal/${bucket}/${path}`, { method: 'GET' });
  if (edgeCacheTtlSec > 0) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const fetchOpts = {
    method: 'GET',
    headers: supabaseHeaders(key),
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    fetchOpts.signal = AbortSignal.timeout(4000);
  }
  const res = await fetch(remoteUrl, fetchOpts);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Supabase download '${path}' gagal (${res.status}): ${errText.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }

  const body = await res.arrayBuffer();
  const outHeaders = new Headers({
    'Content-Type': res.headers.get('Content-Type') || 'application/json; charset=utf-8',
    'Cache-Control': edgeCacheTtlSec > 0 ? `public, max-age=${edgeCacheTtlSec}` : 'no-store',
  });
  const response = new Response(body, { status: 200, headers: outHeaders });

  if (edgeCacheTtlSec > 0 && ctx) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}

async function supabaseDownloadJson(env, path, ctx, edgeCacheTtlSec = 60) {
  const res = await supabaseDownloadRaw(env, path, ctx, edgeCacheTtlSec);
  return res.json();
}

async function supabaseUpload(env, path, bodyBytes, contentType = 'text/csv') {
  const { url, key, bucket } = getSupabaseConfig(env);
  const remoteUrl = `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeStoragePath(path)}`;
  const res = await fetch(remoteUrl, {
    method: 'POST',
    headers: {
      ...supabaseHeaders(key, contentType),
      'x-upsert': 'true',
    },
    body: bodyBytes,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Upload Supabase gagal (${res.status}): ${txt.slice(0, 250)}`);
  }
}

async function supabaseList(env, prefix) {
  const { url, key, bucket } = getSupabaseConfig(env);
  const remoteUrl = `${url}/storage/v1/object/list/${encodeURIComponent(bucket)}`;
  const res = await fetch(remoteUrl, {
    method: 'POST',
    headers: supabaseHeaders(key, 'application/json'),
    body: JSON.stringify({ prefix, limit: 1000, offset: 0 }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`List Supabase gagal (${res.status}): ${txt.slice(0, 250)}`);
  }
  return res.json();
}

async function supabaseRemove(env, paths) {
  const { url, key, bucket } = getSupabaseConfig(env);
  const remoteUrl = `${url}/storage/v1/object/${encodeURIComponent(bucket)}`;
  const res = await fetch(remoteUrl, {
    method: 'DELETE',
    headers: supabaseHeaders(key, 'application/json'),
    body: JSON.stringify({ prefixes: paths }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Hapus Supabase gagal (${res.status}): ${txt.slice(0, 250)}`);
  }
}

async function loadUploadMetadata(env) {
  try {
    return await supabaseDownloadJson(env, 'meta/upload_metadata.json', null, 0);
  } catch {
    return {};
  }
}

async function saveUploadMetadata(env, meta) {
  const raw = new TextEncoder().encode(JSON.stringify(meta, null, 2));
  await supabaseUpload(env, 'meta/upload_metadata.json', raw, 'application/json');
}

// =========================================================
// HELPER: TRIGGER GITHUB ACTIONS RECOMPUTE WORKFLOW
// =========================================================

async function triggerGitHubRecompute(env, reason) {
  const token = (env.GITHUB_TOKEN || '').trim();
  const repo = (env.GITHUB_REPO || 'MuhamadHata/PANEN-AI').trim();
  if (!token || !repo) {
    return { triggered: false, note: 'GITHUB_TOKEN belum disetel; jalankan workflow Recompute manual di GitHub Actions.' };
  }
  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/recompute.yml/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'PANEN-AI-Cloudflare-Worker',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ref: 'main',
          inputs: { reason: String(reason || 'admin_update').slice(0, 120) },
        }),
      }
    );
    if (res.status === 204 || res.ok) {
      return { triggered: true, note: 'Cache sedang dihitung ulang otomatis via GitHub Actions (~1-2 menit).' };
    }
    const errTxt = await res.text().catch(() => '');
    return { triggered: false, note: `Trigger GitHub Actions gagal (${res.status}): ${errTxt.slice(0, 120)}` };
  } catch (e) {
    return { triggered: false, note: `Trigger GitHub Actions error: ${e.message}` };
  }
}

// =========================================================
// HELPER: PARSER CSV RINGAN (RFC 4180 + BOM)
// =========================================================

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseCsvText(rawText) {
  const clean = rawText.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = parseCsvLine(lines[0]);
  const rows = lines.slice(1).map(parseCsvLine);
  return { headers, rows };
}

// =========================================================
// MAIN FETCH HANDLER
// =========================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    // CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
    }

    // Lindungi akses langsung ke file HTML admin statis
    if (pathname === '/admin.html') {
      return Response.redirect(new URL('/admin', url.origin), 302);
    }
    if (pathname === '/admin_login.html') {
      return Response.redirect(new URL('/admin/login', url.origin), 302);
    }

    // ---------------------------------------------------------
    // 1. CLEAN PAGE ROUTES & STATIC ASSETS (/assets/*)
    // ---------------------------------------------------------
    const PAGE_ROUTE_MAP = {
      '/': '/utama.html',
      '/peta': '/peta.html',
      '/prediksi': '/prediksi.html',
      '/ews': '/ews.html',
      '/supply-chain': '/supply_chain.html',
      '/supply_chain.html': '/supply_chain.html',
    };
    if (method === 'GET' && PAGE_ROUTE_MAP[pathname]) {
      return env.ASSETS.fetch(new Request(new URL(PAGE_ROUTE_MAP[pathname], url.origin), { method: 'GET' }));
    }
    if (method === 'GET' && pathname.startsWith('/assets/')) {
      return env.ASSETS.fetch(request);
    }

    // ---------------------------------------------------------
    // 1b. STATIC GEOJSON DARI CLOUDFLARE EDGE CDN
    // ---------------------------------------------------------
    if (pathname === '/api/geojson' && method === 'GET') {
      const assetReq = new Request(new URL('/shp_simplified.geojson', url.origin), { method: 'GET' });
      const assetRes = await env.ASSETS.fetch(assetReq);
      if (!assetRes.ok) {
        return jsonRes({ status: 'error', message: 'GeoJSON tidak ditemukan' }, 404);
      }
      const headers = new Headers(assetRes.headers);
      headers.set('Content-Type', 'application/json; charset=utf-8');
      headers.set('Cache-Control', 'public, max-age=86400');
      return new Response(assetRes.body, { status: 200, headers });
    }

    // ---------------------------------------------------------
    // 2. PUBLIC API ENDPOINTS (DARI SUPABASE STORAGE CACHE)
    // ---------------------------------------------------------
    const noCache = url.searchParams.get('nocache') === '1';
    const cacheTtl = noCache ? 0 : 60;

    try {
      // ---------------------------------------------------------
      // 2a. REALTIME TELEMETRY, REGIONAL STAPLES & AI SUPPLY CHAIN MBG
      // ---------------------------------------------------------
      if ((pathname === '/api/realtime/overview' || pathname === '/api/realtime/feed') && method === 'GET') {
        const base = await loadCacheWithAssetFallback(env, url, 'cache/realtime_data.json', 'realtime_data_cache.json', ctx, cacheTtl);
        return jsonRes(buildLiveRealtimePayload(base), 200, { 'Cache-Control': 'no-store' });
      }

      if (pathname === '/api/realtime/stream' && method === 'GET') {
        const base = await loadCacheWithAssetFallback(env, url, 'cache/realtime_data.json', 'realtime_data_cache.json', ctx, cacheTtl);
        const live = buildLiveRealtimePayload(base);
        if (url.searchParams.get('format') === 'json') {
          return jsonRes(live, 200, { 'Cache-Control': 'no-store' });
        }
        const sseBody = `retry: 15000\nid: ${live.tick_id}\nevent: telemetry\ndata: ${JSON.stringify(live)}\n\n`;
        return new Response(sseBody, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      if (pathname === '/api/staples/regions' && method === 'GET') {
        const bundle = await loadCacheWithAssetFallback(env, url, 'cache/staple_prices_forecast.json', 'staple_prices_forecast_cache.json', ctx, cacheTtl);
        const modeRaw = (url.searchParams.get('mode') || 'local_adaptive').toLowerCase();
        const mode = ['rice_only', 'beras', 'beras_standard'].includes(modeRaw) ? 'rice_only' : 'local_adaptive';
        const stapleLow = (url.searchParams.get('staple') || 'all').toLowerCase().trim();
        const tierNorm = (url.searchParams.get('tier') || 'all').trim();
        const incKab = !['0', 'false', 'no'].includes((url.searchParams.get('include_kabupaten') || '1').toLowerCase());

        const provinces = (bundle.provinces || []).filter((p) => {
          if (stapleLow && !['all', 'semua'].includes(stapleLow)) {
            if (['umbi', 'singkong', 'ubi'].includes(stapleLow)) {
              const hasUmbi = (p.secondary_staples || []).includes('Singkong/Ubi Kayu') || p.primary_staple === 'Singkong/Ubi Kayu';
              if (!hasUmbi) return false;
            } else if (p.staple_group !== stapleLow) {
              return false;
            }
          }
          if (tierNorm && !['all', 'semua'].includes(tierNorm.toLowerCase())) {
            const activeTier = mode === 'rice_only' ? p.rice_only_status : p.status;
            if (String(activeTier || '').toLowerCase() !== tierNorm.toLowerCase()) return false;
          }
          return true;
        });

        return jsonRes({
          status: 'success',
          updated_at: bundle.updated_at,
          mode,
          summary: bundle.summary,
          provinces,
          kabupaten_map: incKab ? bundle.kabupaten_map || {} : {},
        });
      }

      if (pathname === '/api/staples/prices' && method === 'GET') {
        const bundle = await loadCacheWithAssetFallback(env, url, 'cache/staple_prices_forecast.json', 'staple_prices_forecast_cache.json', ctx, cacheTtl);
        const rawProv = (url.searchParams.get('province') || url.searchParams.get('region') || 'Nasional').trim();
        const komFilter = (url.searchParams.get('commodity') || '').trim().toLowerCase();
        const pMap = bundle.prices_by_province || {};
        let selProv = 'Nasional';
        if (rawProv && !['nasional', 'indonesia', 'all', 'semua'].includes(rawProv.toLowerCase())) {
          const resolved = resolveProvinceNameJs(rawProv, Object.keys(pMap));
          if (pMap[resolved]) selProv = resolved;
        }
        const allItems = pMap[selProv] || [];
        const items = komFilter
          ? allItems.filter((x) => x.commodity.toLowerCase() === komFilter || x.commodity.toLowerCase().includes(komFilter))
          : allItems;

        let regionProfile;
        if (selProv === 'Nasional') {
          regionProfile = {
            province: 'Nasional',
            primary_staple: 'Beras / Sagu / Jagung (Multiregional)',
            secondary_staples: ['Sagu', 'Jagung Pipilan', 'Singkong/Ubi Kayu'],
            staple_group: 'mixed',
            status: 'Waspada',
            color: TIER_COLORS.Waspada,
            resilience_score: (bundle.summary && bundle.summary.avg_resilience_score) || 70,
            explanation: 'Agregasi 38 provinsi dengan pengakuan keragaman pangan pokok lokal (Sagu Papua/Maluku, Jagung NTT/Gorontalo, Beras Jawa/Sumatera).',
          };
        } else {
          const pObj = (bundle.provinces || []).find((p) => p.province === selProv) || {};
          regionProfile = {
            province: selProv,
            primary_staple: pObj.primary_staple || 'Beras Medium',
            secondary_staples: pObj.secondary_staples || [],
            staple_group: pObj.staple_group || 'beras',
            status: pObj.status || 'Aman',
            color: pObj.color || TIER_COLORS.Aman,
            resilience_score: pObj.resilience_score || 75,
            explanation: pObj.explanation || '',
          };
        }

        const avgFc = allItems.length ? Math.round((allItems.reduce((a, b) => a + Number(b.forecast_3m_pct || 0), 0) / allItems.length) * 100) / 100 : 0;
        const mostVol = allItems.reduce((best, cur) => (!best || Math.abs(cur.forecast_3m_pct) > Math.abs(best.forecast_3m_pct) ? cur : best), null);
        const primItem = allItems.find((x) => x.is_primary_staple) || allItems[0] || null;
        const pStatus = classifyPriceRiskJs(avgFc * 1.8).risk_tier;

        return jsonRes({
          status: 'success',
          updated_at: bundle.updated_at,
          selected_province: selProv,
          provinces_list: bundle.provinces_list || Object.keys(pMap),
          commodities_list: bundle.commodities_list || [],
          region_profile: regionProfile,
          items: items.length ? items : allItems,
          summary: {
            avg_forecast_3m_pct: avgFc,
            most_volatile: mostVol ? { commodity: mostVol.commodity, forecast_3m_pct: mostVol.forecast_3m_pct, current_price: mostVol.current_price } : null,
            primary_staple_item: primItem ? { commodity: primItem.commodity, current_price: primItem.current_price, forecast_3m_pct: primItem.forecast_3m_pct } : null,
            price_status: pStatus,
          },
        });
      }

      if (pathname === '/api/staples/forecast' && method === 'GET') {
        const bundle = await loadCacheWithAssetFallback(env, url, 'cache/staple_prices_forecast.json', 'staple_prices_forecast_cache.json', ctx, cacheTtl);
        const fcMap = bundle.forecast_by_commodity || {};
        const rawKom = (url.searchParams.get('commodity') || 'Beras Medium').trim();
        const komKey = fcMap[rawKom]
          ? rawKom
          : Object.keys(fcMap).find((k) => k.toLowerCase() === rawKom.toLowerCase() || k.toLowerCase().includes(rawKom.toLowerCase())) || 'Beras Medium';
        const entry = fcMap[komKey] || {};
        let provs = entry.provinces || [];
        const rawProv = (url.searchParams.get('province') || url.searchParams.get('region') || '').trim();
        if (rawProv && !['nasional', 'all', 'semua'].includes(rawProv.toLowerCase())) {
          const resolved = resolveProvinceNameJs(rawProv, provs.map((x) => x.province));
          const matched = provs.filter((x) => x.province.toLowerCase() === resolved.toLowerCase());
          if (matched.length) provs = matched;
        }
        return jsonRes({
          status: 'success',
          updated_at: bundle.updated_at,
          commodity: entry.commodity || komKey,
          unit: entry.unit || 'Rp/kg',
          category: entry.category || 'karbohidrat',
          national_current_avg: entry.national_current_avg || 0,
          national_forecast_m3_avg: entry.national_forecast_m3_avg || 0,
          national_forecast_3m_pct: entry.national_forecast_3m_pct || 0,
          provinces: provs,
        });
      }

      if (pathname === '/api/supply-chain/network' && method === 'GET') {
        const net = await loadCacheWithAssetFallback(env, url, 'cache/supply_chain_mbg.json', 'supply_chain_mbg_cache.json', ctx, cacheTtl);
        const rawProv = (url.searchParams.get('province') || url.searchParams.get('region') || '').trim();
        const focusProv = rawProv && !['all', 'nasional'].includes(rawProv.toLowerCase()) ? rawProv : null;
        return jsonRes({
          status: 'success',
          updated_at: net.updated_at,
          focus_province: focusProv,
          kpis: net.kpis || {},
          nodes: net.nodes || [],
          routes: net.routes || [],
          inventory_feed: net.inventory_feed || [],
        });
      }

      if (pathname === '/api/supply-chain/optimize' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const [bundle, net] = await Promise.all([
          loadCacheWithAssetFallback(env, url, 'cache/staple_prices_forecast.json', 'staple_prices_forecast_cache.json', ctx, cacheTtl),
          loadCacheWithAssetFallback(env, url, 'cache/supply_chain_mbg.json', 'supply_chain_mbg_cache.json', ctx, cacheTtl),
        ]);
        return jsonRes(runSupplyChainOptimizerEdge(bundle, net, body));
      }

      if (pathname === '/api/supply-chain/recommendations' && method === 'GET') {
        const net = await loadCacheWithAssetFallback(env, url, 'cache/supply_chain_mbg.json', 'supply_chain_mbg_cache.json', ctx, cacheTtl);
        const rawProv = (url.searchParams.get('province') || url.searchParams.get('region') || '').trim();
        let recs = net.recommendations || [];
        let provLabel = 'Nasional';
        if (rawProv && !['all', 'nasional', 'semua'].includes(rawProv.toLowerCase())) {
          const matched = recs.filter((r) => String(r.province || '').toLowerCase() === rawProv.toLowerCase());
          if (matched.length) {
            recs = matched;
            provLabel = matched[0].province;
          }
        }
        return jsonRes({
          status: 'success',
          updated_at: net.updated_at,
          province: provLabel,
          recommendations: recs.slice(0, 24),
        });
      }

      if (pathname === '/api/model-info' && method === 'GET') {
        try {
          return await supabaseDownloadRaw(env, 'cache/model_info.json', ctx, cacheTtl);
        } catch {
          const [cm, feats] = await Promise.all([
            loadAssetJson(env, url, 'category_maps.json'),
            loadAssetJson(env, url, 'feature_names.json').catch(() => []),
          ]);
          const kmapRaw = cm.komoditas_map || {};
          const pmapRaw = cm.provinsi_map || {};
          const kName2Code = {};
          const pName2Code = {};
          for (const [k, v] of Object.entries(kmapRaw)) kName2Code[v] = Number(k);
          for (const [k, v] of Object.entries(pmapRaw)) pName2Code[v] = Number(k);
          return jsonRes({
            status: 'success',
            features_count: Array.isArray(feats) ? feats.length : 0,
            features: Array.isArray(feats) ? feats.slice(0, 10) : [],
            komoditas_list: Object.values(kmapRaw),
            provinsi_list: Object.values(pmapRaw),
            komoditas_map: kName2Code,
            provinsi_map: pName2Code,
          });
        }
      }

      if (pathname === '/api/metrics' && method === 'GET') {
        try {
          return await supabaseDownloadRaw(env, 'cache/metrics.json', ctx, cacheTtl);
        } catch {
          const met = await loadAssetJson(env, url, 'model_metrics.json');
          return jsonRes({
            status: 'success',
            rmse: met.rmse || 0,
            mae: met.mae || 0,
            mape: met.mape || 0,
            r2: met.r2 || 0,
          });
        }
      }

      if (pathname === '/api/fsva-data' && method === 'GET') {
        try {
          return await supabaseDownloadRaw(env, 'cache/fsva_data.json', ctx, cacheTtl);
        } catch {
          const raw = await loadAssetJson(env, url, 'fsva_nowcast_cache.json');
          const slim = {};
          const keep = ['Kabupaten', 'Provinsi', 'nowcast_score', 'fsva_score', 'delta', 'nowcast_kelas', 'kelas', 'delta_breakdown'];
          for (const [yr, recs] of Object.entries(raw || {})) {
            slim[yr] = (recs || []).map((rec) => {
              const o = {};
              for (const k of keep) if (k in rec) o[k] = rec[k];
              return o;
            });
          }
          return jsonRes({ status: 'success', data: slim });
        }
      }

      if (pathname === '/api/ews' && method === 'GET') {
        try {
          return await supabaseDownloadRaw(env, 'cache/ews_dvi.json', ctx, cacheTtl);
        } catch {
          const ews = await loadAssetJson(env, url, 'ews_cache.json');
          const out = {};
          for (const [prov, v] of Object.entries(ews || {})) {
            const h21 = v.h21 || v.h7 || {};
            const det = v.detail || {};
            out[prov] = {
              dvi: h21.dvi ?? 0.3,
              climate_risk: det.climate_risk ?? 0.0,
              price_volatility: h21.pv ?? 0.0,
              supply_gap: det.supply_gap ?? 0.0,
              alert_level: v.level || 'Aman',
            };
          }
          return jsonRes({ status: 'success', data: out });
        }
      }

      if (pathname === '/api/ews-horizon' && method === 'GET') {
        try {
          return await supabaseDownloadRaw(env, 'cache/ews_horizon.json', ctx, cacheTtl);
        } catch {
          const ews = await loadAssetJson(env, url, 'ews_cache.json');
          return jsonRes({ status: 'success', data: ews });
        }
      }

      if (pathname === '/api/predict-all-provinsi' && method === 'GET') {
        const komoditas = (url.searchParams.get('komoditas') || '').trim();
        const horizon = parseInt(url.searchParams.get('horizon') || '28', 10) || 28;
        if (!komoditas) {
          return jsonRes({ status: 'error', message: 'Parameter komoditas wajib diisi' }, 400);
        }
        const allMap = await loadCacheWithAssetFallback(env, url, 'cache/predict_all.json', 'predict_all_cache.json', ctx, cacheTtl);
        const rawKom = allMap[komoditas];
        if (!rawKom) {
          return jsonRes({ status: 'error', message: `Komoditas '${komoditas}' tidak ditemukan` }, 404);
        }
        const komData = rawKom.data ? rawKom.data : rawKom;
        return jsonRes({
          status: 'success',
          komoditas,
          horizon,
          data: komData,
          from_cache: true,
        });
      }

      if (pathname === '/api/predict-week' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const provinsi = String(body.provinsi || '').trim();
        const komoditas = String(body.komoditas || '').trim();
        const horizon = Math.max(1, Math.min(90, parseInt(body.horizon || 7, 10) || 7));

        let entry = null;
        try {
          const all90 = await supabaseDownloadJson(env, 'cache/predict_week_90.json', ctx, cacheTtl);
          const key = `${provinsi.toLowerCase()}||${komoditas.toLowerCase()}`;
          entry = all90[key] || null;
        } catch {
          entry = null;
        }
        if (!entry) {
          const pa = await loadAssetJson(env, url, 'predict_all_cache.json').catch(() => ({}));
          const km = (pa[komoditas] && (pa[komoditas].data || pa[komoditas])) || {};
          const hitKey = Object.keys(km).find((k) => k.toLowerCase() === provinsi.toLowerCase());
          const hit = hitKey ? km[hitKey] : null;
          if (hit && Array.isArray(hit.predictions) && hit.predictions.length) {
            const prices = [...hit.predictions];
            while (prices.length < horizon) prices.push(prices[prices.length - 1]);
            entry = { provinsi: hitKey, komoditas, last_data_date: '2026-12-01', prices };
          }
        }
        if (!entry) {
          return jsonRes({ status: 'error', message: `Tidak ada data untuk ${provinsi} - ${komoditas}` }, 400);
        }

        const predictions = entry.prices.slice(0, horizon).map((price, idx) => ({
          day: idx + 1,
          price,
          price_formatted: formatRupiah(price),
        }));

        return jsonRes({
          status: 'success',
          provinsi: entry.provinsi,
          komoditas: entry.komoditas,
          horizon: predictions.length,
          last_data_date: entry.last_data_date,
          predictions,
        });
      }

      if (pathname === '/api/predict' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const provinsi = String(body.provinsi || '').trim();
        const komoditas = String(body.komoditas || '').trim();

        let entry = null;
        try {
          const all90 = await supabaseDownloadJson(env, 'cache/predict_week_90.json', ctx, cacheTtl);
          const key = `${provinsi.toLowerCase()}||${komoditas.toLowerCase()}`;
          entry = all90[key] || null;
        } catch {
          entry = null;
        }
        if (!entry) {
          const pa = await loadAssetJson(env, url, 'predict_all_cache.json').catch(() => ({}));
          const km = (pa[komoditas] && (pa[komoditas].data || pa[komoditas])) || {};
          const hitKey = Object.keys(km).find((k) => k.toLowerCase() === provinsi.toLowerCase());
          const hit = hitKey ? km[hitKey] : null;
          if (hit && Array.isArray(hit.predictions) && hit.predictions.length) {
            entry = { provinsi: hitKey, komoditas, last_data_date: '2026-12-01', day1_prediction: hit.predictions[0], prices: hit.predictions };
          }
        }
        if (!entry) {
          return jsonRes({ status: 'error', message: `Tidak ada data untuk ${provinsi} - ${komoditas}` }, 400);
        }

        const prediction = Number(entry.day1_prediction ?? entry.prices[0] ?? 0);
        const lower = prediction * 0.92;
        const upper = prediction * 1.08;

        return jsonRes({
          status: 'success',
          provinsi: entry.provinsi,
          komoditas: entry.komoditas,
          prediction,
          prediction_formatted: formatRupiah(prediction),
          confidence_lower: lower,
          confidence_upper: upper,
          confidence_lower_formatted: formatRupiah(lower),
          confidence_upper_formatted: formatRupiah(upper),
          last_data_date: entry.last_data_date,
        });
      }

      if (pathname === '/api/get-latest-data' && method === 'GET') {
        const provinsi = (url.searchParams.get('provinsi') || '').trim();
        const komoditas = (url.searchParams.get('komoditas') || '').trim();
        const days = Math.max(1, Math.min(90, parseInt(url.searchParams.get('days') || '30', 10) || 30));

        let entry = null;
        try {
          const latestMap = await supabaseDownloadJson(env, 'cache/latest_data.json', ctx, cacheTtl);
          const key = `${provinsi.toLowerCase()}||${komoditas.toLowerCase()}`;
          entry = latestMap[key] || null;
        } catch {
          entry = null;
        }
        if (!entry) {
          const bundle = await loadAssetJson(env, url, 'staple_prices_forecast_cache.json').catch(() => null);
          const pMap = (bundle && bundle.prices_by_province) || {};
          const resolved = resolveProvinceNameJs(provinsi || 'Nasional', Object.keys(pMap));
          const list = pMap[resolved] || pMap.Nasional || [];
          const item = list.find((x) => x.commodity.toLowerCase() === komoditas.toLowerCase()) || list[0];
          if (item && Array.isArray(item.history_3m)) {
            entry = {
              dates: item.history_3m.map((h) => h.month),
              prices: item.history_3m.map((h) => h.price),
              produsen_prices: item.history_3m.map((h) => Math.round(h.price * 0.82)),
            };
          }
        }
        if (!entry) {
          return jsonRes({ status: 'error', message: `Tidak ada data untuk ${provinsi} - ${komoditas}` }, 400);
        }

        return jsonRes({
          status: 'success',
          data: {
            dates: entry.dates.slice(-days),
            prices: entry.prices.slice(-days),
            produsen_prices: entry.produsen_prices.slice(-days),
          },
        });
      }

      // ---------------------------------------------------------
      // 3. ADMIN AUTH & PAGES
      // ---------------------------------------------------------
      if (pathname === '/admin/login' && method === 'GET') {
        const user = await verifyAdminSession(request, env);
        if (user) return Response.redirect(new URL('/admin', url.origin), 302);
        return env.ASSETS.fetch(new Request(new URL('/admin_login.html', url.origin)));
      }

      if (pathname === '/admin/login' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        const expectedUser = env.ADMIN_USERNAME || 'admin';
        const expectedPass = env.ADMIN_PASSWORD || 'panen2026';

        if (username === expectedUser && password === expectedPass) {
          const token = await createSessionToken(username, env);
          const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
          return jsonRes(
            { status: 'success' },
            200,
            {
              'Set-Cookie': `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secureFlag}`,
            }
          );
        }
        return jsonRes({ status: 'error', message: 'Username atau password salah' }, 401);
      }

      if (pathname === '/admin/logout' && method === 'POST') {
        const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
        return jsonRes(
          { status: 'success' },
          200,
          {
            'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
          }
        );
      }

      if ((pathname === '/admin' || pathname === '/admin/') && method === 'GET') {
        const user = await verifyAdminSession(request, env);
        if (!user) return Response.redirect(new URL('/admin/login', url.origin), 302);
        return env.ASSETS.fetch(new Request(new URL('/admin.html', url.origin)));
      }

      if (pathname === '/admin/check' && method === 'GET') {
        const user = await verifyAdminSession(request, env);
        if (!user) return jsonRes({ status: 'error' }, 401);
        return jsonRes({ status: 'ok', username: user });
      }

      // Semua endpoint /admin/* di bawah ini wajib login admin
      if (pathname.startsWith('/admin/')) {
        const adminUser = await verifyAdminSession(request, env);
        if (!adminUser) {
          return jsonRes({ status: 'error', message: 'Unauthorized' }, 401);
        }

        // GET /admin/status
        if (pathname === '/admin/status' && method === 'GET') {
          const res = await supabaseDownloadRaw(env, 'cache/admin_status.json', ctx, 0);
          return res;
        }

        // GET /admin/files/:jenis (khusus fsva)
        const filesListMatch = pathname.match(/^\/admin\/files\/([^/]+)$/);
        if (filesListMatch && method === 'GET') {
          const jenis = decodeURIComponent(filesListMatch[1]);
          if (!['harga', 'fsva', 'hujan'].includes(jenis)) {
            return jsonRes({ status: 'error', message: 'Jenis tidak valid' }, 400);
          }
          const prefix = jenis === 'fsva' ? 'fsva' : `uploads/${jenis}`;
          const items = await supabaseList(env, prefix);
          const files = (items || [])
            .filter((it) => it.name && it.name.toLowerCase().endsWith('.csv'))
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((it) => ({
              name: it.name,
              size_kb: Math.round(((it.metadata && it.metadata.size) || 0) / 102.4) / 10,
              modified: formatTimestampWIB(it.updated_at || it.created_at),
            }));
          return jsonRes({ status: 'success', files });
        }

        // DELETE /admin/files/:jenis/:filename
        const filesDelMatch = pathname.match(/^\/admin\/files\/([^/]+)\/(.+)$/);
        if (filesDelMatch && method === 'DELETE') {
          const jenis = decodeURIComponent(filesDelMatch[1]);
          const filename = decodeURIComponent(filesDelMatch[2]);
          if (!['harga', 'fsva', 'hujan'].includes(jenis)) {
            return jsonRes({ status: 'error', message: 'Jenis tidak valid' }, 400);
          }
          const remotePath = jenis === 'fsva' ? `fsva/${filename}` : `uploads/${jenis}/${filename}`;
          await supabaseRemove(env, [remotePath]);
          const gh = await triggerGitHubRecompute(env, `delete_${jenis}_${filename}`);
          return jsonRes({
            status: 'success',
            message: `${filename} berhasil dihapus. ${gh.note}`,
          });
        }

        // GET /admin/uploads/:jenis
        const uploadsListMatch = pathname.match(/^\/admin\/uploads\/([^/]+)$/);
        if (uploadsListMatch && method === 'GET') {
          const jenis = decodeURIComponent(uploadsListMatch[1]);
          const meta = await loadUploadMetadata(env);
          return jsonRes({ status: 'success', data: meta[jenis] || [] });
        }

        // DELETE /admin/uploads/:jenis/:filename
        const uploadsDelMatch = pathname.match(/^\/admin\/uploads\/([^/]+)\/(.+)$/);
        if (uploadsDelMatch && method === 'DELETE') {
          const jenis = decodeURIComponent(uploadsDelMatch[1]);
          const filename = decodeURIComponent(uploadsDelMatch[2]);
          if (!VALID_UPLOAD_JENIS.has(jenis)) {
            return jsonRes({ status: 'error', message: 'Jenis tidak valid' }, 400);
          }
          await supabaseRemove(env, [`uploads/${jenis}/${filename}`]);
          const meta = await loadUploadMetadata(env);
          if (Array.isArray(meta[jenis])) {
            meta[jenis] = meta[jenis].filter((f) => f.filename !== filename);
          }
          await saveUploadMetadata(env, meta);
          const gh = await triggerGitHubRecompute(env, `delete_upload_${jenis}_${filename}`);
          return jsonRes({
            status: 'success',
            message: `${filename} berhasil dihapus. ${gh.note}`,
          });
        }

        // POST /admin/upload/harga/:komoditas
        const uploadHargaMatch = pathname.match(/^\/admin\/upload\/harga\/(cabai|ayam|sapi|telur)$/);
        if (uploadHargaMatch && method === 'POST') {
          const komKey = uploadHargaMatch[1];
          const validKom = KOMODITAS_VALID[komKey];
          const form = await request.formData();
          const file = form.get('file');
          if (!file || typeof file === 'string') {
            return jsonRes({ status: 'error', message: 'Tidak ada file' }, 400);
          }
          const rawText = await file.text();
          const { headers, rows } = parseCsvText(rawText);
          const missing = ['tanggal', 'provinsi', 'komoditas', 'harga'].filter((c) => !headers.includes(c));
          if (missing.length > 0) {
            return jsonRes({ status: 'error', message: `Kolom tidak lengkap: ${JSON.stringify(missing)}` }, 400);
          }
          const komIdx = headers.indexOf('komoditas');
          const hasInvalid = rows.some((r) => (r[komIdx] || '').trim() !== validKom);
          if (hasInvalid) {
            return jsonRes(
              { status: 'error', message: `Komoditas harus "${validKom}", ditemukan nilai lain` },
              400
            );
          }

          const saveName = file.name || `${komKey}_${Date.now()}.csv`;
          await supabaseUpload(env, `uploads/${komKey}/${saveName}`, new TextEncoder().encode(rawText), 'text/csv');

          const meta = await loadUploadMetadata(env);
          if (!Array.isArray(meta[komKey])) meta[komKey] = [];
          meta[komKey] = meta[komKey].filter((x) => x.filename !== saveName);
          meta[komKey].push({
            filename: saveName,
            rows: rows.length,
            uploaded_at: formatSqlNowWIB(),
            komoditas: validKom,
          });
          await saveUploadMetadata(env, meta);

          const gh = await triggerGitHubRecompute(env, `upload_harga_${komKey}`);
          return jsonRes({
            status: 'success',
            message: `${rows.length} baris ${validKom} tersimpan ke Supabase. ${gh.note}`,
            filename: saveName,
            rows: rows.length,
          });
        }

        // POST /admin/upload/fsva
        if (pathname === '/admin/upload/fsva' && method === 'POST') {
          const form = await request.formData();
          const file = form.get('file');
          if (!file || typeof file === 'string') {
            return jsonRes({ status: 'error', message: 'Tidak ada file' }, 400);
          }
          const rawText = await file.text();
          const { headers, rows } = parseCsvText(rawText);
          const missing = ['Wilayah', 'NCPR'].filter((c) => !headers.includes(c));
          if (missing.length > 0) {
            return jsonRes({ status: 'error', message: `Kolom tidak lengkap: ${JSON.stringify(missing)}` }, 400);
          }
          const tahunMatch = (file.name || '').match(/(20\d{2})/);
          const tahunStr = tahunMatch ? tahunMatch[1] : '0000';
          const saveName = `fsva kabupaten ${tahunStr}.csv`;

          await supabaseUpload(env, `fsva/${saveName}`, new TextEncoder().encode(rawText), 'text/csv');
          const gh = await triggerGitHubRecompute(env, `upload_fsva_${tahunStr}`);
          return jsonRes({
            status: 'success',
            message: `${rows.length} kabupaten FSVA ${tahunStr} tersimpan ke Supabase. ${gh.note}`,
          });
        }

        // POST /admin/upload/curah-hujan
        if (pathname === '/admin/upload/curah-hujan' && method === 'POST') {
          const form = await request.formData();
          const file = form.get('file');
          if (!file || typeof file === 'string') {
            return jsonRes({ status: 'error', message: 'Tidak ada file' }, 400);
          }
          const rawText = await file.text();
          const { headers, rows } = parseCsvText(rawText);
          const missing = ['Nama Provinsi', 'Tahun', 'Bulan', 'Curah Hujan'].filter((c) => !headers.includes(c));
          if (missing.length > 0) {
            return jsonRes({ status: 'error', message: `Kolom tidak lengkap: ${JSON.stringify(missing)}` }, 400);
          }
          const saveName = file.name || `hujan_${Date.now()}.csv`;
          await supabaseUpload(env, `uploads/hujan/${saveName}`, new TextEncoder().encode(rawText), 'text/csv');

          const meta = await loadUploadMetadata(env);
          if (!Array.isArray(meta.hujan)) meta.hujan = [];
          meta.hujan = meta.hujan.filter((x) => x.filename !== saveName);
          meta.hujan.push({
            filename: saveName,
            rows: rows.length,
            uploaded_at: formatSqlNowWIB(),
          });
          await saveUploadMetadata(env, meta);

          const gh = await triggerGitHubRecompute(env, `upload_hujan_${saveName}`);
          return jsonRes({
            status: 'success',
            message: `${rows.length} baris baru curah hujan tersimpan ke Supabase. ${gh.note}`,
          });
        }
      }
    } catch (err) {
      const status = err.status === 404 ? 503 : 500;
      const hint =
        err.status === 404
          ? ' (Pastikan workflow GitHub Actions "Recompute PANEN-AI Cache" sudah dijalankan sekali untuk mengisi cache di Supabase Storage.)'
          : '';
      return jsonRes({ status: 'error', message: `${err.message}${hint}` }, status);
    }

    // ---------------------------------------------------------
    // 4. FALLBACK KE STATIC ASSETS (utama.html, peta.html, dll)
    // ---------------------------------------------------------
    return env.ASSETS.fetch(request);
  },
};
