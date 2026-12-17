"""Draws the Zephir icon (green Z on true black) as .ico and Android PNGs."""
import os, sys
from PIL import Image, ImageDraw

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

def draw(size):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 255))
    d = ImageDraw.Draw(img)
    s = size / 64
    d.rectangle([2*s, 2*s, 62*s, 62*s], outline=(28, 28, 28, 255), width=max(1, round(2*s)))
    w = max(2, round(6*s))
    green = (0, 255, 102, 255)
    d.line([(16*s, 18*s), (48*s, 18*s)], fill=green, width=w)
    d.line([(48*s, 18*s), (16*s, 46*s)], fill=green, width=w)
    d.line([(16*s, 46*s), (48*s, 46*s)], fill=green, width=w)
    d.rectangle([44*s, 50*s, 52*s, 54*s], fill=green)
    return img

big = draw(256)
big.save(os.path.join(root, "installer", "zephir.ico"), sizes=[(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])
res = os.path.join(root, "android", "app", "src", "main", "res")
for folder, px in {"mipmap-mdpi":48, "mipmap-hdpi":72, "mipmap-xhdpi":96, "mipmap-xxhdpi":144, "mipmap-xxxhdpi":192}.items():
    os.makedirs(os.path.join(res, folder), exist_ok=True)
    draw(px).convert("RGB").save(os.path.join(res, folder, "ic_launcher.png"))
print("icons written")
