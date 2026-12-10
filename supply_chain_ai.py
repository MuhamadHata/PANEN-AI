"""
supply_chain_ai.py
==================
AI Food Stock & Supply Chain Management Engine:
Petani Wilayah (Gapoktan / Sentra Tani) -> SPPG (Satuan Pelayanan Pemenuhan Gizi)
for the MBG (Makan Bergizi Gratis) program.

Models:
- 38 regional SPPG MBG hubs & 38 regional Gapoktan farmer supply clusters
- Local staple diet adaptation (Sagu Papua/Maluku, Jagung NTT/Gorontalo/Sultra, Beras Jawa/Sumatera)
- Surplus -> Deficit inter-regional redistribution routes with Haversine distance & transit time
- 3-month price forecast hedging (pre-buy / harvest forward contract savings)
- Shelf-life & FIFO perishability constraints
- Interactive optimization engine for POST /api/supply-chain/optimize

100% pure Python stdlib (imports regional_staples).
"""

from __future__ import annotations

import json
import math
import os
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

import regional_staples as rs

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SUPPLY_CHAIN_CACHE_FILE = "supply_chain_mbg_cache.json"

# =========================================================
# SHELF LIFE & MBG DAILY NUTRITION RATION SPECS (kg / beneficiary / day)
# =========================================================

SHELF_LIFE_DAYS: Dict[str, int] = {
    "Beras Medium": 180,
    "Beras Premium": 180,
    "Sagu": 150,
    "Jagung Pipilan": 120,
    "Singkong/Ubi Kayu": 14,
    "Ubi Jalar/Petatas": 21,
    "Gula Pasir": 365,
    "Minyak Goreng": 270,
    "Tepung Terigu": 180,
    "Tepung Tapioka": 240,
    "Tepung Beras": 180,
    "Tahu Putih/Sutera": 4,
    "Tempe Kedelai": 4,
    "Daging Ayam Ras": 7,
    "Telur Ayam Ras": 14,
    "Daging Sapi Murni": 10,
    "Ikan Segar (Kembung/Tongkol/Lele)": 5,
    "Bayam": 3,
    "Kangkung": 3,
    "Wortel": 14,
    "Tomat": 6,
    "Kubis/Kol": 14,
    "Kentang": 30,
    "Buncis/Kacang Panjang": 5,
    "Pisang": 6,
    "Jeruk": 14,
    "Pepaya": 5,
    "Semangka": 10,
    "Apel Malang": 21,
    "Cabai Rawit Merah": 5,
    "Cabai Merah Keriting": 6,
    "Bawang Merah": 21,
    "Bawang Putih": 45,
    "Merica / Lada Putih": 365,
    "Ketumbar": 365,
    "Kemiri": 180,
    "Jahe & Kunyit": 30,
    "Garam Beryodium": 365,
    "Kecap Manis": 365,
}

BRAND_TIER_LABELS: Dict[str, str] = {
    "subsidi_lokal": "Efisien Subsidi & Lokal (MinyakKita, SPHP, Tahu/Tempe Lokal, Rempah Curah)",
    "standar_pasar": "Standar Pasar Tradisional",
    "premium": "Grade Premium (Bimoli, Beras Premium, Tahu Sutera, Bumbu Kemasan)",
}

