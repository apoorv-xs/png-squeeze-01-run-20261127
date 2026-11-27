import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeInputPng, encodeOptimalPng } from './png_codec.ts';

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(inputDir).sort()) {
  const rawBytes = new Uint8Array(readFileSync(join(inputDir, id, 'image.png')));
  const { width, height, rgba } = decodeInputPng(rawBytes);
  const squeezed = encodeOptimalPng(rgba, width, height);
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, 'image.png'), squeezed);
}
