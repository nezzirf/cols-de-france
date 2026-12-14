// Allège les vélos d'un seul maillage sans changement visible : moins de triangles (écart maximal réglé par --error),
// textures plafonnées (couleur 4096, relief et brillance 2048), fichiers compressés meshopt.
// Les originaux restent dans l'historique git ; à ne lancer qu'une fois sur chaque original.
// Usage : node scripts/optimize-bikes.mjs <dossier de sortie> <fichier.glb>... [--error=0.0004] [--target=300000]
import fs from 'node:fs';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

const args = process.argv.slice(2);
const option = (name, fallback) => Number(args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback);
const [outDir, ...files] = args.filter((a) => !a.startsWith('--'));
const ERROR = option('error', 0.0004);
const TARGET = option('target', 300_000);
const COLOR_MAX = option('color', 4096);
const DATA_MAX = option('data', 2048);
/** Ces vélos sont repeints sommet par sommet : moins de sommets brouillerait la peinture, on ne touche qu'aux textures de secours. */
const KEEP_GEOMETRY = ['pinarello-dogma.glb', 'van-rysel-rcrf.glb'];
/** Sur ce modèle, un allègement déforme le lettrage du cadre : triangles conservés, textures gardées en 4096. */
const KEEP_SHAPE = ['wilier-filante.glb'];
const FALLBACK_MAX = 1024;

const WIDTH = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function read(file) {
  const b = fs.readFileSync(file);
  const jsonLength = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + jsonLength));
  const bin = b.subarray(28 + jsonLength);
  /** Contenu décompressé d'une vue, avec son pas. */
  const view = (index) => {
    const v = json.bufferViews[index];
    const c = v.extensions?.EXT_meshopt_compression;
    if (!c) return { data: bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength), stride: v.byteStride };
    const data = new Uint8Array(c.count * c.byteStride);
    MeshoptDecoder.decodeGltfBuffer(data, c.count, c.byteStride, bin.subarray(c.byteOffset ?? 0, (c.byteOffset ?? 0) + c.byteLength), c.mode, c.filter);
    return { data: Buffer.from(data.buffer), stride: v.byteStride ?? c.byteStride };
  };
  /** Octets d'un attribut, éléments serrés (complétés à un multiple de 4). */
  const attribute = (index) => {
    const a = json.accessors[index];
    const { data, stride } = view(a.bufferView);
    const size = WIDTH[a.componentType] * COUNT[a.type];
    const step = stride ?? size;
    const packed = a.type === 'SCALAR' ? size : Math.ceil(size / 4) * 4;
    const out = Buffer.alloc(a.count * packed);
    for (let i = 0; i < a.count; i++) data.copy(out, i * packed, (a.byteOffset ?? 0) + i * step, (a.byteOffset ?? 0) + i * step + size);
    return { accessor: a, data: out, stride: packed };
  };
  return { json, view, attribute };
}

/** Image réduite de moitié autant de fois qu'il faut pour tenir dans `max` pixels (moyenne de 4 pixels). */
function shrink(bytes, mime, max) {
  const isPng = mime === 'image/png';
  let image = isPng ? PNG.sync.read(Buffer.from(bytes)) : jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 2048, maxResolutionInMP: 100 });
  if (Math.max(image.width, image.height) <= max) return null;
  while (Math.max(image.width, image.height) > max) {
    const width = image.width >> 1;
    const height = image.height >> 1;
    const data = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const s = (2 * y * image.width + 2 * x) * 4;
        const t = s + image.width * 4;
        for (let c = 0; c < 4; c++) data[o + c] = (image.data[s + c] + image.data[s + 4 + c] + image.data[t + c] + image.data[t + 4 + c] + 2) >> 2;
      }
    }
    image = { width, height, data };
  }
  if (!isPng) return jpeg.encode(image, 92).data;
  const png = new PNG({ width: image.width, height: image.height });
  png.data = image.data;
  return PNG.sync.write(png);
}