# Regional Farmer Cluster & SPPG Hub metadata per province
PROVINCE_HUB_META: Dict[str, Dict[str, Any]] = {
    "Aceh": {"sppg_city": "Banda Aceh", "farmer_hub": "Gapoktan Padi Pidie & Aceh Besar", "f_offset": (-0.42, 0.55), "beneficiaries": 310000, "surplus": "surplus"},
    "Sumatera Utara": {"sppg_city": "Medan", "farmer_hub": "Sentra Padi & Horti Karo-Deli Serdang", "f_offset": (-0.52, -0.45), "beneficiaries": 860000, "surplus": "surplus"},
    "Sumatera Barat": {"sppg_city": "Padang", "farmer_hub": "Gapoktan Solok & Agam", "f_offset": (0.28, 0.42), "beneficiaries": 325000, "surplus": "surplus"},
    "Riau": {"sppg_city": "Pekanbaru", "farmer_hub": "Gapoktan Sagu Meranti & Kampar", "f_offset": (0.35, 0.72), "beneficiaries": 395000, "surplus": "balanced"},
    "Jambi": {"sppg_city": "Jambi", "farmer_hub": "Sentra Tani Kerinci & Batanghari", "f_offset": (-0.38, -0.82), "beneficiaries": 215000, "surplus": "balanced"},
    "Sumatera Selatan": {"sppg_city": "Palembang", "farmer_hub": "Lumbung Padi Banyuasin & OKU Timur", "f_offset": (-0.55, 0.58), "beneficiaries": 510000, "surplus": "surplus"},
    "Bengkulu": {"sppg_city": "Bengkulu", "farmer_hub": "Gapoktan Rejang Lebong & Seluma", "f_offset": (0.32, 0.36), "beneficiaries": 125000, "surplus": "balanced"},
    "Lampung": {"sppg_city": "Bandar Lampung", "farmer_hub": "Sentra Padi & Singkong Lampung Tengah", "f_offset": (0.48, -0.22), "beneficiaries": 540000, "surplus": "surplus"},
    "Kepulauan Bangka Belitung": {"sppg_city": "Pangkalpinang", "farmer_hub": "Gapoktan Umbi & Lada Bangka Selatan", "f_offset": (-0.38, 0.32), "beneficiaries": 92000, "surplus": "deficit"},
    "Kepulauan Riau": {"sppg_city": "Batam-Tanjungpinang", "farmer_hub": "Sentra Sagu & Horti Bintan-Lingga", "f_offset": (-0.45, -0.35), "beneficiaries": 135000, "surplus": "deficit"},
    "DKI Jakarta": {"sppg_city": "Jakarta", "farmer_hub": "Klaster Urban Farming & Mitra Karawang", "f_offset": (-0.22, 0.48), "beneficiaries": 620000, "surplus": "deficit"},
    "Jawa Barat": {"sppg_city": "Bandung", "farmer_hub": "Lumbung Padi Indramayu-Subang-Cianjur", "f_offset": (0.52, 0.58), "beneficiaries": 2750000, "surplus": "surplus"},
    "Jawa Tengah": {"sppg_city": "Semarang", "farmer_hub": "Sentra Padi & Bawang Brebes-Demak-Grobogan", "f_offset": (0.28, -0.78), "beneficiaries": 2150000, "surplus": "surplus"},
    "DI Yogyakarta": {"sppg_city": "Yogyakarta", "farmer_hub": "Gapoktan Sleman & Singkong Gunungkidul", "f_offset": (-0.18, 0.34), "beneficiaries": 225000, "surplus": "balanced"},
    "Jawa Timur": {"sppg_city": "Surabaya", "farmer_hub": "Lumbung Padi, Telur & Jagung Blitar-Ngawi-Madura", "f_offset": (-0.48, -0.62), "beneficiaries": 2380000, "surplus": "surplus"},
    "Banten": {"sppg_city": "Serang", "farmer_hub": "Sentra Padi Pandeglang & Lebak", "f_offset": (-0.32, -0.28), "beneficiaries": 710000, "surplus": "balanced"},
    "Bali": {"sppg_city": "Denpasar", "farmer_hub": "Subak Tabanan & Peternak Bangli", "f_offset": (0.22, -0.32), "beneficiaries": 245000, "surplus": "balanced"},
    "Nusa Tenggara Barat": {"sppg_city": "Mataram", "farmer_hub": "Sentra Padi, Jagung & Bawang Bima-Lombok", "f_offset": (0.12, 0.85), "beneficiaries": 335000, "surplus": "surplus"},
    "Nusa Tenggara Timur": {"sppg_city": "Kupang", "farmer_hub": "Gapoktan Jagung & Sapi Timor Tengah-Flores", "f_offset": (0.38, 0.65), "beneficiaries": 355000, "surplus": "deficit"},
    "Kalimantan Barat": {"sppg_city": "Pontianak", "farmer_hub": "Gapoktan Sambas & Kubu Raya", "f_offset": (0.68, -0.42), "beneficiaries": 325000, "surplus": "balanced"},
    "Kalimantan Tengah": {"sppg_city": "Palangka Raya", "farmer_hub": "Sentra Food Estate Kapuas-Pulang Pisau", "f_offset": (-0.46, 0.55), "beneficiaries": 165000, "surplus": "balanced"},
    "Kalimantan Selatan": {"sppg_city": "Banjarmasin", "farmer_hub": "Lumbung Padi Barito Kuala & Banjar", "f_offset": (0.35, -0.38), "beneficiaries": 245000, "surplus": "surplus"},
    "Kalimantan Timur": {"sppg_city": "Samarinda-Balikpapan", "farmer_hub": "Gapoktan Kutai Kartanegara & PPU", "f_offset": (-0.35, 0.42), "beneficiaries": 235000, "surplus": "deficit"},
    "Kalimantan Utara": {"sppg_city": "Tanjung Selor", "farmer_hub": "Sentra Tani Bulungan & Nunukan", "f_offset": (0.45, 0.38), "beneficiaries": 48000, "surplus": "deficit"},
    "Sulawesi Utara": {"sppg_city": "Manado", "farmer_hub": "Gapoktan Jagung & Horti Minahasa-Bolmong", "f_offset": (-0.35, -0.52), "beneficiaries": 152000, "surplus": "balanced"},
    "Sulawesi Tengah": {"sppg_city": "Palu", "farmer_hub": "Sentra Padi Parigi Moutong & Banggai", "f_offset": (0.42, 0.52), "beneficiaries": 185000, "surplus": "surplus"},
    "Sulawesi Selatan": {"sppg_city": "Makassar", "farmer_hub": "Lumbung Padi, Jagung & Telur Sidrap-Bone-Pinrang", "f_offset": (0.72, -0.28), "beneficiaries": 545000, "surplus": "surplus"},
    "Sulawesi Tenggara": {"sppg_city": "Kendari", "farmer_hub": "Gapoktan Jagung, Sagu & Ubi Konawe-Muna", "f_offset": (-0.38, 0.44), "beneficiaries": 162000, "surplus": "surplus"},
    "Gorontalo": {"sppg_city": "Gorontalo", "farmer_hub": "Sentra Jagung Nasional Pohuwato-Boalemo", "f_offset": (0.12, -0.68), "beneficiaries": 74000, "surplus": "surplus"},
    "Sulawesi Barat": {"sppg_city": "Mamuju", "farmer_hub": "Gapoktan Polewali Mandar & Pasangkayu", "f_offset": (-0.42, 0.28), "beneficiaries": 88000, "surplus": "balanced"},
    "Maluku": {"sppg_city": "Ambon", "farmer_hub": "Sentra Sagu & Umbi Pulau Seram-Buru", "f_offset": (0.48, -0.52), "beneficiaries": 115000, "surplus": "surplus"},
    "Maluku Utara": {"sppg_city": "Ternate-Sofifi", "farmer_hub": "Gapoktan Sagu & Kelapa Halmahera Tengah-Utara", "f_offset": (-0.32, 0.48), "beneficiaries": 82000, "surplus": "balanced"},
    "Papua": {"sppg_city": "Jayapura", "farmer_hub": "Gapoktan Sagu Sentani & Keerom", "f_offset": (-0.34, -0.46), "beneficiaries": 78000, "surplus": "surplus"},
    "Papua Barat": {"sppg_city": "Manokwari", "farmer_hub": "Sentra Sagu & Ubi Bintuni-Manokwari Selatan", "f_offset": (-0.42, -0.35), "beneficiaries": 42000, "surplus": "surplus"},
    "Papua Selatan": {"sppg_city": "Merauke", "farmer_hub": "Lumbung Sagu & Padi Merauke-Mappi", "f_offset": (-0.52, 0.45), "beneficiaries": 38000, "surplus": "surplus"},
    "Papua Tengah": {"sppg_city": "Nabire-Timika", "farmer_hub": "Gapoktan Sagu & Ubi Nabire-Paniai", "f_offset": (0.36, -0.44), "beneficiaries": 84000, "surplus": "deficit"},
    "Papua Pegunungan": {"sppg_city": "Wamena", "farmer_hub": "Kelompok Tani Ubi Jalar & Sagu Lembah Baliem", "f_offset": (-0.26, 0.38), "beneficiaries": 88000, "surplus": "deficit"},
    "Papua Barat Daya": {"sppg_city": "Sorong", "farmer_hub": "Sentra Sagu & Umbi Sorong Selatan-Maybrat", "f_offset": (-0.35, 0.42), "beneficiaries": 44000, "surplus": "surplus"},
}

# Strategic inter-regional surplus -> deficit redistribution corridors
INTER_REGIONAL_CORRIDORS: List[Tuple[str, str, str, float, str]] = [
    ("Jawa Timur", "DKI Jakarta", "Telur Ayam Ras", 4200.0, "Pasokan telur ayam ras dari sentra Blitar ke dapur SPPG MBG Jakarta."),
    ("Jawa Barat", "DKI Jakarta", "Beras Medium", 6800.0, "Koridor pasokan beras utama Indramayu-Karawang untuk SPPG DKI Jakarta."),
    ("Jawa Tengah", "DKI Jakarta", "Bawang Merah", 1450.0, "Distribusi hortikultura Brebes menjaga kestabilan bumbu dapur SPPG Jabodetabek."),
    ("Sulawesi Selatan", "Kalimantan Timur", "Beras Medium", 3100.0, "Jalur laut Makassar-Balikpapan menyuplai defisit beras SPPG Kaltim & IKN."),
    ("Sulawesi Selatan", "Kalimantan Utara", "Beras Medium", 1150.0, "Redistribusi surplus beras & telur Sulsel ke wilayah perbatasan Kaltara."),
    ("Sulawesi Selatan", "Papua Tengah", "Telur Ayam Ras", 920.0, "Penguatan protein hewani dari sentra unggas Sulsel ke hub SPPG Nabire-Timika."),
    ("Sulawesi Selatan", "Maluku", "Telur Ayam Ras", 780.0, "Pasokan protein pelengkap menu Sagu lokal di SPPG Ambon & Maluku."),
    ("Papua Selatan", "Papua Pegunungan", "Sagu", 860.0, "Koridor pangan lokal Merauke -> Wamena memasok pati sagu & beras buffer."),
    ("Papua", "Papua Pegunungan", "Sagu", 640.0, "Dukungan pati sagu tahan simpan dari Sentani ke gudang penyangga Wamena."),
    ("Nusa Tenggara Barat", "Nusa Tenggara Timur", "Beras Medium", 1950.0, "Suplai beras pendamping menu Jagung lokal untuk dapur SPPG NTT."),
    ("Sumatera Selatan", "Kepulauan Bangka Belitung", "Beras Medium", 1320.0, "Koridor Palembang-Pangkalpinang menstabilkan stok beras SPPG Babel."),
    ("Sumatera Utara", "Kepulauan Riau", "Cabai Rawit Merah", 740.0, "Pasokan hortikultura & beras dari sentra Sumut ke klaster SPPG Batam-Bintan."),
    ("Lampung", "Banten", "Singkong/Ubi Kayu", 1600.0, "Diversifikasi karbohidrat & gula dari sentra Lampung ke SPPG Banten."),
    ("Gorontalo", "Sulawesi Utara", "Jagung Pipilan", 890.0, "Suplai jagung pipilan sentra Gorontalo untuk pakan & diversifikasi Sulut."),
    ("Jawa Timur", "Bali", "Beras Medium", 1480.0, "Koridor lintas selat Banyuwangi-Bali menopang kestabilan stok SPPG."),
    ("Jawa Tengah", "Kalimantan Tengah", "Cabai Rawit Merah", 680.0, "Pengiriman hortikultura & telur lintas Laut Jawa untuk SPPG Palangka Raya."),
]

