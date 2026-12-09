import { parse as parseYaml } from 'yaml';
import type { Footprint, MapKind, MapPackage, Pose, Quaternion, RasterMap, RobotConfig, Transform, Vec3 } from '../domain';

const MAX_RASTER_PIXELS = 100_000_000;
const IDENTITY: Pose = { position: [0, 0, 0], orientation: [0, 0, 0, 1] };

function rpyQuaternion([roll, pitch, yaw]: Vec3): Quaternion {
  const cr = Math.cos(roll / 2), sr = Math.sin(roll / 2);
  const cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
  const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2);
  return [sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy,
    cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy];
}

export const DEFAULT_ROBOT_CONFIG: RobotConfig = {
  source: 'Product RobotDescription.urdf and motion_control_config.yaml',
  transforms: [
    { parent: 'BASE_LINK', child: 'LEFT_LIDAR', position: [0.5428, 0.268, 0.181], orientation: rpyQuaternion([3.14159265, 0, 0]) },
    { parent: 'BASE_LINK', child: 'RIGHT_LIDAR', position: [0.5428, -0.268, 0.181], orientation: rpyQuaternion([3.14159265, 0, 3.14159265]) },
    { parent: 'BASE_LINK', child: 'IMU_LINK', position: [0, 0, 0], orientation: rpyQuaternion([-0.016495896, -0.013735967, 0]) },
  ],
  footprint: { front: 0.828, rear: 0.243, halfWidth: 0.30, source: 'motion_control_config.yaml dwa.footprint' },
};

function rasterSize(width: number, height: number): number {
  const size = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      !Number.isSafeInteger(size) || size > MAX_RASTER_PIXELS) {
    throw new Error(`Invalid raster dimensions ${width} × ${height}. Dimensions must be positive integers with at most ${MAX_RASTER_PIXELS} pixels.`);
  }
  return size;
}

function isWhitespace(byte: number): boolean {
  return byte === 9 || byte === 10 || byte === 11 || byte === 12 || byte === 13 || byte === 32;
}

export function parsePgm(bytes: Uint8Array): { width: number; height: number; pixels: Uint8Array } {
  let cursor = 0;
  function token(): string | null {
    while (cursor < bytes.length) {
      if (isWhitespace(bytes[cursor])) cursor++;
      else if (bytes[cursor] === 35) {
        while (cursor < bytes.length && bytes[cursor] !== 10 && bytes[cursor] !== 13) cursor++;
      } else break;
    }
    const start = cursor;
    while (cursor < bytes.length && !isWhitespace(bytes[cursor]) && bytes[cursor] !== 35) cursor++;
    return cursor === start ? null : new TextDecoder('ascii').decode(bytes.subarray(start, cursor));
  }
  function integer(label: string): number {
    const value = token();
    if (value === null || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error(`Invalid PGM ${label}. Expected an unsigned integer.`);
    }
    return Number(value);
  }
  const magic = token();
  if (magic !== 'P2' && magic !== 'P5') throw new Error('Unsupported PGM format. Use a P2 or P5 image.');
  const width = integer('width'), height = integer('height');
  const size = rasterSize(width, height);
  const maximum = integer('maximum value');
  if (maximum < 1 || maximum > 65535) throw new Error('Invalid PGM maximum value. Expected 1 through 65535.');
  const pixels = new Uint8Array(size);
  if (magic === 'P2') {
    for (let index = 0; index < size; index++) {
      const sample = integer(`pixel ${index + 1}`);
      if (sample > maximum) throw new Error(`PGM pixel ${index + 1} exceeds the maximum value ${maximum}.`);
      pixels[index] = Math.round(sample * 255 / maximum);
    }
    if (token() !== null) throw new Error(`PGM contains more than the expected ${size} pixels.`);
  } else {
    if (cursor >= bytes.length || !isWhitespace(bytes[cursor])) throw new Error('PGM binary header must end with whitespace.');
    // Only the header delimiter is consumed. A whitespace byte can be the first raster sample.
    if (bytes[cursor++] === 13 && bytes[cursor] === 10) cursor++;
    const sampleBytes = maximum < 256 ? 1 : 2;
    if (bytes.length - cursor !== size * sampleBytes) {
      throw new Error(`PGM raster length is ${bytes.length - cursor} bytes. Expected ${size * sampleBytes} bytes for ${width} × ${height}.`);
    }
    for (let index = 0; index < size; index++) {
      const sample = sampleBytes === 1 ? bytes[cursor++] : bytes[cursor++] * 256 + bytes[cursor++];
      if (sample > maximum) throw new Error(`PGM pixel ${index + 1} exceeds the maximum value ${maximum}.`);
      pixels[index] = Math.round(sample * 255 / maximum);
    }
  }
  return { width, height, pixels };
}

