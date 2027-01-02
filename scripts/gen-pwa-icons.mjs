import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const brandDir = resolve(root, "public/brand");
const sourcePath = resolve(brandDir, "heinote-icon.png");

async function main() {
  const source = sharp(sourcePath).ensureAlpha();
  const meta = await source.metadata();
  if (!meta.width || !meta.height) {
    throw new Error("Invalid source icon dimensions");
  }
  const raw = await source.raw().toBuffer();
  const sampleX = Math.round(meta.width * 0.12);
  const sampleY = Math.round(meta.height * 0.12);
  const offset = (sampleY * meta.width + sampleX) * 4;
  const bg = {
    r: raw[offset],
    g: raw[offset + 1],
    b: raw[offset + 2],
    alpha: 1,
  };

  const pngOpts = { compressionLevel: 9, palette: true, quality: 95, effort: 10 };

  await sharp(sourcePath)
    .resize(192, 192, { fit: "contain" })
    .png(pngOpts)
    .toFile(resolve(brandDir, "heinote-icon-192.png"));

  for (const size of [192, 512]) {
    const innerSize = Math.round(size * 0.74);
    const pad = Math.round((size - innerSize) / 2);
    const resized = await sharp(sourcePath)
      .resize(innerSize, innerSize, { fit: "contain" })
      .png()
      .toBuffer();

    await sharp({
      create: {
        width: size,
        height: size,
        channels: 4,
        background: bg,
      },
    })
      .composite([{ input: resized, left: pad, top: pad }])
      .png(pngOpts)
      .toFile(resolve(brandDir, `heinote-icon-maskable-${size}.png`));
  }

  for (const name of [
    "heinote-icon-192.png",
    "heinote-icon-maskable-192.png",
    "heinote-icon-maskable-512.png",
  ]) {
    const info = await sharp(resolve(brandDir, name)).metadata();
    console.log(`${name}: ${info.width}x${info.height} (${info.format})`);
  }
}

await main();
