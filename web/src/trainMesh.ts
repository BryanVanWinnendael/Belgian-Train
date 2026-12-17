/**
 * Procedural train meshes for deck's SimpleMeshLayer: no model files, no glTF loader.
 *
 * Unit space matches luma's cube, so the layer's per-car scale (half length/width/height) still
 * applies: x = length (+x is the direction of travel), y = width, z = height, all in -1..1.
 * Vertex colours are multiplied by the instance (line) colour, so the body takes the line colour,
 * windows come out near-black and the roof a shade darker.
 */

import { SimpleMeshLayer } from '@deck.gl/mesh-layers';

/**
 * SimpleMeshLayer that encodes picking colours from a per-instance index attribute, the way
 * PathLayer does, instead of `gl_InstanceID`. Shaders reading `gl_InstanceID` draw nothing in
 * Chromium 148's ANGLE (Helium) and Zen; this is also why deck's ScatterplotLayer dots failed there.
 */
export class IndexedMeshLayer<D> extends SimpleMeshLayer<D> {
  static override layerName = 'IndexedMeshLayer';

  override getShaders() {
    const shaders = super.getShaders();
    const vs = (shaders.vs as string)
      .replace('in vec4 instanceColors;', 'in vec4 instanceColors;\nin float instanceIndexes;')
      .replace('picking_getPickingColorFromInstanceID()', 'picking_getPickingColorFromIndex(instanceIndexes)');
    return { ...shaders, vs };
  }

  override initializeState() {
    super.initializeState();
    this.getAttributeManager()!.addInstanced({
      instanceIndexes: {
        size: 1,
        update: (attribute, { numInstances }) => {
          const value = attribute.value!;
          for (let i = 0; i < numInstances; i += 1) value[i] = i;
        },
      },
    });
  }
}

type Vec3 = [number, number, number];
type Shade = number;

const BODY: Shade = 1;
const ROOF: Shade = 0.78;
const GLASS: Shade = 0.13;
const DARK: Shade = 0.22;

/** Body cross-section (y, z), convex, counter-clockwise seen from +x. */
const PROFILE: Array<[number, number]> = [
  [-1, -0.72], [1, -0.72], [1, 0.05], [1, 0.5], [1, 0.62], [0.8, 0.92],
  [0.5, 1], [-0.5, 1], [-0.8, 0.92], [-1, 0.62], [-1, 0.5], [-1, 0.05],
];
/** Edge k runs PROFILE[k] → PROFILE[k+1]. Window bands are the side-wall edges 2 and 10. */
const WINDOW_EDGES = new Set([2, 10]);
const ROOF_EDGES = new Set([4, 5, 6, 7, 8]);
const BOTTOM_EDGE = 0;
/** Where the nose starts, in unit space (~2 m on a 26 m car). */
const NOSE_X = 0.84;

export interface TrainMesh {
  attributes: {
    positions: { size: 3; value: Float32Array };
    normals: { size: 3; value: Float32Array };
    colors: { size: 3; value: Float32Array };
  };
}

class Builder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly colors: number[] = [];

  /** Adds a flat triangle with its normal pointing away from `centre` (all parts are convex). */
  triangle(a: Vec3, b: Vec3, c: Vec3, shade: Shade, centre: Vec3): void {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n: Vec3 = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
    const length = Math.hypot(...n);
    if (length < 1e-9) return;
    n = [n[0] / length, n[1] / length, n[2] / length];
    const mid = [(a[0] + b[0] + c[0]) / 3 - centre[0], (a[1] + b[1] + c[1]) / 3 - centre[1], (a[2] + b[2] + c[2]) / 3 - centre[2]];
    if (n[0] * mid[0]! + n[1] * mid[1]! + n[2] * mid[2]! < 0) {
      n = [-n[0], -n[1], -n[2]];
      [b, c] = [c, b];
    }
    for (const p of [a, b, c]) {
      this.positions.push(...p);
      this.normals.push(...n);
      this.colors.push(shade, shade, shade);
    }
  }

  quad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, shade: Shade, centre: Vec3): void {
    this.triangle(a, b, c, shade, centre);
    this.triangle(a, c, d, shade, centre);
  }

  /** Fan-triangulated convex polygon. */
  polygon(points: Vec3[], shade: Shade, centre: Vec3): void {
    for (let i = 1; i < points.length - 1; i += 1) this.triangle(points[0]!, points[i]!, points[i + 1]!, shade, centre);
  }

  box(min: Vec3, max: Vec3, shade: Shade): void {
    const c: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const p = (x: number, y: number, z: number): Vec3 => [x ? max[0] : min[0], y ? max[1] : min[1], z ? max[2] : min[2]];
    this.quad(p(0, 0, 0), p(1, 0, 0), p(1, 1, 0), p(0, 1, 0), shade, c);
    this.quad(p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1), shade, c);
    this.quad(p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1), shade, c);
    this.quad(p(0, 1, 0), p(1, 1, 0), p(1, 1, 1), p(0, 1, 1), shade, c);
    this.quad(p(0, 0, 0), p(0, 1, 0), p(0, 1, 1), p(0, 0, 1), shade, c);
    this.quad(p(1, 0, 0), p(1, 1, 0), p(1, 1, 1), p(1, 0, 1), shade, c);
  }

  mesh(): TrainMesh {
    return {
      attributes: {
        positions: { size: 3, value: new Float32Array(this.positions) },
        normals: { size: 3, value: new Float32Array(this.normals) },
        colors: { size: 3, value: new Float32Array(this.colors) },
      },
    };
  }
}

