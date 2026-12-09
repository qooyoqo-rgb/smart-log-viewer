import { describe, expect, it } from 'vitest';
import { DEFAULT_ROBOT_CONFIG, parsePgm, parseRobotConfig, readMapCollection, readMapFolder } from '../src/io/maps';

const encode = (value: string) => new TextEncoder().encode(value);

function file(path: string, content: string | Uint8Array): File {
  const bytes = typeof content === 'string' ? encode(content) : content;
  const result = new File([bytes.slice().buffer], path.split('/').pop()!);
  Object.defineProperty(result, 'webkitRelativePath', { value: path });
  return result;
}

function metadata(image: string, extra = ''): string {
  return `image: ${image}\nresolution: 0.05\norigin: [-2.5, 3.25, 1.5707963267948966]\nnegate: 1\noccupied_thresh: 0.75\nfree_thresh: 0.2\n${extra}`;
}

const tinyPgm = 'P2\n2 1\n255\n0 205\n';

describe('PGM import', () => {
  it('reads commented P2 data without applying a map palette', () => {
    const image = parsePgm(encode('P2\r\n# dimensions\r\n3 1\r\n15\r\n0 # middle\r\n7 15\r\n'));
    expect(image.width).toBe(3);
    expect(image.height).toBe(1);
    expect([...image.pixels]).toEqual([0, 119, 255]);
  });

  it.each([9, 10, 13, 32, 35])('keeps a first binary raster byte of %i', first => {
    const header = encode('P5\n# raster begins after exactly one separator\n2 1\n255\n');
    const image = parsePgm(new Uint8Array([...header, first, 255]));
    expect([...image.pixels]).toEqual([first, 255]);
  });

  it('accepts CRLF headers and big-endian 16-bit samples', () => {
    const image = parsePgm(new Uint8Array([...encode('P5\r\n3 1\r\n65535\r\n'), 0, 0, 128, 0, 255, 255]));
    expect([...image.pixels]).toEqual([0, 128, 255]);
  });

  it.each(['P2\n0 2\n255\n', 'P5\n-1 2\n255\n', 'P2\n1.5 2\n255\n', 'P2\n100000000 2\n255\n'])('rejects invalid dimensions in %j', input => {
    expect(() => parsePgm(encode(input))).toThrow(/dimensions|width/);
  });

  it('rejects missing, excess and out-of-range raster data', () => {
    expect(() => parsePgm(new Uint8Array([...encode('P5\n2 1\n255\n'), 0]))).toThrow(/length/);
    expect(() => parsePgm(new Uint8Array([...encode('P5\n1 1\n255\n'), 0, 0]))).toThrow(/length/);
    expect(() => parsePgm(encode('P2\n1 1\n15\n16'))).toThrow(/exceeds/);
    expect(() => parsePgm(encode('P2\n1 1\n255\n0 1'))).toThrow(/more than/);
    expect(() => parsePgm(encode('P2\n1 1\n0\n0'))).toThrow(/maximum/);
  });
});