type FolderFile = { file: File; path: string };
type MapMetadata = {
  entry: FolderFile; kind: MapKind; set: string; image: string; resolution: number;
  origin: Vec3; negate: boolean; occupiedThreshold: number; freeThreshold: number;
};

function normalizePath(value: string): string {
  const parts: string[] = [];
  for (const part of value.replaceAll('\\', '/').replace(/^[A-Za-z]:/, '').split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a mapping.`);
  return value as Record<string, unknown>;
}

function yaml(text: string, label: string): unknown {
  try { return parseYaml(text) as unknown; }
  catch (error) { throw new Error(`Cannot parse ${label}. ${error instanceof Error ? error.message : String(error)}`); }
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number.`);
  return value;
}

function numericVector(value: unknown, label: string): Vec3 {
  if (!Array.isArray(value) || value.length !== 3) throw new Error(`${label} must contain exactly three numbers.`);
  return value.map((item, index) => finiteNumber(item, `${label}[${index}]`)) as Vec3;
}

function mapMetadata(value: unknown, entry: FolderFile): MapMetadata | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (!['image', 'resolution', 'origin'].some(key => key in data)) return null;
  const label = entry.path;
  if (typeof data.image !== 'string' || data.image.trim() === '') throw new Error(`${label} needs an image path.`);
  const resolution = finiteNumber(data.resolution, `${label} resolution`);
  if (resolution <= 0) throw new Error(`${label} resolution must be greater than zero.`);
  const origin = numericVector(data.origin, `${label} origin`);
  const negate = data.negate ?? 0;
  if (negate !== 0 && negate !== 1 && negate !== false && negate !== true) throw new Error(`${label} negate must be 0 or 1.`);
  const occupiedThreshold = finiteNumber(data.occupied_thresh ?? 0.65, `${label} occupied_thresh`);
  const freeThreshold = finiteNumber(data.free_thresh ?? 0.196, `${label} free_thresh`);
  if (freeThreshold < 0 || occupiedThreshold > 1 || freeThreshold >= occupiedThreshold) {
    throw new Error(`${label} thresholds must satisfy 0 ≤ free_thresh < occupied_thresh ≤ 1.`);
  }
  const stem = entry.path.replace(/\.ya?ml$/i, '');
  const kind = /_freedom$/i.test(stem) ? 'obstacle' : 'localization';
  return { entry, kind, set: stem.replace(/_freedom$/i, ''), image: data.image, resolution, origin,
    negate: Boolean(negate), occupiedThreshold, freeThreshold };
}

function resolveImage(metadata: MapMetadata, entries: FolderFile[]): FolderFile {
  const reference = normalizePath(metadata.image);
  const directory = metadata.entry.path.slice(0, metadata.entry.path.lastIndexOf('/') + 1);
  const absolute = /^(?:[/\\]|[A-Za-z]:)/.test(metadata.image);
  const resolved = absolute ? reference : normalizePath(directory + metadata.image);
  const exact = entries.filter(entry => entry.path === resolved);
  if (exact.length === 1) return exact[0];
  const suffix = reference.split('/');
  let best = 0;
  let candidates: FolderFile[] = [];
  for (const entry of entries) {
    const parts = entry.path.split('/');
    let matching = 0;
    while (matching < parts.length && matching < suffix.length && parts[parts.length - matching - 1] === suffix[suffix.length - matching - 1]) matching++;
    if (matching > best) { best = matching; candidates = [entry]; }
    else if (matching > 0 && matching === best) candidates.push(entry);
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new Error(`${metadata.entry.path} image "${metadata.image}" is ambiguous. Select only its map folder or keep the referenced directory structure. Matches: ${candidates.map(entry => entry.path).join(', ')}.`);
  }
  throw new Error(`${metadata.entry.path} references missing image "${metadata.image}". Include that raster and preserve its relative path.`);
}