const at = (x: number, [y, z]: [number, number]): Vec3 => [x, y, z];

/** Nose tip profile: narrower and lower, so the upper faces slope back like a windscreen. */
const noseTip = ([y, z]: [number, number]): [number, number] => [y * 0.88, -0.72 + (z + 0.72) * 0.5];

function edgeShade(k: number): Shade {
  if (k === BOTTOM_EDGE) return DARK;
  return ROOF_EDGES.has(k) ? ROOF : BODY;
}

function buildCar(options: { noseFront: boolean; noseRear: boolean; windows: number }): TrainMesh {
  const builder = new Builder();
  const centre: Vec3 = [0, 0, 0];
  const front = options.noseFront ? NOSE_X : 1;
  const rear = options.noseRear ? -NOSE_X : -1;

  // Body sides, with the window band split into panes and pillars.
  for (let k = 0; k < PROFILE.length; k += 1) {
    const a = PROFILE[k]!;
    const b = PROFILE[(k + 1) % PROFILE.length]!;
    if (!WINDOW_EDGES.has(k) || options.windows === 0) {
      builder.quad(at(rear, a), at(front, a), at(front, b), at(rear, b), edgeShade(k), centre);
      continue;
    }
    const step = (front - rear) / options.windows;
    for (let w = 0; w < options.windows; w += 1) {
      const x0 = rear + w * step;
      const x1 = x0 + step * 0.22; // pillar
      const x2 = x0 + step;
      builder.quad(at(x0, a), at(x1, a), at(x1, b), at(x0, b), BODY, centre);
      builder.quad(at(x1, a), at(x2, a), at(x2, b), at(x1, b), GLASS, centre);
    }
  }

  // Ends: a sloped nose with a windscreen, or a flat end with the dark gangway.
  for (const [nosed, x, sign] of [[options.noseFront, front, 1], [options.noseRear, rear, -1]] as const) {
    if (!nosed) {
      builder.polygon(PROFILE.map((p) => at(x, p)), DARK, centre);
      continue;
    }
    const tipX = x + sign * (1 - NOSE_X);
    for (let k = 0; k < PROFILE.length; k += 1) {
      const a = PROFILE[k]!;
      const b = PROFILE[(k + 1) % PROFILE.length]!;
      const upper = k >= 2 && k <= 10; // everything above the lower body is glass on a cab
      builder.quad(at(x, a), at(tipX, noseTip(a)), at(tipX, noseTip(b)), at(x, b), upper ? GLASS : edgeShade(k), centre);
    }
    builder.polygon(PROFILE.map((p) => at(tipX, noseTip(p))), BODY, centre);
  }

  // Underframe and bogies.
  builder.box([-0.94, -0.8, -1], [0.94, 0.8, -0.72], DARK);
  return builder.mesh();
}

/**
 * First-class band: a thin strip on each side between the windows (top z 0.5) and the roof
 * (z 0.62), standing just proud of the wall so it never z-fights. Drawn in yellow by its own layer.
 */
function buildBand(rear: number, front: number): TrainMesh {
  const builder = new Builder();
  for (const side of [1, -1]) {
    const [y0, y1] = side > 0 ? [0.99, 1.07] : [-1.07, -0.99];
    builder.box([rear + 0.03, y0, 0.5], [front - 0.03, y1, 0.64], BODY);
  }
  return builder.mesh();
}

/** Bands for the meshes that can carry first class: the full coach, and a cab up to its nose. */
export const FIRST_CLASS_BANDS = {
  coach: buildBand(-1, 1),
  cab: buildBand(-1, NOSE_X),
};

/** One mesh per unit kind; a rear cab is the front cab drawn turned around. */
export const TRAIN_MESHES = {
  coach: buildCar({ noseFront: false, noseRear: false, windows: 9 }),
  cab: buildCar({ noseFront: true, noseRear: false, windows: 8 }),
  loco: buildCar({ noseFront: true, noseRear: true, windows: 0 }),
};