# Preferred backup surplus province per island/province
BACKUP_SURPLUS_MAP: Dict[str, str] = {
    "Sumatera": "Sumatera Selatan & Lampung",
    "Jawa": "Jawa Timur & Jawa Tengah",
    "Bali & Nusa Tenggara": "Nusa Tenggara Barat & Jawa Timur",
    "Kalimantan": "Sulawesi Selatan & Kalimantan Selatan",
    "Sulawesi": "Sulawesi Selatan & Gorontalo",
    "Maluku": "Maluku (Seram) & Sulawesi Selatan",
    "Papua": "Papua Selatan (Merauke) & Sulawesi Selatan",
}


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return round(2 * r * math.asin(min(1.0, math.sqrt(a))), 1)


def _route_status_meta(status: str) -> Tuple[str, str]:
    if status == "optimal":
        return "Optimal Lokal", "#10b981"
    if status == "warning":
        return "Buffer / Pre-Buy", "#f59e0b"
    return "Redistribusi Antar-Wilayah", "#ef4444"


def build_supply_chain_network(base_dir: Optional[str] = None) -> Dict[str, Any]:
    """Build full national Farmer -> SPPG MBG network, routes, KPIs, and inventory feed."""
    bdir = base_dir or BASE_DIR
    staples = rs.load_or_build_staples_bundle(bdir)
    prov_map = {p["province"]: p for p in staples["provinces"]}
    prices_by_prov = staples["prices_by_province"]

    nodes: List[Dict[str, Any]] = []
    routes: List[Dict[str, Any]] = []
    inventory_feed: List[Dict[str, Any]] = []
    farmer_node_by_prov: Dict[str, Dict[str, Any]] = {}
    sppg_node_by_prov: Dict[str, Dict[str, Any]] = {}

    total_beneficiaries = 0
    total_monthly_vol = 0.0
    local_monthly_vol = 0.0
    total_est_savings = 0.0

    for prov in rs.ALL_PROVINCES:
        p_info = prov_map[prov]
        prof = rs.PROVINCE_PROFILES[prov]
        hub = PROVINCE_HUB_META[prov]
        items = prices_by_prov[prov]
        item_by_kom = {x["commodity"]: x for x in items}

        sppg_lat = round(float(p_info["lat"]), 4)
        sppg_lng = round(float(p_info["lng"]), 4)
        f_lat = round(sppg_lat + hub["f_offset"][0], 4)
        f_lng = round(sppg_lng + hub["f_offset"][1], 4)

        beneficiaries = int(hub["beneficiaries"])
        total_beneficiaries += beneficiaries
        kitchen_units = max(12, round(beneficiaries / 3000))
        daily_demand_tons = round(beneficiaries * 0.00034, 1)  # ~340g gross food per MBG meal/day
        monthly_demand_tons = round(daily_demand_tons * 30.0, 1)

        # Farmer cluster capacity & readiness
        surplus_flag = hub["surplus"]
        cap_mult = 1.45 if surplus_flag == "surplus" else (1.02 if surplus_flag == "balanced" else 0.58)
        farmer_cap_tons = round(monthly_demand_tons * cap_mult, 1)
        readiness = int(round(min(96, max(54, p_info["local_staple_adequacy"] * 0.85 + 12))))

        primary_staple = p_info["primary_staple"]
        f_comms = list(dict.fromkeys([primary_staple] + prof.get("surplus_commodities", []) + prof["secondary_staples"]))[:4]

        f_id = f"farmer-{p_info['code']}"
        s_id = f"sppg-{p_info['code']}"

        farmer_node = {
            "id": f_id,
            "type": "farmer",
            "name": hub["farmer_hub"],
            "province": prov,
            "lat": f_lat,
            "lng": f_lng,
            "commodities": f_comms,
            "primary_commodity": primary_staple,
            "monthly_capacity_tons": farmer_cap_tons,
            "harvest_readiness_pct": readiness,
            "surplus_status": surplus_flag,
            "shelf_life_days": SHELF_LIFE_DAYS.get(primary_staple, 90),
            "beneficiaries": 0,
            "kitchen_units": 0,
            "primary_menu_staple": primary_staple,
            "stock_days_remaining": 0,
            "daily_demand_tons": 0.0,
            "status": p_info["status"],
        }

        # SPPG stock days based on resilience & surplus
        if p_info["status"] == "Krisis":
            stock_days = 5
        elif p_info["status"] == "Siaga":
            stock_days = 9
        elif p_info["status"] == "Waspada":
            stock_days = 14
        else:
            stock_days = 21

        sppg_node = {
            "id": s_id,
            "type": "sppg",
            "name": f"Hub SPPG MBG {hub['sppg_city']} ({prov})",
            "province": prov,
            "lat": sppg_lat,
            "lng": sppg_lng,
            "commodities": [primary_staple, "Telur Ayam Ras", "Daging Ayam Ras", "Minyak Goreng"],
            "primary_commodity": primary_staple,
            "monthly_capacity_tons": 0.0,
            "harvest_readiness_pct": 0,
            "surplus_status": surplus_flag,
            "shelf_life_days": 14,
            "beneficiaries": beneficiaries,
            "kitchen_units": kitchen_units,
            "primary_menu_staple": primary_staple,
            "stock_days_remaining": stock_days,
            "daily_demand_tons": daily_demand_tons,
            "status": p_info["status"],
        }

        nodes.append(farmer_node)
        nodes.append(sppg_node)
        farmer_node_by_prov[prov] = farmer_node
        sppg_node_by_prov[prov] = sppg_node

        # Local Farmer -> SPPG route
        local_share = 0.88 if surplus_flag == "surplus" else (0.76 if surplus_flag == "balanced" else 0.52)
        if prof["staple_group"] == "sagu" and prov != "Papua Pegunungan":
            local_share = max(local_share, 0.84)
        vol_local = round(monthly_demand_tons * local_share, 1)
        total_monthly_vol += vol_local
        local_monthly_vol += vol_local

        prim_item = item_by_kom[primary_staple]
        prim_fc = float(prim_item["forecast_3m_pct"])
        if p_info["status"] in ("Krisis", "Siaga") or prim_fc >= 6.0:
            r_status = "warning"
            hedge_act = f"Pre-Buy & Kontrak Panen {primary_staple} (Proyeksi 3 Bln {prim_fc:+.1f}%)"
        else:
            r_status = "optimal"
            hedge_act = f"Kontrak Panen Rutin Gapoktan {primary_staple}"

        st_label, st_color = _route_status_meta(r_status)
        dist = _haversine_km(f_lat, f_lng, sppg_lat, sppg_lng)
        transit_h = round(max(1.2, dist / 34.0 + (2.5 if prof["island"] in ("Papua", "Maluku") else 0.6)), 1)

        routes.append({
            "id": f"route-local-{p_info['code']}",
            "from_id": f_id,
            "to_id": s_id,
            "from_name": farmer_node["name"],
            "to_name": sppg_node["name"],
            "from_province": prov,
            "to_province": prov,
            "from_coords": [f_lat, f_lng],
            "to_coords": [sppg_lat, sppg_lng],
            "commodity": primary_staple,
            "volume_tons_month": vol_local,
            "distance_km": dist,
            "transit_hours": transit_h,
            "status": r_status,
            "status_label": st_label,
            "color": st_color,
            "is_inter_regional": False,
            "hedge_action": hedge_act,
            "note": f"Pasokan langsung {primary_staple} dari petani lokal ({round(local_share*100)}% kebutuhan SPPG {hub['sppg_city']}).",
        })

        # Estimate 3-month hedging savings contribution per province
        avg_pos_fc = sum(max(0.0, x["forecast_3m_pct"]) for x in items) / len(items)
        avg_price = sum(x["current_price"] for x in items) / len(items)
        total_est_savings += (monthly_demand_tons * 1000.0 * 3.0) * avg_price * min(0.085, (avg_pos_fc / 100.0) * 0.55)

        # Populate live inventory / FIFO alerts for high-priority provinces
        top_kom_item = max(items, key=lambda x: x["forecast_3m_pct"])
        if p_info["status"] in ("Krisis", "Siaga") or stock_days <= 10 or top_kom_item["forecast_3m_pct"] >= 11.0:
            alert_kom = top_kom_item["commodity"] if top_kom_item["forecast_3m_pct"] >= 8.0 else "Telur Ayam Ras"
            sl = SHELF_LIFE_DAYS.get(alert_kom, 14)
            perish_msg = (
                f"FIFO Ketat (masa simpan {sl} hari — rotasi tiap 48 jam)"
                if sl <= 14 else
                f"Buffer Pre-Buy aman disimpan hingga {sl} hari di gudang SPPG"
            )
            sev = p_info["status"] if p_info["status"] in ("Krisis", "Siaga") else "Waspada"
            inventory_feed.append({
                "id": f"inv-{p_info['code']}",
                "province": prov,
                "sppg_name": sppg_node["name"],
                "commodity": alert_kom,
                "stock_days": stock_days,
                "burn_rate_tons_day": round(daily_demand_tons * 0.22, 2),
                "perishability_alert": perish_msg,
                "severity": sev,
                "color": rs.TIER_META[sev]["color"],
                "action": f"Kunci kontrak Gapoktan & alokasi buffer {alert_kom} (proyeksi 3 bln {top_kom_item['forecast_3m_pct']:+.1f}%).",
            })

    # Add inter-regional surplus -> deficit transfer routes
    for idx, (src_prov, dst_prov, kom, vol_tons, note) in enumerate(INTER_REGIONAL_CORRIDORS, start=1):
        src_node = farmer_node_by_prov.get(src_prov)
        dst_node = sppg_node_by_prov.get(dst_prov)
        if not src_node or not dst_node:
            continue
        total_monthly_vol += vol_tons
        dist = _haversine_km(src_node["lat"], src_node["lng"], dst_node["lat"], dst_node["lng"])
        transit_h = round(max(6.0, dist / 28.0 + 8.0), 1)
        st_label, st_color = _route_status_meta("deficit_transfer")
        routes.append({
            "id": f"route-inter-{idx:02d}",
            "from_id": src_node["id"],
            "to_id": dst_node["id"],
            "from_name": src_node["name"],
            "to_name": dst_node["name"],
            "from_province": src_prov,
            "to_province": dst_prov,
            "from_coords": [src_node["lat"], src_node["lng"]],
            "to_coords": [dst_node["lat"], dst_node["lng"]],
            "commodity": kom,
            "volume_tons_month": vol_tons,
            "distance_km": dist,
            "transit_hours": transit_h,
            "status": "deficit_transfer",
            "status_label": st_label,
            "color": st_color,
            "is_inter_regional": True,
            "hedge_action": f"Kontrak Antar-Wilayah {src_prov} -> {dst_prov}",
            "note": note,
        })

    # Sort inventory feed by severity & stock days
    inventory_feed.sort(key=lambda x: (-rs.TIER_META[x["severity"]]["order"], x["stock_days"]))

    optimal_count = sum(1 for r in routes if r["status"] == "optimal")
    buffer_count = sum(1 for r in routes if r["status"] == "warning")
    transfer_count = sum(1 for r in routes if r["status"] == "deficit_transfer")
    local_pct = round((local_monthly_vol / total_monthly_vol) * 100.0, 1) if total_monthly_vol else 80.0

    # Build prioritized AI action recommendations across provinces
    recommendations: List[Dict[str, Any]] = []
    rec_id = 1
    for p in sorted(
        staples["provinces"],
        key=lambda x: (rs.TIER_META[x["status"]]["order"], x["top_volatile_pct"]),
        reverse=True,
    ):
        prov = p["province"]
        items = prices_by_prov[prov]
        top_item = max(items, key=lambda x: x["forecast_3m_pct"])
        hub = PROVINCE_HUB_META[prov]
        ben = hub["beneficiaries"]

        # Recommendation 1: Local staple menu sovereignty for Sagu / Jagung regions
        if p["staple_group"] in ("sagu", "jagung"):
            saving_est = int(ben * 0.13 * 90 * 4800)  # ~Rp 4,800/kg savings vs imported rice freight
            recommendations.append({
                "id": f"rec-{rec_id:03d}",
                "province": prov,
                "priority": "Tinggi" if p["status"] in ("Krisis", "Siaga") else "Sedang",
                "tier": p["status"],
                "color": p["color"],
                "category": "Menu Pangan Pokok Lokal MBG",
                "title": f"Prioritaskan {p['primary_staple']} Lokal untuk {hub['sppg_city']}",
                "detail": (
                    f"Substitusi 65% karbohidrat SPPG {prov} ke {p['primary_staple']} & {p['secondary_staples'][0]} "
                    f"langsung dari {hub['farmer_hub']} memangkas ketergantungan beras antarpulau."
                ),
                "commodity": p["primary_staple"],
                "forecast_3m_pct": p["primary_staple_forecast_3m_pct"],
                "estimated_saving_idr": saving_est,
                "action_label": "Terapkan Mode Pangan Lokal",
            })
            rec_id += 1

        # Recommendation 2: Pre-buy hedging for high-forecast-spike commodities
        if top_item["forecast_3m_pct"] >= 6.0 or p["status"] in ("Krisis", "Siaga"):
            est_vol_kg = ben * 0.025 * 90
            saving_hedge = int(est_vol_kg * top_item["current_price"] * max(0.04, top_item["forecast_3m_pct"] / 100.0 * 0.55))
            recommendations.append({
                "id": f"rec-{rec_id:03d}",
                "province": prov,
                "priority": "Tinggi" if top_item["forecast_3m_pct"] >= 10.0 else "Sedang",
                "tier": top_item["risk_tier"],
                "color": top_item["risk_color"],
                "category": "Hedging Harga 3 Bulan (AI)",
                "title": f"Kunci Kontrak Panen {top_item['commodity']} di {prov}",
                "detail": (
                    f"Model prediksi 3 bulan memproyeksikan kenaikan {top_item['commodity']} "
                    f"{top_item['forecast_3m_pct']:+.1f}% (Rp {top_item['current_price']:,} -> Rp {top_item['forecast_3m_end_price']:,}). "
                    f"Aktifkan kontrak forward dengan Gapoktan sebelum puncak harga."
                ),
                "commodity": top_item["commodity"],
                "forecast_3m_pct": top_item["forecast_3m_pct"],
                "estimated_saving_idr": saving_hedge,
                "action_label": "Simulasikan Pre-Buy AI",
            })
            rec_id += 1

    return {
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "kpis": {
            "total_farmer_clusters": len(rs.ALL_PROVINCES) * 3,  # 114 Gapoktan clusters aggregated into 38 hub nodes
            "total_sppg_hubs": len(rs.ALL_PROVINCES),
            "total_active_routes": len(routes),
            "daily_meals_capacity": total_beneficiaries,
            "monthly_volume_tons": round(total_monthly_vol, 1),
            "local_sourcing_pct": local_pct,
            "estimated_3m_savings_idr": int(round(total_est_savings)),
            "optimal_routes": optimal_count,
            "buffer_routes": buffer_count,
            "deficit_transfer_routes": transfer_count,
        },
        "nodes": nodes,
        "routes": routes,
        "inventory_feed": inventory_feed[:16],
        "recommendations": recommendations,
    }


