"""Generate RecipMe brand assets directly from the owner-approved master PNG.

No redrawing / re-vectorization: the toque is extracted mechanically
(chroma-key of the sage background) and re-assembled per asset target.

Master: apps/mobile/assets/brand/recipme-icon-master.png (1024x1024)
Targets (apps/mobile/assets/):
  icon.png                     1024 RGBA  = master as-is (sage bg)
  android-icon-foreground.png   432 RGBA  toque, transparent, ~66% safe zone
  android-icon-monochrome.png   432 RGBA  solid silhouette, transparent
  splash-icon.png              1024 RGBA  toque, transparent (light splash)
  splash-icon-dark.png         1024 RGBA  toque, outline recolored light
"""
import numpy as np
from PIL import Image
import os, sys

ROOT = os.path.normpath(os.path.join(os.path.dirname(__file__), '..'))
MASTER = os.path.join(ROOT, 'assets', 'brand', 'recipme-icon-master.png')
OUT = os.path.join(ROOT, 'assets')

BG = np.array([221, 229, 210])      # sage #DDE5D2
OUTLINE_DARK = (64, 86, 56)         # ~#405638 (measured dark-green)
OUTLINE_LIGHT = (175, 197, 154)     # #AFC59A dark-theme primary

im = Image.open(MASTER).convert('RGBA')
a = np.asarray(im).astype(np.int16)
rgb, alpha = a[..., :3], a[..., 3]

# --- alpha: flood-fill the sage background from the border.
# Everything not reachable is part of the toque (outline + cream interior),
# so the interior keeps full opacity even though cream ≈ sage in color.
from collections import deque

H, W = rgb.shape[:2]
dist = np.abs(rgb - BG.astype(np.int16)).max(axis=-1).astype(np.float32)
bg_like = dist < 45  # sage-ish pixels the flood can traverse
vis = np.zeros((H, W), dtype=bool)
q = deque()
for x in range(W):
    for y in (0, H - 1):
        if bg_like[y, x] and not vis[y, x]:
            vis[y, x] = True; q.append((y, x))
for y in range(H):
    for x in (0, W - 1):
        if bg_like[y, x] and not vis[y, x]:
            vis[y, x] = True; q.append((y, x))
while q:
    y, x = q.popleft()
    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        ny, nx = y + dy, x + dx
        if 0 <= ny < H and 0 <= nx < W and bg_like[ny, nx] and not vis[ny, nx]:
            vis[ny, nx] = True; q.append((ny, nx))

glyph = ~vis
# soft edge: ramp alpha only on the 2-px boundary ring of the glyph
edge_ramp = np.clip((dist - 8.0) / 14.0, 0, 1)
glyph_a = np.where(glyph, edge_ramp * 255.0, 0.0)
glyph_a = np.minimum(glyph_a, alpha.astype(np.float32))

ys, xs = np.where(glyph_a > 8)
y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
print('toque bbox:', x0, y0, x1, y1, 'of', im.size)

def crop_toque():
    return a[y0:y1 + 1, x0:x1 + 1].copy(), glyph_a[y0:y1 + 1, x0:x1 + 1]

def to_rgba(px, al):
    out = np.zeros((px.shape[0], px.shape[1], 4), dtype=np.uint8)
    out[..., :3] = np.clip(px[..., :3], 0, 255).astype(np.uint8)
    out[..., 3] = al.astype(np.uint8)
    return Image.fromarray(out, 'RGBA')

# --- 1. icon.png : master verbatim ---
im.save(os.path.join(OUT, 'icon.png'))

# --- 2. adaptive foreground 432: toque centered, 66% safe zone ---
SAFE = int(432 * 0.66)
px, al = crop_toque()
scale = SAFE / max(px.shape[0], px.shape[1])
nw, nh = int(px.shape[1] * scale), int(px.shape[0] * scale)
fg = to_rgba(px, al).resize((nw, nh), Image.LANCZOS)
canvas = Image.new('RGBA', (432, 432), (0, 0, 0, 0))
canvas.paste(fg, ((432 - nw) // 2, (432 - nh) // 2), fg)
canvas.save(os.path.join(OUT, 'android-icon-foreground.png'))

# --- 3. monochrome 432: same silhouette, single brand color ---
mono = np.zeros_like(px)
mono[..., :3] = OUTLINE_DARK
canvas_m = Image.new('RGBA', (432, 432), (0, 0, 0, 0))
fm = to_rgba(mono, al).resize((nw, nh), Image.LANCZOS)
canvas_m.paste(fm, ((432 - nw) // 2, (432 - nh) // 2), fm)
canvas_m.save(os.path.join(OUT, 'android-icon-monochrome.png'))

# --- 4/5. splash icons 1024: toque on transparency, centered ---
# glyph ~ same relative size as in master (it is already centered)
def splash(outline_rgb, name):
    sp = a.copy()
    dark = (rgb[..., 0] < 130) & (rgb[..., 1] < 140) & (rgb[..., 2] < 120)
    sp[..., 0][dark] = outline_rgb[0]
    sp[..., 1][dark] = outline_rgb[1]
    sp[..., 2][dark] = outline_rgb[2]
    out = np.zeros((1024, 1024, 4), dtype=np.uint8)
    out[..., :3] = np.clip(sp[..., :3], 0, 255).astype(np.uint8)
    out[..., 3] = glyph_a.astype(np.uint8)
    Image.fromarray(out, 'RGBA').save(os.path.join(OUT, name))

splash(OUTLINE_DARK, 'splash-icon.png')
splash(OUTLINE_LIGHT, 'splash-icon-dark.png')

print('assets written to', OUT)