async function readPng(file: File): Promise<{ width: number; height: number; pixels: Uint8Array }> {
  if (typeof createImageBitmap !== 'function') throw new Error(`PNG decoding is unavailable here. Open ${file.name} in a browser or import a PGM raster.`);
  const bitmap = await createImageBitmap(new Blob([await file.arrayBuffer()], { type: 'image/png' }), { colorSpaceConversion: 'none' });
  try {
    const size = rasterSize(bitmap.width, bitmap.height);
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(bitmap.width, bitmap.height) :
      typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (!canvas) throw new Error('PNG decoding requires a browser canvas. Import a PGM raster instead.');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!context) throw new Error('Cannot create a canvas to decode the PNG map.');
    context.drawImage(bitmap, 0, 0);
    const rgba = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const pixels = new Uint8Array(size);
    for (let index = 0; index < size; index++) {
      if (rgba[index * 4 + 3] !== 255) throw new Error(`${file.name} has transparent pixels. Use an opaque grayscale map or PGM raster.`);
      pixels[index] = Math.round(rgba[index * 4] * 0.299 + rgba[index * 4 + 1] * 0.587 + rgba[index * 4 + 2] * 0.114);
    }
    return { width: bitmap.width, height: bitmap.height, pixels };
  } finally { bitmap.close(); }
}

async function mapEntries(files: readonly File[]): Promise<{ entries: FolderFile[]; metadata: MapMetadata[] }> {
  const entries = files.map(file => ({ file, path: normalizePath(file.webkitRelativePath || file.name) }));
  if (new Set(entries.map(entry => entry.path)).size !== entries.length) throw new Error('The selected files contain duplicate relative paths. Keep unique file paths.');
  const metadata: MapMetadata[] = [];
  for (const entry of entries.filter(entry => /\.ya?ml$/i.test(entry.path))) {
    const parsed = mapMetadata(yaml(await entry.file.text(), entry.path), entry);
    if (parsed) metadata.push(parsed);
  }
  if (metadata.length === 0) {
    if (entries.some(entry => /\.pbstream$/i.test(entry.path))) {
      throw new Error('A pbstream is not a raster map. Import its generated YAML and PGM or PNG files too.');
    }
    if (entries.some(entry => /\.(?:pgm|png)$/i.test(entry.path))) {
      throw new Error('Raster files need their map YAML metadata. Import YAML with image, resolution and origin; scale and origin cannot be inferred.');
    }
    throw new Error('No map YAML metadata was found. Select a map folder containing YAML and its referenced PGM or PNG raster.');
  }
  return { entries, metadata };
}

export async function readMapFolder(files: readonly File[]): Promise<MapPackage> {
  const { entries, metadata } = await mapEntries(files);
  const sets = [...new Set(metadata.map(item => item.set))];
  if (sets.length !== 1) throw new Error(`Multiple map sets were selected: ${sets.join(', ')}. Select one map folder containing a map and its optional _freedom pair.`);
  return readMapSet(entries, metadata);
}

async function readMapSet(entries: FolderFile[], metadata: MapMetadata[]): Promise<MapPackage> {
  const set = metadata[0].set;
  const result: MapPackage = { name: set.split('/').pop()!, localization: null, obstacle: null, warnings: [] };
  for (const item of metadata) {
    if (result[item.kind]) throw new Error(`Multiple ${item.kind} YAML files were selected. Keep one metadata file for map ${result.name}.`);
    const image = resolveImage(item, entries);
    let raster: { width: number; height: number; pixels: Uint8Array };
    try {
      if (/\.pgm$/i.test(image.path)) raster = parsePgm(new Uint8Array(await image.file.arrayBuffer()));
      else if (/\.png$/i.test(image.path)) raster = await readPng(image.file);
      else throw new Error('Unsupported map image. Use a PGM or PNG raster.');
    } catch (error) { throw new Error(`Cannot read ${image.path}. ${error instanceof Error ? error.message : String(error)}`); }
    const map: RasterMap = { ...raster, kind: item.kind, name: result.name, imageName: image.path, yamlName: item.entry.path,
      resolution: item.resolution, origin: item.origin, negate: item.negate,
      occupiedThreshold: item.occupiedThreshold, freeThreshold: item.freeThreshold };
    result[item.kind] = map;
  }
  if (!result.localization) result.warnings.push('This folder contains only the obstacle map.');
  if (!result.obstacle) result.warnings.push('This folder contains only the localization map.');
  const trajectoryFile = entries.find(entry => entry.path === `${set}.pbstream`);
  if (trajectoryFile) {
    try { result.trajectory = await (await import('./pbstream')).readMappingTrajectory(trajectoryFile.file); }
    catch (error) { result.warnings.push(`建图轨迹未读取：${error instanceof Error ? error.message : String(error)}`); }
  }
  return result;
}