describe('independent map-folder import', () => {
  it('loads a catalog with separate maps and freedom pairs, preserving absolute image references', async () => {
    const result = await readMapCollection([
      file('data/maps/a/a.yaml', metadata('data/maps/a/a.pgm')), file('data/maps/a/a.pgm', tinyPgm),
      file('data/maps/a/a_freedom.yaml', metadata('a_freedom.pgm')), file('data/maps/a/a_freedom.pgm', tinyPgm),
      file('data/maps/second-map/second-map.yaml', metadata('/deployed/maps/second-map/second-map.pgm')),
      file('data/maps/second-map/second-map.pgm', tinyPgm),
      file('data/maps/broken/broken.yaml', metadata('missing.pgm')),
    ]);
    expect(result.maps.map(map => map.name)).toEqual(['a', 'second-map']);
    expect(result.maps[0].obstacle?.imageName).toBe('data/maps/a/a_freedom.pgm');
    expect(result.maps[1].localization?.imageName).toBe('data/maps/second-map/second-map.pgm');
    expect(result.warnings).toEqual([expect.stringContaining('missing image')]);
    expect(await readMapCollection([])).toEqual({ maps: [], warnings: [] });
  });

  it('rejects ambiguous map names across separate directories', async () => {
    await expect(readMapCollection([
      file('first/a.yaml', metadata('a.pgm')), file('first/a.pgm', tinyPgm),
      file('second/a.yaml', metadata('a.pgm')), file('second/a.pgm', tinyPgm),
    ])).rejects.toThrow(/重复/);
  });
  it('retains rotated origin, grayscale and independent freedom metadata', async () => {
    const result = await readMapFolder([
      file('yi/yi.yaml', metadata('/deployment/data/maps/yi/yi.pgm')),
      file('yi/yi.pgm', tinyPgm),
      file('yi/yi_freedom.yaml', 'image: yi_freedom.pgm\nresolution: 0.1\norigin: [8, -4, -0.25]\nnegate: 0\noccupied_thresh: 0.8\nfree_thresh: 0.1\n'),
      file('yi/yi_freedom.pgm', tinyPgm),
      file('yi/yi.pbstream', new Uint8Array([1, 2])),
    ]);
    expect(result.name).toBe('yi');
    expect(result.localization?.origin).toEqual([-2.5, 3.25, Math.PI / 2]);
    expect(result.localization?.resolution).toBe(0.05);
    expect(result.localization?.negate).toBe(true);
    expect(result.localization?.occupiedThreshold).toBe(0.75);
    expect(result.localization?.freeThreshold).toBe(0.2);
    expect([...result.localization!.pixels]).toEqual([0, 205]);
    expect(result.obstacle?.origin).toEqual([8, -4, -0.25]);
    expect(result.obstacle?.resolution).toBe(0.1);
    expect(result.obstacle?.negate).toBe(false);
    expect(result.warnings).toEqual([expect.stringContaining('建图轨迹未读取')]);
    expect(result.trajectory).toBeUndefined();
  });

  it('honors the YAML-relative path when other images share its basename', async () => {
    const result = await readMapFolder([
      file('folder/map.yaml', metadata('raster/map.pgm')),
      file('folder/raster/map.pgm', tinyPgm),
      file('other/map.pgm', 'P2\n1 1\n255\n255'),
    ]);
    expect(result.localization?.imageName).toBe('folder/raster/map.pgm');
    expect(result.localization?.width).toBe(2);
  });

  it('uses the most specific unique suffix of a stored deployment path', async () => {
    const result = await readMapFolder([
      file('selected/map.yaml', metadata('/deployed/maps/yi/map.pgm')),
      file('selected/yi/map.pgm', tinyPgm),
      file('selected/other/map.pgm', 'P2\n1 1\n255\n255'),
    ]);
    expect(result.localization?.imageName).toBe('selected/yi/map.pgm');
  });

  it('rejects ambiguous or missing referenced images', async () => {
    await expect(readMapFolder([
      file('map.yaml', metadata('/deployment/map.pgm')),
      file('a/map.pgm', tinyPgm), file('b/map.pgm', tinyPgm),
    ])).rejects.toThrow(/ambiguous.*a\/map.pgm.*b\/map.pgm/);
    await expect(readMapFolder([file('map.yaml', metadata('missing.pgm'))])).rejects.toThrow(/missing image/);
  });

  it('requires a choice when multiple map sets are present', async () => {
    await expect(readMapFolder([
      file('first/first.yaml', metadata('first.pgm')), file('first/first.pgm', tinyPgm),
      file('second/second.yaml', metadata('second.pgm')), file('second/second.pgm', tinyPgm),
    ])).rejects.toThrow(/Multiple map sets.*Select one map folder/);
  });

  it('does not invent metadata from a PGM, pbstream or recording', async () => {
    await expect(readMapFolder([file('map.pgm', tinyPgm)])).rejects.toThrow(/scale and origin cannot be inferred/);
    await expect(readMapFolder([file('map.pbstream', '')])).rejects.toThrow(/generated YAML and PGM or PNG/);
    await expect(readMapFolder([file('record.log', '')])).rejects.toThrow(/No map YAML metadata/);
    await expect(readMapFolder([file('map.yaml', 'image: map.pgm\norigin: [0, 0, 0]'), file('map.pgm', tinyPgm)])).rejects.toThrow(/resolution/);
  });

  it('reports malformed YAML and invalid map coordinates', async () => {
    await expect(readMapFolder([file('map.yaml', 'image: [')])).rejects.toThrow(/Cannot parse map.yaml/);
    await expect(readMapFolder([file('map.yaml', 'image: map.pgm\nresolution: 0.1\norigin: [0, 0]')])).rejects.toThrow(/origin.*three/);
  });
});

