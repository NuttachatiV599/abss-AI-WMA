// Where a location sits in the warehouse, for the 3D digital twin and for pathfinding.
// Warehouse frame: millimetres, X across, Y along, Z up (as stored).
// Three.js frame: metres, Y up. (x, y, z)wms → (x, z, −y)three keeps the scene right-handed.

import type { LocationSpec, Rack } from './types.ts';

export interface Vec3 { x: number; y: number; z: number }

type Box = Pick<LocationSpec, 'localXMm' | 'localYMm' | 'localZMm' | 'widthMm' | 'depthMm' | 'heightMm'>;

/** Centre of a location in the warehouse frame, after the rack's position and rotation. */
export function locationCenter(rack: Rack, loc: Box): Vec3 {
  const lx = loc.localXMm + loc.widthMm / 2;
  const ly = loc.localYMm + loc.depthMm / 2;
  const a = (rack.rotationDeg * Math.PI) / 180;
  return {
    x: round(rack.posXMm + lx * Math.cos(a) - ly * Math.sin(a)),
    y: round(rack.posYMm + lx * Math.sin(a) + ly * Math.cos(a)),
    z: round(rack.posZMm + loc.localZMm + loc.heightMm / 2),
  };
}

export function toThree(p: Vec3): Vec3 {
  return { x: p.x / 1000, y: p.z / 1000, z: -p.y / 1000 };
}

/** Footprint of a rack (or any set of cells) before rotation: the outline the Layout Editor draws. */
export function footprint(cells: readonly Box[]): { widthMm: number; depthMm: number; heightMm: number } {
  return {
    widthMm: Math.max(...cells.map((c) => c.localXMm + c.widthMm)),
    depthMm: Math.max(...cells.map((c) => c.localYMm + c.depthMm)),
    heightMm: Math.max(...cells.map((c) => c.localZMm + c.heightMm)),
  };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
