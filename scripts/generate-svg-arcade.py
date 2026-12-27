#!/usr/bin/env python3
"""
Generates a curated, 100% CC0-1.0 sanitized SVG arcade pack (24 crisp vector sprites)
for GameLab games (platformer, sidescroller, top-down, simulations) and verifies
every SVG has zero <script>, zero on* handlers, and zero external hrefs.
"""
import os
import re
import pathlib

OUT_DIR = pathlib.Path("scripts/assets/svg-arcade")
OUT_DIR.mkdir(parents=True, exist_ok=True)

FORBIDDEN_SVG = re.compile(r"<script|\bon[a-z]+\s*=|javascript:|href\s*=\s*[\"']https?://", re.I)

SVGS = {
    "hero-knight": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="20" y="28" width="24" height="24" rx="6" fill="#3b82f6"/>
  <rect x="22" y="10" width="20" height="20" rx="6" fill="#cbd5e1"/>
  <rect x="26" y="16" width="12" height="5" rx="2" fill="#0f172a"/>
  <rect x="28" y="17" width="3" height="3" rx="1" fill="#38bdf8"/>
  <rect x="34" y="17" width="3" height="3" rx="1" fill="#38bdf8"/>
  <path d="M29 10 L32 3 L35 10 Z" fill="#ef4444"/>
  <rect x="44" y="22" width="5" height="20" rx="2" fill="#e2e8f0"/>
  <rect x="42" y="34" width="9" height="4" rx="1" fill="#f59e0b"/>
  <rect x="22" y="52" width="7" height="8" rx="2" fill="#1e293b"/>
  <rect x="35" y="52" width="7" height="8" rx="2" fill="#1e293b"/>
</svg>""",
    "hero-ninja": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <circle cx="32" cy="22" r="13" fill="#1e293b"/>
  <rect x="20" y="17" width="24" height="8" rx="3" fill="#fde68a"/>
  <circle cx="27" cy="21" r="2.2" fill="#0f172a"/>
  <circle cx="37" cy="21" r="2.2" fill="#0f172a"/>
  <rect x="19" y="13" width="26" height="4" rx="2" fill="#ef4444"/>
  <path d="M45 15 L56 12 L54 18 Z" fill="#ef4444"/>
  <rect x="21" y="34" width="22" height="20" rx="6" fill="#0f172a"/>
  <rect x="21" y="42" width="22" height="4" fill="#ef4444"/>
</svg>""",
    "buddy-owl": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <ellipse cx="32" cy="36" rx="18" ry="20" fill="#8b5cf6"/>
  <ellipse cx="32" cy="40" rx="11" ry="12" fill="#ede9fe"/>
  <circle cx="25" cy="28" r="6" fill="#fff"/>
  <circle cx="39" cy="28" r="6" fill="#fff"/>
  <circle cx="26" cy="28" r="3" fill="#0f172a"/>
  <circle cx="38" cy="28" r="3" fill="#0f172a"/>
  <polygon points="32,31 28,36 36,36" fill="#f59e0b"/>
  <polygon points="18,18 24,22 20,27" fill="#7c3aed"/>
  <polygon points="46,18 40,22 44,27" fill="#7c3aed"/>
</svg>""",
    "buddy-fox": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <polygon points="14,12 26,24 14,28" fill="#f97316"/>
  <polygon points="50,12 38,24 50,28" fill="#f97316"/>
  <circle cx="32" cy="34" r="18" fill="#f97316"/>
  <path d="M16 36 Q32 54 48 36 Q32 42 16 36 Z" fill="#fff7ed"/>
  <circle cx="25" cy="32" r="3" fill="#0f172a"/>
  <circle cx="39" cy="32" r="3" fill="#0f172a"/>
  <circle cx="32" cy="39" r="3" fill="#0f172a"/>
</svg>""",
    "buddy-bot": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <line x1="32" y1="8" x2="32" y2="16" stroke="#38bdf8" stroke-width="3" stroke-linecap="round"/>
  <circle cx="32" cy="7" r="4" fill="#facc15"/>
  <rect x="14" y="16" width="36" height="32" rx="10" fill="#0ea5e9"/>
  <rect x="20" y="24" width="24" height="14" rx="5" fill="#0f172a"/>
  <circle cx="27" cy="31" r="3.5" fill="#38bdf8"/>
  <circle cx="37" cy="31" r="3.5" fill="#38bdf8"/>
  <rect x="26" y="48" width="12" height="8" rx="3" fill="#0284c7"/>
</svg>""",
    "enemy-slime": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M10 46 C10 22 20 14 32 14 C44 14 54 22 54 46 C54 52 46 54 32 54 C18 54 10 52 10 46 Z" fill="#f43f5e"/>
  <ellipse cx="24" cy="25" rx="5" ry="3" fill="#fda4af" opacity="0.7"/>
  <circle cx="24" cy="36" r="4" fill="#fff"/>
  <circle cx="40" cy="36" r="4" fill="#fff"/>
  <circle cx="25" cy="36" r="2" fill="#0f172a"/>
  <circle cx="41" cy="36" r="2" fill="#0f172a"/>
</svg>""",
    "enemy-ghost": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M14 54 V28 C14 16 22 10 32 10 C42 10 50 16 50 28 V54 L42 48 L36 54 L32 48 L28 54 L22 48 Z" fill="#e2e8f0"/>
  <circle cx="25" cy="29" r="4" fill="#0f172a"/>
  <circle cx="39" cy="29" r="4" fill="#0f172a"/>
  <ellipse cx="32" cy="39" rx="4" ry="5" fill="#0f172a"/>
</svg>""",
    "enemy-dragon": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M8 30 L22 22 L20 38 Z" fill="#16a34a"/>
  <path d="M56 30 L42 22 L44 38 Z" fill="#16a34a"/>
  <circle cx="32" cy="34" r="17" fill="#22c55e"/>
  <polygon points="22,18 26,8 30,18" fill="#facc15"/>
  <polygon points="34,18 38,8 42,18" fill="#facc15"/>
  <circle cx="26" cy="31" r="3.5" fill="#fef08a"/>
  <circle cx="38" cy="31" r="3.5" fill="#fef08a"/>
  <circle cx="26" cy="31" r="1.8" fill="#0f172a"/>
  <circle cx="38" cy="31" r="1.8" fill="#0f172a"/>
  <path d="M24 42 Q32 47 40 42" stroke="#14532d" stroke-width="3" fill="none" stroke-linecap="round"/>
</svg>""",
    "ship-blue": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <polygon points="58,32 18,14 24,32 18,50" fill="#38bdf8"/>
  <polygon points="54,32 24,20 28,32 24,44" fill="#0284c7"/>
  <ellipse cx="38" cy="32" rx="7" ry="4" fill="#e0f2fe"/>
  <polygon points="18,26 6,32 18,38" fill="#f97316"/>
</svg>""",
    "ship-gold": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <polygon points="58,32 18,16 25,32 18,48" fill="#fbbf24"/>
  <polygon points="52,32 26,22 30,32 26,42" fill="#d97706"/>
  <ellipse cx="38" cy="32" rx="6" ry="3.5" fill="#fef9c3"/>
  <polygon points="18,27 8,32 18,37" fill="#38bdf8"/>
</svg>""",
    "hazard-meteor": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <polygon points="32,6 50,14 58,34 48,54 26,58 10,46 8,24 18,10" fill="#78716c"/>
  <circle cx="24" cy="24" r="6" fill="#57534e"/>
  <circle cx="42" cy="36" r="8" fill="#57534e"/>
  <circle cx="28" cy="44" r="4" fill="#44403c"/>
</svg>""",
    "item-star": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <polygon points="32,6 39,23 58,24 43,36 48,55 32,44 16,55 21,36 6,24 25,23" fill="#facc15" stroke="#ca8a04" stroke-width="2.5" stroke-linejoin="round"/>
</svg>""",
    "item-coin": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <circle cx="32" cy="32" r="24" fill="#facc15" stroke="#ca8a04" stroke-width="4"/>
  <circle cx="32" cy="32" r="16" fill="#fde047"/>
  <rect x="29" y="21" width="6" height="22" rx="3" fill="#ca8a04"/>
</svg>""",
    "item-gem": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <polygon points="32,6 54,24 32,58 10,24" fill="#38bdf8" stroke="#0284c7" stroke-width="2.5" stroke-linejoin="round"/>
  <polygon points="32,6 42,24 32,58 22,24" fill="#7dd3fc" opacity="0.65"/>
</svg>""",
    "item-heart": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M32 54 C14 42 8 31 8 22 C8 14 14 8 22 8 C27 8 30 11 32 15 C34 11 37 8 42 8 C50 8 56 14 56 22 C56 31 50 42 32 54 Z" fill="#ef4444" stroke="#b91c1c" stroke-width="2.5"/>
</svg>""",
    "item-key": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <circle cx="20" cy="32" r="12" fill="none" stroke="#facc15" stroke-width="6"/>
  <rect x="30" y="29" width="26" height="6" rx="3" fill="#facc15"/>
  <rect x="44" y="35" width="5" height="9" rx="2" fill="#facc15"/>
  <rect x="51" y="35" width="5" height="7" rx="2" fill="#facc15"/>
</svg>""",
    "item-chest": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="8" y="20" width="48" height="34" rx="6" fill="#92400e" stroke="#451a03" stroke-width="3"/>
  <rect x="8" y="28" width="48" height="6" fill="#f59e0b"/>
  <rect x="27" y="26" width="10" height="12" rx="2" fill="#fde047" stroke="#92400e" stroke-width="2"/>
</svg>""",
    "item-shield": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M32 6 L54 15 V33 C54 46 44 54 32 58 C20 54 10 46 10 33 V15 Z" fill="#38bdf8" stroke="#0369a1" stroke-width="3"/>
  <path d="M32 12 L48 19 V33 C48 42 40 49 32 52 Z" fill="#7dd3fc" opacity="0.5"/>
</svg>""",
    "item-potion": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="25" y="8" width="14" height="7" rx="2" fill="#92400e"/>
  <rect x="27" y="15" width="10" height="9" fill="#cbd5e1"/>
  <circle cx="32" cy="40" r="18" fill="#06b6d4" stroke="#cffafe" stroke-width="3"/>
  <ellipse cx="26" cy="34" rx="4" ry="6" fill="#a5f3fc" opacity="0.7"/>
</svg>""",
    "sim-fish": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 48">
  <polygon points="16,24 2,10 2,38" fill="#2dd4bf"/>
  <ellipse cx="36" cy="24" rx="22" ry="14" fill="#14b8a6"/>
  <circle cx="48" cy="20" r="4" fill="#fff"/>
  <circle cx="49" cy="20" r="2" fill="#0f172a"/>
</svg>""",
    "sim-predator": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 48">
  <polygon points="16,24 2,8 6,24 2,40" fill="#e11d48"/>
  <polygon points="30,10 40,2 38,14" fill="#be123c"/>
  <ellipse cx="36" cy="24" rx="24" ry="14" fill="#f43f5e"/>
  <circle cx="49" cy="19" r="3.5" fill="#fef08a"/>
  <circle cx="50" cy="19" r="1.8" fill="#0f172a"/>
</svg>""",
    "sim-food": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <circle cx="16" cy="16" r="10" fill="#4ade80"/>
  <circle cx="13" cy="13" r="3.5" fill="#bbf7d0"/>
</svg>""",
    "env-tree": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="27" y="40" width="10" height="20" rx="2" fill="#92400e"/>
  <circle cx="32" cy="26" r="18" fill="#22c55e"/>
  <circle cx="22" cy="30" r="12" fill="#16a34a"/>
  <circle cx="42" cy="30" r="12" fill="#16a34a"/>
</svg>""",
    "env-cloud": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 48">
  <circle cx="26" cy="28" r="14" fill="#f8fafc"/>
  <circle cx="42" cy="22" r="18" fill="#f8fafc"/>
  <circle cx="58" cy="28" r="13" fill="#f8fafc"/>
  <rect x="24" y="28" width="36" height="14" fill="#f8fafc"/>
</svg>""",
}

for name, svg in SVGS.items():
    assert not FORBIDDEN_SVG.search(svg), f"Unsafe SVG pattern in {name}"
    (OUT_DIR / f"{name}.svg").write_text(svg.strip() + "\n", encoding="utf-8")

(OUT_DIR / "LICENSE.txt").write_text(
    "CC0 1.0 Universal (Public Domain Dedication) — GameLab Curated SVG Arcade Pack.\n",
    encoding="utf-8",
)
print(f"Generated & sanitized {len(SVGS)} CC0 SVG assets in {OUT_DIR}")