export async function readMapCollection(files: readonly File[]): Promise<{ maps: MapPackage[]; warnings: string[] }> {
  if (!files.some(file => /\.ya?ml$/i.test(file.name))) return { maps: [], warnings: files.length ? ['地图缺少 YAML 元数据，未加载底图。'] : [] };
  const { entries, metadata } = await mapEntries(files);
  const groups = new Map<string, MapMetadata[]>();
  for (const item of metadata) groups.set(item.set, [...(groups.get(item.set) ?? []), item]);
  const names = new Set<string>(), maps: MapPackage[] = [], warnings: string[] = [];
  for (const [set, group] of groups) {
    const name = set.split('/').pop()!;
    if (names.has(name)) throw new Error(`地图名称 ${name} 在多个目录中重复，无法按 app.log 唯一匹配。`);
    names.add(name);
    try { maps.push(await readMapSet(entries, group)); }
    catch (error) { warnings.push(`${name}：${error instanceof Error ? error.message : String(error)}`); }
  }
  return { maps, warnings };
}

type XmlNode = { name: string; attributes: Record<string, string>; children: XmlNode[] };

function xmlEntity(text: string): string {
  return text.replace(/&([^;]*);|&/g, (match, entity: string | undefined) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (entity && Object.hasOwn(named, entity)) return named[entity];
    if (entity && /^#(?:\d+|x[\da-f]+)$/i.test(entity)) {
      const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
    }
    throw new Error(`Invalid XML entity ${match}.`);
  });
}

function parseXml(text: string): XmlNode {
  const document: XmlNode = { name: '#document', attributes: {}, children: [] };
  const stack = [document];
  let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] !== '<') {
      const end = text.indexOf('<', cursor);
      const content = xmlEntity(text.slice(cursor, end < 0 ? text.length : end));
      if (stack.length === 1 && content.trim() !== '') throw new Error('Text appears outside the robot element.');
      cursor = end < 0 ? text.length : end;
      continue;
    }
    const terminator = text.startsWith('<!--', cursor) ? '-->' : text.startsWith('<?', cursor) ? '?>' : null;
    if (terminator) {
      const end = text.indexOf(terminator, cursor + 2);
      if (end < 0) throw new Error('Unterminated XML comment or declaration.');
      cursor = end + terminator.length;
      continue;
    }
    if (text.startsWith('<!', cursor)) throw new Error('URDF declarations and external entities are unsupported.');
    let end = cursor + 1, quote = '';
    for (; end < text.length; end++) {
      const char = text[end];
      if (quote) { if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '>') break;
    }
    if (end === text.length) throw new Error('Unterminated XML element.');
    const tag = text.slice(cursor + 1, end);
    cursor = end + 1;
    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim();
      if (stack.length === 1 || stack.pop()!.name !== name) throw new Error(`Mismatched closing element </${name}>.`);
      continue;
    }
    const match = /^([\w:.-]+)([\s\S]*?)(\/?)$/.exec(tag);
    if (!match) throw new Error('Invalid XML element name.');
    const node: XmlNode = { name: match[1], attributes: {}, children: [] };
    let attributes = match[2];
    while (attributes.trim() !== '') {
      const attribute = /^\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/.exec(attributes);
      if (!attribute) throw new Error(`Invalid attributes in <${node.name}>.`);
      if (attribute[1] in node.attributes) throw new Error(`Duplicate ${attribute[1]} attribute in <${node.name}>.`);
      node.attributes[attribute[1]] = xmlEntity(attribute[2] ?? attribute[3]);
      attributes = attributes.slice(attribute[0].length);
    }
    stack[stack.length - 1].children.push(node);
    if (match[3] !== '/') stack.push(node);
  }
  if (stack.length !== 1) throw new Error(`Unclosed XML element <${stack[stack.length - 1].name}>.`);
  if (document.children.length !== 1 || document.children[0].name !== 'robot') throw new Error('URDF must have one <robot> root element.');
  return document.children[0];
}