# =========================================================
# INTERACTIVE AI OPTIMIZER (POST /api/supply-chain/optimize)
# =========================================================

def _pick_brand_for_tier(item: Dict[str, Any], brand_tier: str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Select (chosen_brand_obj, premium_brand_obj) for a commodity based on brand_tier."""
    brands = item.get("brands") or []
    if not brands:
        fallback = {"brand": item["commodity"], "grade": "standar", "price": item["current_price"], "forecast_m3": item["forecast_3m_end_price"], "forecast_3m_pct": item["forecast_3m_pct"]}
        return fallback, fallback

    prem_b = next((b for b in reversed(brands) if b.get("is_premium")), brands[-1])
    if brand_tier == "premium":
        chosen = prem_b
    elif brand_tier == "standar_pasar":
        chosen = next((b for b in brands if b.get("grade") == "standar"), brands[1] if len(brands) > 1 else brands[0])
    else:
        # subsidi_lokal: prefer subsidi (MinyakKita, SPHP, Sapi Beku Bulog) first, then lokal/curah
        chosen = next((b for b in brands if b.get("is_subsidi")), None)
        if not chosen:
            chosen = next((b for b in brands if b.get("grade") in ("lokal", "curah")), brands[0])
    return chosen, prem_b


def optimize_supply_chain(
    province: str = "Papua",
    beneficiaries: int = 25000,
    horizon_days: int = 90,
    staple_mode: str = "local_adaptive",
    budget_priority: str = "balanced",
    kabupaten: str = "",
    kecamatan: str = "",
    desa: str = "",
    market_tier: str = "pasar_kecamatan",
    brand_tier: str = "subsidi_lokal",
    base_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Phase 2 AI Stock & Supply Chain Optimizer: Petani Wilayah -> SPPG MBG.
    Supports 4-level location (Provinsi -> Kab -> Kec -> Desa + Tipe Pasar),
    brand tier selection (MinyakKita/subsidi_lokal vs standar_pasar vs premium),
    and the full nutritious MBG menu across all 7 categories.
    """
    bdir = base_dir or BASE_DIR
    staples = rs.load_or_build_staples_bundle(bdir)

    prov = rs.normalize_province_name(province or "Papua")
    if prov not in rs.PROVINCE_PROFILES:
        prov = "Papua"

    ben = max(500, min(5_000_000, int(beneficiaries or 25000)))
    horizon = int(horizon_days or 90)
    if horizon not in (30, 60, 90):
        horizon = 90 if horizon > 75 else (60 if horizon > 45 else 30)

    s_mode = "beras_standard" if str(staple_mode).lower() in ("beras_standard", "beras", "rice_only") else "local_adaptive"
    b_prio = str(budget_priority or "balanced").lower()
    if b_prio not in ("balanced", "cost", "resilience"):
        b_prio = "balanced"

    bt_raw = str(brand_tier or "subsidi_lokal").lower().strip()
    b_tier = bt_raw if bt_raw in BRAND_TIER_LABELS else "subsidi_lokal"

    # Fetch exact 4-level Desa-calibrated prices for all 39 commodities
    prices_resp = rs.get_prices_payload(
        province=prov,
        kabupaten=kabupaten,
        kecamatan=kecamatan,
        desa=desa,
        market_tier=market_tier,
        base_dir=bdir,
    )
    loc_obj = prices_resp["location"]
    loc_bd = prices_resp["location_breakdown"]
    items = prices_resp["items"]
    item_by_kom = {x["commodity"]: x for x in items}

    p_info = next(p for p in staples["provinces"] if p["province"] == prov)
    prof = rs.PROVINCE_PROFILES[prov]
    hub = PROVINCE_HUB_META[prov]
    surplus_set = set(prof.get("surplus_commodities", []))

    # Full MBG daily nutritional ration basket across all 7 categories (kg/beneficiary/day)
    basket: List[Tuple[str, str, float]] = []
    if s_mode == "local_adaptive":
        if prof["staple_group"] == "sagu":
            basket.extend([
                ("Sagu", "Karbohidrat Utama (Pangan Lokal)", 0.105),
                ("Singkong/Ubi Kayu", "Karbohidrat Pendamping Lokal", 0.040),
                ("Beras Medium", "Karbohidrat Variasi Menu", 0.025),
            ])
            primary_used = "Sagu"
        elif prof["staple_group"] == "jagung":
            basket.extend([
                ("Jagung Pipilan", "Karbohidrat Utama (Pangan Lokal)", 0.090),
                ("Singkong/Ubi Kayu", "Karbohidrat Pendamping Lokal", 0.038),
                ("Beras Medium", "Karbohidrat Variasi Menu", 0.040),
            ])
            primary_used = "Jagung Pipilan"
        else:
            basket.extend([
                ("Beras Medium", "Karbohidrat Utama", 0.135),
                ("Singkong/Ubi Kayu", "Karbohidrat Variasi Lokal", 0.028),
            ])
            primary_used = "Beras Medium"
    else:
        basket.extend([
            ("Beras Medium", "Karbohidrat Utama (Standar Beras)", 0.145),
            ("Beras Premium", "Karbohidrat Cadangan", 0.020),
        ])
        primary_used = "Beras Medium"

    # Complete MBG menu: Tepung, Tahu & Tempe, Protein Hewani (+Ikan), Sayur, Buah, Minyak/Gula, Bumbu (+Merica, Ketumbar, Garam)
    basket.extend([
        ("Tepung Terigu", "Olahan & Pelapis Lauk", 0.014),
        ("Tahu Putih/Sutera", "Protein Nabati Harian", 0.035),
        ("Tempe Kedelai", "Protein Nabati Harian", 0.035),
        ("Telur Ayam Ras", "Protein Hewani Harian", 0.050),
        ("Daging Ayam Ras", "Protein Hewani Utama", 0.040),
        ("Ikan Segar (Kembung/Tongkol/Lele)", "Protein Ikan & Omega-3", 0.035),
        ("Daging Sapi Murni", "Protein Rotasi Mingguan", 0.010),
        ("Bayam", "Sayuran Hijau Zat Besi", 0.022),
        ("Kangkung", "Sayuran Hijau Harian", 0.020),
        ("Wortel", "Sayuran Vitamin A", 0.022),
        ("Tomat", "Sayuran & Antioksidan", 0.016),
        ("Pisang", "Buah Harian MBG", 0.045),
        ("Jeruk", "Buah Vitamin C", 0.025),
        ("Pepaya", "Buah Serat & Pencernaan", 0.025),
        ("Minyak Goreng", "Minyak Masak Dapur SPPG", 0.016),
        ("Gula Pasir", "Pelengkap Gizi", 0.009),
        ("Bawang Merah", "Bumbu Dasar Segar", 0.007),
        ("Bawang Putih", "Bumbu Dasar Segar", 0.005),
        ("Cabai Rawit Merah", "Hortikultura & Bumbu", 0.004),
        ("Merica / Lada Putih", "Rempah Bumbu Dapur", 0.0012),
        ("Ketumbar", "Rempah Bumbu Dapur", 0.0015),
        ("Garam Beryodium", "Mineral Yodium Wajib", 0.003),
    ])

    safety_mult = 1.35 if b_prio == "resilience" else (0.85 if b_prio == "cost" else 1.05)
    hedge_aggr = 0.72 if b_prio == "cost" else (0.65 if b_prio == "resilience" else 0.58)
    local_bonus = 6.0 if b_prio == "resilience" else (2.0 if b_prio == "balanced" else 0.0)
    if loc_bd.get("zone_type") in ("sentra_tani", "sentra_sagu"):
        local_bonus += 5.0

    allocations: List[Dict[str, Any]] = []
    hedging_strategy: List[Dict[str, Any]] = []
    risk_alerts: List[Dict[str, Any]] = []

    total_req_tons = 0.0
    total_local_tons = 0.0
    total_cost_idr = 0.0
    total_premium_cost_idr = 0.0
    total_savings_idr = 0.0
    total_brand_savings_idr = 0.0
    total_local_income_idr = 0.0
    weighted_safety_days = 0.0
    backup_src = BACKUP_SURPLUS_MAP.get(prof["island"], "Sentra Surplus Nasional")

    horizon_idx = 0 if horizon <= 30 else (1 if horizon <= 60 else 2)
    desa_tag = loc_obj["desa"] or loc_obj["kecamatan"] or loc_obj["kabupaten"] or prov

    for kom, role, kg_per_day in basket:
        item = item_by_kom.get(kom)
        if not item:
            continue
        chosen_b, prem_b = _pick_brand_for_tier(item, b_tier)

        daily_kg = round(ben * kg_per_day, 1)
        req_kg = round(daily_kg * horizon, 1)
        req_tons = round(req_kg / 1000.0, 2)

        is_surplus = kom in surplus_set
        cat = item["category"]
        if kom == prof["primary_staple"] and s_mode == "local_adaptive":
            base_local = 94.0 if hub["surplus"] != "deficit" else 74.0
        elif is_surplus:
            base_local = 90.0
        elif kom in ("Beras Medium", "Beras Premium"):
            base_local = min(95.0, max(18.0, float(prof["rice_sufficiency"])))
        elif cat in ("protein_nabati", "sayuran", "buah"):
            # Tahu/Tempe, fresh greens & local fruits are heavily locally produced near SPPG villages!
            base_local = 88.0 if cat == "protein_nabati" else (84.0 if kom in ("Bayam", "Kangkung", "Pisang", "Pepaya") else 68.0)
        elif kom in prof["secondary_staples"]:
            base_local = 82.0 if hub["surplus"] != "deficit" else 64.0
        elif kom in ("Bawang Putih", "Tepung Terigu"):
            base_local = 26.0
        elif kom in ("Telur Ayam Ras", "Daging Ayam Ras", "Ikan Segar (Kembung/Tongkol/Lele)"):
            if kom.startswith("Ikan") and prof["island"] in ("Papua", "Maluku", "Sulawesi", "Bali & Nusa Tenggara"):
                base_local = 91.0
            else:
                base_local = 85.0 if prof["island"] in ("Jawa", "Sumatera", "Sulawesi", "Bali & Nusa Tenggara") else 44.0
        elif kom in ("Gula Pasir", "Minyak Goreng"):
            base_local = 86.0 if is_surplus else (60.0 if prof["island"] in ("Jawa", "Sumatera", "Kalimantan") else 26.0)
        else:
            base_local = 64.0 if prof["island"] in ("Jawa", "Sumatera", "Sulawesi") else 38.0

        local_pct = round(min(97.0, max(15.0, base_local + local_bonus)), 1)
        local_tons = round(req_tons * (local_pct / 100.0), 2)
        inter_tons = round(max(0.0, req_tons - local_tons), 2)

        sl_days = SHELF_LIFE_DAYS.get(kom, 30)
        base_safety = 14 if sl_days >= 90 else (7 if sl_days >= 14 else 2)
        if p_info["status"] in ("Krisis", "Siaga"):
            base_safety += 3 if sl_days >= 30 else 1
        safety_days = max(1, min(max(2, int(sl_days * 0.45)), int(round(base_safety * safety_mult))))

        cur_price = int(chosen_b["price"])
        prem_price = int(prem_b["price"])
        fc_pct = float(chosen_b.get("forecast_3m_pct", item["forecast_3m_pct"]))
        fc_horizon_key = ("forecast_m1", "forecast_m2", "forecast_m3")[horizon_idx]
        fc_price = int(chosen_b.get(fc_horizon_key, item["forecast_3m"][horizon_idx]["price"]))
        fc_h_pct = round(((fc_price - cur_price) / cur_price) * 100.0, 2) if cur_price else fc_pct

        inter_freight_mult = 1.0 + (prof["logistics_mult"] - 0.92) * 0.30
        unhedged_unit_price = (cur_price * 0.4 + fc_price * 0.6) * (
            (local_pct / 100.0) * 0.96 + (1.0 - local_pct / 100.0) * inter_freight_mult
        )

        if fc_h_pct >= 9.0:
            urgency = "high"
            hedge_sig = (
                f"Pre-Buy Buffer {min(horizon, 60)} Hari + Kontrak Harga Tetap"
                if sl_days >= 45 else
                "Kontrak Panen Bertahap (Forward Offtake Gapoktan)"
            )
            locked_price = cur_price * (1.0 + (fc_h_pct / 100.0) * (1.0 - hedge_aggr))
        elif fc_h_pct >= 4.0:
            urgency = "medium"
            hedge_sig = "Kunci Harga 30 Hari & Buffer Stok Awal"
            locked_price = cur_price * (1.0 + (fc_h_pct / 100.0) * (1.0 - hedge_aggr * 0.75))
        elif fc_h_pct <= -2.0:
            urgency = "low"
            hedge_sig = "Serap Spot Panen Lokal (Harga Turun)"
            locked_price = min(cur_price, fc_price) * 0.98
        else:
            urgency = "low"
            hedge_sig = "Kontrak Panen Reguler (Just-in-Time)"
            locked_price = cur_price * (1.0 + max(0.0, fc_h_pct / 100.0) * 0.35)

        effective_price = locked_price * (
            (local_pct / 100.0) * 0.95 + (1.0 - local_pct / 100.0) * inter_freight_mult
        )
        est_cost = int(round(req_kg * effective_price))
        baseline_cost = int(round(req_kg * max(effective_price, unhedged_unit_price)))
        saving = max(0, baseline_cost - est_cost)

        prem_cost = int(round(req_kg * prem_price * ((local_pct / 100.0) * 0.96 + (1.0 - local_pct / 100.0) * inter_freight_mult)))
        brand_saving = max(0, prem_cost - est_cost)

        if s_mode == "local_adaptive" and kom in ("Sagu", "Jagung Pipilan", "Singkong/Ubi Kayu") and prof["staple_group"] in ("sagu", "jagung"):
            rice_price = item_by_kom["Beras Medium"]["current_price"]
            if rice_price > cur_price:
                saving += int(round(req_kg * (rice_price - cur_price) * 0.45))

        if cat == "protein_nabati":
            farmer_src = f"Koperasi Perajin Tahu/Tempe {desa_tag} (Lokal)"
        elif cat in ("sayuran", "buah") and local_pct >= 60:
            farmer_src = f"Kelompok Tani Horti {desa_tag} (Lokal)"
        elif local_pct >= 50:
            farmer_src = f"{hub['farmer_hub']} (Lokal)"
        else:
            farmer_src = f"Mitra Petani {prov} ({local_pct:.0f}%)"

        allocations.append({
            "commodity": kom,
            "category": cat,
            "category_label": item["category_label"],
            "role": role,
            "selected_brand": chosen_b["brand"],
            "selected_grade": chosen_b["grade"],
            "premium_brand": prem_b["brand"],
            "premium_price": prem_price,
            "brand_saving_idr": brand_saving,
            "required_kg": int(round(req_kg)),
            "required_tons": req_tons,
            "daily_kg": daily_kg,
            "local_sourcing_pct": local_pct,
            "local_tons": local_tons,
            "inter_regional_tons": inter_tons,
            "farmer_source": farmer_src,
            "backup_source": backup_src,
            "safety_stock_days": safety_days,
            "shelf_life_days": sl_days,
            "current_price": cur_price,
            "forecast_3m_price": int(chosen_b.get("forecast_m3", item["forecast_3m_end_price"])),
            "forecast_3m_pct": fc_pct,
            "hedge_signal": hedge_sig,
            "hedge_urgency": urgency,
            "estimated_cost_idr": est_cost,
            "savings_idr": saving,
        })

        if urgency in ("high", "medium"):
            hedging_strategy.append({
                "commodity": kom,
                "brand": chosen_b["brand"],
                "forecast_3m_pct": fc_pct,
                "action": hedge_sig,
                "reason": f"Prediksi {horizon} hari ({chosen_b['brand']}) menunjukkan tren {fc_h_pct:+.1f}%; {item['driver_reason']}",
                "estimated_saving_idr": saving,
                "urgency": urgency,
            })

        if sl_days <= 5 and req_tons >= 10:
            risk_alerts.append({
                "severity": "Siaga" if urgency == "high" else "Waspada",
                "color": rs.TIER_META["Siaga" if urgency == "high" else "Waspada"]["color"],
                "title": f"FIFO Ketat ({sl_days} Hari): {kom}",
                "detail": f"Kebutuhan {req_tons:,.1f} ton ({chosen_b['brand']}) di {loc_obj['display_label']} sangat mudah rusak.",
                "mitigation": f"Jadwalkan pasokan harian/2 hari sekali langsung dari {farmer_src}.",
            })

        total_req_tons += req_tons
        total_local_tons += local_tons
        total_cost_idr += est_cost
        total_premium_cost_idr += prem_cost
        total_savings_idr += saving
        total_brand_savings_idr += brand_saving
        total_local_income_idr += int(round((local_tons * 1000.0) * cur_price * 0.82))
        weighted_safety_days += safety_days * req_tons

    overall_local_pct = round((total_local_tons / total_req_tons) * 100.0, 1) if total_req_tons else 0.0
    overall_inter_pct = round(100.0 - overall_local_pct, 1)
    avg_safety_days = int(round(weighted_safety_days / total_req_tons)) if total_req_tons else 8
    savings_pct = round((total_savings_idr / (total_cost_idr + total_savings_idr)) * 100.0, 1) if total_cost_idr else 0.0
    brand_sav_pct = round((total_brand_savings_idr / total_premium_cost_idr) * 100.0, 1) if total_premium_cost_idr else 0.0

    sc_resilience = round(
        min(
            98.0,
            max(
                32.0,
                overall_local_pct * 0.45
                + p_info["resilience_score"] * 0.35
                + min(20.0, avg_safety_days * 1.1)
                + (5.0 if s_mode == "local_adaptive" else -6.0),
            ),
        ),
        1,
    )
    co2_saved = round(total_local_tons * 0.21, 1)

    if s_mode == "beras_standard" and prof["staple_group"] in ("sagu", "jagung"):
        risk_alerts.insert(0, {
            "severity": "Krisis" if prof["staple_group"] == "sagu" else "Siaga",
            "color": rs.TIER_META["Krisis" if prof["staple_group"] == "sagu" else "Siaga"]["color"],
            "title": f"Ketergantungan Beras Antarpulau Tinggi di {prov}",
            "detail": (
                f"Mode Standar Beras menekan pasokan lokal ke {overall_local_pct:.1f}% dan meningkatkan risiko "
                f"keterlambatan kapal/pesawat. Beralih ke Mode Adaptif Pangan Lokal ({prof['primary_staple']}) sangat disarankan."
            ),
            "mitigation": f"Aktifkan menu MBG berbasis {prof['primary_staple']} & {prof['secondary_staples'][0]} dari {hub['farmer_hub']}.",
        })

    if p_info["status"] in ("Krisis", "Siaga"):
        risk_alerts.append({
            "severity": p_info["status"],
            "color": p_info["color"],
            "title": f"Status Wilayah {p_info['status']} ({prov})",
            "detail": p_info["explanation"],
            "mitigation": f"Siapkan perjanjian pasokan cadangan dengan {backup_src} sebesar {overall_inter_pct:.1f}% kuota.",
        })

    # Highlight MinyakKita vs Bimoli saving explicitly in recommendations!
    mg_alloc = next((a for a in allocations if a["commodity"] == "Minyak Goreng"), None)
    mg_note = (
        f"Memilih {mg_alloc['selected_brand']} ({rs._fmt_rp(mg_alloc['current_price'])}/L) dibanding "
        f"{mg_alloc['premium_brand']} ({rs._fmt_rp(mg_alloc['premium_price'])}/L) bersama bahan lokal "
        f"menghemat total Rp {int(total_brand_savings_idr):,} ({brand_sav_pct:.1f}%)."
        if mg_alloc and total_brand_savings_idr > 0 else
        f"Kebijakan merk {BRAND_TIER_LABELS[b_tier]} diterapkan pada seluruh {len(allocations)} bahan baku MBG."
    )

    recommendations = [
        {
            "priority": "Tinggi",
            "category": "Efisiensi Merk & Subsidi (MinyakKita / SPHP / Lokal)",
            "title": f"Hemat Rp {int(total_brand_savings_idr):,} ({brand_sav_pct:.1f}%) vs Merek Premium",
            "impact": mg_note,
            "action": f"Prioritaskan MinyakKita, Tahu/Tempe perajin desa, dan rempah curah di SPPG {desa_tag}.",
        },
        {
            "priority": "Tinggi",
            "category": "Kedaulatan Petani Wilayah",
            "title": f"Serap {total_local_tons:,.1f} Ton Langsung dari Petani & Perajin {desa_tag}",
            "impact": f"Perputaran ekonomi petani lokal mencapai Rp {int(total_local_income_idr):,} ({overall_local_pct:.1f}% pasokan).",
            "action": f"Terbitkan kontrak offtake {horizon} hari untuk {primary_used}, sayur segar, buah, tahu & tempe lokal.",
        },
        {
            "priority": "Tinggi" if hedging_strategy else "Sedang",
            "category": "Mitigasi Inflasi 3 Bulan",
            "title": f"Aktifkan Hedging Harga pada {len(hedging_strategy)} Komoditas Berisiko",
            "impact": f"Potensi penghematan hedging harga SPPG MBG Rp {int(total_savings_idr):,} ({savings_pct:.1f}%).",
            "action": "Kunci harga kontrak panen sebelum puncak kenaikan Bulan +2 dan +3.",
        },
    ]

    hedging_strategy.sort(key=lambda x: x["forecast_3m_pct"], reverse=True)

    return {
        "status": "success",
        "inputs": {
            "province": prov,
            "kabupaten": loc_obj["kabupaten"],
            "kecamatan": loc_obj["kecamatan"],
            "desa": loc_obj["desa"],
            "market_tier": loc_obj["market_tier"],
            "location_label": loc_obj["display_label"],
            "beneficiaries": ben,
            "horizon_days": horizon,
            "staple_mode": s_mode,
            "budget_priority": b_prio,
            "brand_tier": b_tier,
        },
        "location_breakdown": loc_bd,
        "summary": {
            "total_required_tons": round(total_req_tons, 1),
            "local_farmer_pct": overall_local_pct,
            "inter_regional_pct": overall_inter_pct,
            "estimated_total_cost_idr": int(round(total_cost_idr)),
            "estimated_savings_idr": int(round(total_savings_idr)),
            "savings_pct": savings_pct,
            "brand_tier": b_tier,
            "brand_tier_label": BRAND_TIER_LABELS[b_tier],
            "brand_savings_vs_premium_idr": int(round(total_brand_savings_idr)),
            "brand_savings_vs_premium_pct": brand_sav_pct,
            "location_label": loc_obj["display_label"],
            "location_multiplier": loc_bd["total_multiplier"],
            "resilience_score": sc_resilience,
            "safety_stock_days": avg_safety_days,
            "primary_staple_used": primary_used,
            "co2_logistics_saved_tons": co2_saved,
            "local_farmer_income_idr": int(round(total_local_income_idr)),
        },
        "allocations": allocations,
        "hedging_strategy": hedging_strategy,
        "risk_alerts": risk_alerts[:12],
        "recommendations": recommendations,
    }


# =========================================================
# CACHE LOADING & PUBLIC PAYLOAD GETTERS
# =========================================================

_SC_CACHE: Optional[Dict[str, Any]] = None


def load_or_build_supply_chain_cache(base_dir: Optional[str] = None, force: bool = False) -> Dict[str, Any]:
    global _SC_CACHE
    bdir = base_dir or BASE_DIR
    if _SC_CACHE is not None and not force:
        return _SC_CACHE

    cache_path = os.path.join(bdir, SUPPLY_CHAIN_CACHE_FILE)
    if not force and os.path.exists(cache_path):
        try:
            with open(cache_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict) and loaded.get("nodes") and loaded.get("routes"):
                _SC_CACHE = loaded
                return _SC_CACHE
        except Exception:
            pass

    net = build_supply_chain_network(bdir)
    _SC_CACHE = net
    try:
        with open(cache_path, "w", encoding="utf-8") as f:
            json.dump(net, f, ensure_ascii=False, separators=(",", ":"))
    except Exception:
        pass
    return net


def get_network_payload(province: Optional[str] = None, base_dir: Optional[str] = None) -> Dict[str, Any]:
    net = load_or_build_supply_chain_cache(base_dir)
    focus_prov = rs.normalize_province_name(province) if province and province.strip().lower() not in ("", "all", "nasional") else ""

    return {
        "status": "success",
        "updated_at": net["updated_at"],
        "focus_province": focus_prov or None,
        "kpis": net["kpis"],
        "nodes": net["nodes"],
        "routes": net["routes"],
        "inventory_feed": net["inventory_feed"],
    }


def get_recommendations_payload(province: Optional[str] = None, base_dir: Optional[str] = None) -> Dict[str, Any]:
    net = load_or_build_supply_chain_cache(base_dir)
    recs = list(net.get("recommendations") or [])
    focus_prov = ""
    if province and province.strip().lower() not in ("", "all", "nasional", "semua"):
        focus_prov = rs.normalize_province_name(province)
        filtered = [r for r in recs if r["province"].lower() == focus_prov.lower()]
        if filtered:
            recs = filtered

    return {
        "status": "success",
        "updated_at": net["updated_at"],
        "province": focus_prov or "Nasional",
        "recommendations": recs[:24],
    }


def build_cache(base_dir: Optional[str] = None, save_to_disk: bool = True) -> Dict[str, Any]:
    bdir = base_dir or BASE_DIR
    net = build_supply_chain_network(bdir)
    global _SC_CACHE
    _SC_CACHE = net
    if save_to_disk:
        with open(os.path.join(bdir, SUPPLY_CHAIN_CACHE_FILE), "w", encoding="utf-8") as f:
            json.dump(net, f, ensure_ascii=False, separators=(",", ":"))
    return net


if __name__ == "__main__":
    net = build_cache()
    print(f"[supply_chain_ai] Built {len(net['nodes'])} nodes, {len(net['routes'])} routes, {len(net['recommendations'])} recommendations.")
    print(f"[supply_chain_ai] KPIs: {net['kpis']}")
    opt_local = optimize_supply_chain("Papua", 25000, 90, "local_adaptive", "balanced")
    opt_rice = optimize_supply_chain("Papua", 25000, 90, "beras_standard", "balanced")
    print(f"[supply_chain_ai] Papua local_adaptive -> primary={opt_local['summary']['primary_staple_used']}, local={opt_local['summary']['local_farmer_pct']}%, resilience={opt_local['summary']['resilience_score']}, savings=Rp {opt_local['summary']['estimated_savings_idr']:,}")
    print(f"[supply_chain_ai] Papua beras_standard -> primary={opt_rice['summary']['primary_staple_used']}, local={opt_rice['summary']['local_farmer_pct']}%, resilience={opt_rice['summary']['resilience_score']}, savings=Rp {opt_rice['summary']['estimated_savings_idr']:,}")