async function optimize(file) {
  const { json, view, attribute } = read(file);
  const name = path.basename(file);
  const primitive = json.meshes[0].primitives[0];
  const names = Object.keys(primitive.attributes);
  const attributes = names.map((n) => attribute(primitive.attributes[n]));
  const position = attributes[names.indexOf('POSITION')];
  const indexData = attribute(primitive.indices);
  let indices = new Uint32Array(indexData.accessor.count);
  for (let i = 0; i < indices.length; i++) indices[i] = indexData.accessor.componentType === 5125 ? indexData.data.readUInt32LE(i * 4) : indexData.data.readUInt16LE(i * 2);
  const before = indices.length / 3;
  let error = 0;
  if (!KEEP_GEOMETRY.includes(name) && !KEEP_SHAPE.includes(name)) {
    const positions = new Float32Array(position.data.buffer, position.data.byteOffset, position.accessor.count * 3);
    [indices, error] = MeshoptSimplifier.simplify(indices, positions, 3, Math.min(indices.length, TARGET * 3), ERROR);
  }
  // Sommets réordonnés (et ceux devenus inutiles retirés) : plus rapide à dessiner et mieux compressé.
  indices = new Uint32Array(indices);
  const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, false);
  for (const a of attributes) {
    const out = Buffer.alloc(unique * a.stride);
    for (let i = 0; i < a.accessor.count; i++) if (remap[i] !== 0xffffffff) a.data.copy(out, remap[i] * a.stride, i * a.stride, (i + 1) * a.stride);
    a.data = out;
    a.accessor.count = unique;
  }

  const chunks = [];
  let offset = 0;
  let fallback = 0;
  const push = (data) => {
    const at = offset;
    const padded = Buffer.alloc(Math.ceil(data.length / 4) * 4);
    Buffer.from(data.buffer, data.byteOffset, data.length).copy(padded);
    chunks.push(padded);
    offset += padded.length;
    return at;
  };
  const views = [];
  const accessors = [];
  const compressed = (data, count, stride, mode, target) => {
    const encoded = MeshoptEncoder.encodeGltfBuffer(new Uint8Array(data.buffer, data.byteOffset, count * stride), count, stride, mode);
    const at = push(encoded);
    views.push({
      buffer: 1,
      byteOffset: fallback,
      byteLength: count * stride,
      ...(mode === 'ATTRIBUTES' ? { byteStride: stride } : {}),
      target,
      extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: at, byteLength: encoded.length, byteStride: stride, count, mode } },
    });
    fallback += Math.ceil((count * stride) / 4) * 4;
    return views.length - 1;
  };
  names.forEach((n, i) => {
    const a = attributes[i];
    const { byteOffset, bufferView, ...rest } = a.accessor;
    primitive.attributes[n] = accessors.push({ ...rest, bufferView: compressed(a.data, unique, a.stride, 'ATTRIBUTES', 34962) }) - 1;
  });
  primitive.indices = accessors.push({ bufferView: compressed(Buffer.from(indices.buffer), indices.length, 4, 'TRIANGLES', 34963), componentType: 5125, count: indices.length, type: 'SCALAR' }) - 1;

  const data = new Set((json.materials ?? []).flatMap((m) => [m.normalTexture?.index, m.pbrMetallicRoughness?.metallicRoughnessTexture?.index]).filter((i) => i !== undefined).map((i) => json.textures[i].source));
  (json.images ?? []).forEach((image, i) => {
    const bytes = view(image.bufferView).data;
    const max = KEEP_GEOMETRY.includes(name) ? FALLBACK_MAX : data.has(i) ? DATA_MAX : COLOR_MAX;
    const small = shrink(bytes, image.mimeType, max) ?? bytes;
    image.bufferView = views.push({ buffer: 0, byteOffset: push(small), byteLength: small.length }) - 1;
  });

  json.accessors = accessors;
  json.bufferViews = views;
  json.buffers = [{ byteLength: offset }, { byteLength: fallback, extensions: { EXT_meshopt_compression: { fallback: true } } }];
  for (const key of ['extensionsUsed', 'extensionsRequired']) json[key] = [...new Set([...(json[key] ?? []), 'EXT_meshopt_compression', 'KHR_mesh_quantization'])];
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write('glTF', 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + text.length + offset, 8);
  header.writeUInt32LE(text.length, 12);
  header.write('JSON', 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(offset, 0);
  binHeader.write('BIN\0', 4);
  const out = Buffer.concat([header, text, binHeader, ...chunks]);
  fs.writeFileSync(path.join(outDir, name), out);
  console.log(name, `${(fs.statSync(file).size / 1e6).toFixed(1)} -> ${(out.length / 1e6).toFixed(1)} Mo`, `triangles ${Math.round(before)} -> ${indices.length / 3}`, `écart ${error.toExponential(1)}`);
}

await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);
fs.mkdirSync(outDir, { recursive: true });
for (const file of files) await optimize(file);