function children(node: XmlNode, name: string): XmlNode[] { return node.children.filter(child => child.name === name); }

function singleChild(node: XmlNode, name: string, required = false): XmlNode | undefined {
  const matches = children(node, name);
  if (matches.length > 1 || (required && matches.length !== 1)) throw new Error(`<${node.name}> requires ${required ? 'exactly' : 'at most'} one <${name}>.`);
  return matches[0];
}

function attribute(node: XmlNode, name: string): string {
  const value = node.attributes[name];
  if (!value) throw new Error(`<${node.name}> needs a ${name} attribute.`);
  return value;
}

function urdfVector(value: string | undefined, label: string, fallback: Vec3): Vec3 {
  if (value === undefined) return [...fallback];
  return numericVector(value.trim().split(/\s+/).map(Number), label);
}

function origin(node: XmlNode): Pose {
  const element = singleChild(node, 'origin');
  return { position: urdfVector(element?.attributes.xyz, 'URDF origin xyz', [0, 0, 0]),
    orientation: rpyQuaternion(urdfVector(element?.attributes.rpy, 'URDF origin rpy', [0, 0, 0])) };
}

function multiply(a: Quaternion, b: Quaternion): Quaternion {
  const [x, y, z, w] = a, [u, v, s, t] = b;
  return [w * u + x * t + y * s - z * v, w * v - x * s + y * t + z * u,
    w * s + x * v - y * u + z * t, w * t - x * u - y * v - z * s];
}

function rotate(q: Quaternion, point: Vec3): Vec3 {
  return multiply(multiply(q, [...point, 0]), [-q[0], -q[1], -q[2], q[3]]).slice(0, 3) as Vec3;
}

function compose(parent: Pose, child: Pose): Pose {
  const translated = rotate(parent.orientation, child.position);
  return { position: translated.map((value, index) => value + parent.position[index]) as Vec3,
    orientation: multiply(parent.orientation, child.orientation) };
}

function inverse(pose: Pose): Pose {
  const orientation: Quaternion = [-pose.orientation[0], -pose.orientation[1], -pose.orientation[2], pose.orientation[3]];
  return { orientation, position: rotate(orientation, pose.position.map(value => -value) as Vec3) };
}