describe('robot configuration import', () => {
  it('uses the true product footprint and sensor transforms by default', () => {
    const result = parseRobotConfig(null, null);
    expect(result.footprint).toMatchObject({ front: 0.828, rear: 0.243, halfWidth: 0.3 });
    expect(result.transforms.map(transform => [transform.parent, transform.child, transform.position])).toEqual([
      ['BASE_LINK', 'LEFT_LIDAR', [0.5428, 0.268, 0.181]],
      ['BASE_LINK', 'RIGHT_LIDAR', [0.5428, -0.268, 0.181]],
      ['BASE_LINK', 'IMU_LINK', [0, 0, 0]],
    ]);
    expect(result).not.toBe(DEFAULT_ROBOT_CONFIG);
    result.transforms[0].position[0] = 99;
    expect(DEFAULT_ROBOT_CONFIG.transforms[0].position[0]).toBe(0.5428);
  });

  it('never derives a body footprint from sensor offsets', () => {
    const result = parseRobotConfig(`<robot name="sensors"><link name="BASE_LINK"/><link name="LIDAR"/>
      <joint name="sensor" type="fixed"><parent link="BASE_LINK"/><child link="LIDAR"/>
      <origin xyz="9 8 7" rpy="0 0 0"/></joint></robot>`, null);
    expect(result.footprint).toEqual(DEFAULT_ROBOT_CONFIG.footprint);
    expect(result.transforms[0].position).toEqual([9, 8, 7]);
  });

  it('places collision boxes through a fixed chain with full xyz and rpy', () => {
    const result = parseRobotConfig(`<robot name="body">
      <link name="BASE_LINK"><visual><geometry><box size="20 20 20"/></geometry></visual></link>
      <link name="MOUNT"/>
      <link name="BODY"><collision><origin xyz="0.5 0 0" rpy="0 ${Math.PI / 2} 0"/>
        <geometry><box size="2 4 6"/></geometry></collision></link>
      <joint name="mount" type="fixed"><parent link="BASE_LINK"/><child link="MOUNT"/>
        <origin xyz="1 0 0" rpy="0 0 ${Math.PI / 2}"/></joint>
      <joint name="body" type="fixed"><parent link="MOUNT"/><child link="BODY"/>
        <origin xyz="0 1 0" rpy="${Math.PI / 2} 0 0"/></joint>
      </robot>`, null);
    expect(result.footprint.front).toBeCloseTo(1, 12);
    expect(result.footprint.rear).toBeCloseTo(1, 12);
    expect(result.footprint.halfWidth).toBeCloseTo(3.5, 12);
    expect(result.footprint.source).toContain('collision');
    result.transforms[1].orientation.forEach((value, index) => expect(value).toBeCloseTo([Math.SQRT1_2, 0, 0, Math.SQRT1_2][index], 12));
  });

  it('places geometry on a fixed ancestor of BASE_LINK using the inverse transform', () => {
    const result = parseRobotConfig(`<robot name="body">
      <link name="ROOT"><collision><origin xyz="1 1 0"/><geometry><box size="2 4 1"/></geometry></collision></link>
      <link name="BASE_LINK"/>
      <joint name="base" type="fixed"><parent link="ROOT"/><child link="BASE_LINK"/>
        <origin xyz="1 0 0" rpy="0 0 ${Math.PI / 2}"/></joint></robot>`, null);
    expect(result.footprint.front).toBeCloseTo(3, 12);
    expect(result.footprint.rear).toBeCloseTo(1, 12);
    expect(result.footprint.halfWidth).toBeCloseTo(1, 12);
  });

  it('uses visual boxes when no collision boxes exist and honors lowercase base_link', () => {
    const result = parseRobotConfig(`<robot name="body"><link name="base_link"><visual>
      <origin xyz="0.25 -0.1 0"/><geometry><box size="1 0.4 0.2"/></geometry>
      </visual></link></robot>`, null);
    expect(result.footprint).toMatchObject({ front: 0.75, rear: 0.25 });
    expect(result.footprint.halfWidth).toBeCloseTo(0.3);
    expect(result.footprint.source).toContain('visual');
  });

  it('lets explicitly supplied YAML override URDF geometry', () => {
    const urdf = '<robot name="body"><link name="BASE_LINK"><collision><geometry><box size="1 1 1"/></geometry></collision></link></robot>';
    const result = parseRobotConfig(urdf, 'dwa:\n  footprint:\n    front_overhang: 0.9\n    rear_overhang: 0.2\n    half_width: 0.35\n');
    expect(result.footprint).toMatchObject({ front: 0.9, rear: 0.2, halfWidth: 0.35 });
    expect(result.transforms).toEqual([]);
  });

  it('rejects malformed URDF and explicitly supplied invalid YAML', () => {
    expect(() => parseRobotConfig('<robot><link name="BASE_LINK"></robot>', null)).toThrow(/Cannot parse URDF.*Mismatched/);
    expect(() => parseRobotConfig('<robot><link name="BASE_LINK"/><joint type="fixed"><parent link="BASE_LINK"/></joint></robot>', null)).toThrow(/child/);
    expect(() => parseRobotConfig('<robot><link name="BASE_LINK"><collision><geometry><box size="1 -1 1"/></geometry></collision></link></robot>', null)).toThrow(/positive/);
    expect(() => parseRobotConfig(null, 'dwa: [')).toThrow(/Cannot parse footprint YAML/);
    expect(() => parseRobotConfig(null, 'footprint:\n  front: 1\n  rear: 0.2')).toThrow(/half_width/);
  });
});
