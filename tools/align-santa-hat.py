from pathlib import Path
from PIL import Image, ImageFilter
import math
import statistics

# Align the photographed fur edge to the upper arc of the 14-unit logo circle.
root = Path(__file__).resolve().parents[1]
src = Image.open(root / "web/assets/santa-hat-03.webp").convert("RGBA")
alpha = src.getchannel("A")
width, height = src.size
scale = 16
sx, sy = .094, .075
left = 8.5
# The pompom starts after the fur at x=245.
edge = []
for x in range(245):
    edge.append(max((y for y in range(height) if alpha.getpixel((x, y)) > 150), default=0))
edge = [statistics.median(edge[max(0, x-3):min(245, x+4)]) for x in range(245)]
out = Image.new("RGBA", (44*scale, 32*scale))
for x in range(width):
    dest_x = left + x*sx
    if x < 245:
        dx = max(-13.5, min(13.5, dest_x - 20))
        bottom = 26 - math.sqrt(14**2 - dx**2) + 1.1
        shift = bottom - edge[x]*sy
    else:
        dx = left + 244*sx - 20
        shift = 26 - math.sqrt(14**2 - dx**2) + 1.1 - edge[244]*sy
    strip = src.crop((x, 0, x+1, height))
    if x < 245:
        # Discard faint compression remnants below the measured fur edge.
        cutoff = min(height, round(edge[x]) + 3)
        strip.paste((0, 0, 0, 0), (0, cutoff, 1, height))
    x0 = round(dest_x*scale)
    x1 = round((dest_x+sx)*scale)
    y0 = round(shift*scale)
    if y0 < 0:
        raise ValueError(f"Image exceeds top boundary at {x}")
    strip = strip.resize((max(1,x1-x0), round(height*sy*scale)), Image.Resampling.LANCZOS)
    out.paste(strip, (x0,y0))
out.save(root / "web/assets/santa-hat-aligned.webp", "WEBP", quality=96, method=6)