function urdfConfig(text: string): { transforms: Transform[]; footprint: Footprint | null } {
  const robot = parseXml(text);
  const links = new Map<string, XmlNode>();
  for (const link of children(robot, 'link')) {
    const name = attribute(link, 'name');
    if (links.has(name)) throw new Error(`Duplicate URDF link ${name}.`);
    links.set(name, link);
  }
  if (links.size === 0) throw new Error('URDF has no links.');
  const base = [...links.keys()].find(name => name.toUpperCase() === 'BASE_LINK');
  if (!base) throw new Error('URDF needs a BASE_LINK or base_link frame to place the robot body.');
  const transforms: Transform[] = [];
  const parents = new Map<string, string>();
  for (const joint of children(robot, 'joint')) {
    const parent = attribute(singleChild(joint, 'parent', true)!, 'link');
    const child = attribute(singleChild(joint, 'child', true)!, 'link');
    if (!links.has(parent) || !links.has(child)) throw new Error(`Joint ${joint.attributes.name ?? child} references an unknown link.`);
    if (parents.has(child)) throw new Error(`URDF link ${child} has multiple parent joints.`);
    parents.set(child, parent);
    const pose = origin(joint);
    if (attribute(joint, 'type') === 'fixed') transforms.push({ parent, child, ...pose });
  }
  for (const child of parents.keys()) {
    const visited = new Set<string>();
    let node: string | undefined = child;
    while (node !== undefined) {
      if (visited.has(node)) throw new Error(`URDF joint cycle includes ${node}.`);
      visited.add(node);
      node = parents.get(node);
    }
  }
  const neighbors = new Map<string, { name: string; pose: Pose }[]>();
  for (const transform of transforms) {
    neighbors.set(transform.parent, [...(neighbors.get(transform.parent) ?? []), { name: transform.child, pose: transform }]);
    neighbors.set(transform.child, [...(neighbors.get(transform.child) ?? []), { name: transform.parent, pose: inverse(transform) }]);
  }
  const poses = new Map<string, Pose>([[base, IDENTITY]]);
  const pending = [base];
  for (let index = 0; index < pending.length; index++) {
    const name = pending[index];
    for (const neighbor of neighbors.get(name) ?? []) {
      if (poses.has(neighbor.name)) continue;
      poses.set(neighbor.name, compose(poses.get(name)!, neighbor.pose));
      pending.push(neighbor.name);
    }
  }
  const boxes: { kind: 'collision' | 'visual'; pose: Pose; size: Vec3 }[] = [];
  for (const [name, link] of links) {
    const linkPose = poses.get(name);
    for (const kind of ['collision', 'visual'] as const) {
      for (const geometryOwner of children(link, kind)) {
        const geometry = singleChild(geometryOwner, 'geometry', true)!;
        const box = singleChild(geometry, 'box');
        if (!box) continue;
        const size = urdfVector(attribute(box, 'size'), 'URDF box size', [0, 0, 0]);
        if (size.some(value => value <= 0)) throw new Error('URDF box dimensions must be positive.');
        if (!linkPose) throw new Error(`Body box on ${name} cannot be placed in ${base} through fixed joints.`);
        boxes.push({ kind, pose: compose(linkPose, origin(geometryOwner)), size });
      }
    }
  }
  const kind = boxes.some(box => box.kind === 'collision') ? 'collision' : 'visual';
  const body = boxes.filter(box => box.kind === kind);
  if (body.length === 0) return { transforms, footprint: null };
  let minX = Infinity, maxX = -Infinity, halfWidth = 0;
  for (const box of body) {
    for (const x of [-0.5, 0.5]) for (const y of [-0.5, 0.5]) for (const z of [-0.5, 0.5]) {
      const corner = rotate(box.pose.orientation, [x * box.size[0], y * box.size[1], z * box.size[2]]);
      minX = Math.min(minX, corner[0] + box.pose.position[0]);
      maxX = Math.max(maxX, corner[0] + box.pose.position[0]);
      halfWidth = Math.max(halfWidth, Math.abs(corner[1] + box.pose.position[1]));
    }
  }
  return { transforms, footprint: { front: Math.max(0, maxX), rear: Math.max(0, -minX), halfWidth,
    source: `URDF ${kind} box bounds in ${base}` } };
}

function yamlFootprint(text: string): Footprint {
  const data = object(yaml(text, 'footprint YAML'), 'Footprint YAML');
  const dwa = data.dwa === undefined ? undefined : object(data.dwa, 'dwa');
  const raw = dwa?.footprint ?? data.footprint ?? data;
  const footprint = object(raw, 'footprint');
  const front = finiteNumber(footprint.front_overhang ?? footprint.front, 'footprint front_overhang');
  const rear = finiteNumber(footprint.rear_overhang ?? footprint.rear, 'footprint rear_overhang');
  const halfWidth = finiteNumber(footprint.half_width ?? footprint.halfWidth, 'footprint half_width');
  if (front < 0 || rear < 0 || front + rear <= 0 || halfWidth <= 0) throw new Error('Footprint front/rear must be nonnegative with positive total length, and half_width must be positive.');
  return { front, rear, halfWidth, source: 'Imported footprint YAML' };
}

export function parseRobotConfig(urdfText: string | null, footprintYaml: string | null, fallback: RobotConfig = DEFAULT_ROBOT_CONFIG): RobotConfig {
  let parsed: ReturnType<typeof urdfConfig> | null = null;
  if (urdfText !== null) {
    try { parsed = urdfConfig(urdfText); }
    catch (error) { throw new Error(`Cannot parse URDF. ${error instanceof Error ? error.message : String(error)}`); }
  }
  const footprint = footprintYaml !== null ? yamlFootprint(footprintYaml) : parsed?.footprint ?? fallback.footprint;
  return {
    transforms: (parsed?.transforms ?? fallback.transforms).map(transform => ({ ...transform, position: [...transform.position], orientation: [...transform.orientation] })),
    footprint: { ...footprint },
    source: [urdfText !== null ? 'Imported URDF' : fallback.source, footprintYaml !== null ? 'Imported footprint YAML' : null].filter(Boolean).join(' + '),
  };
}
