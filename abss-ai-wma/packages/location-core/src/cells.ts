// The cells a placed rack really has: its template's grid of rows × bays × levels, minus what was taken out.
// Everything that needs to know where a rack stands (codes, collisions, the 3D twin) starts from this list.

import type { CellFilter, Rack, RackTemplate } from './types.ts';

/** One cell of the grid. row, bay and level are 1-based within the template; the box is in the rack's own frame. */
export interface RackCell {
  row: number;
  bay: number;
  level: number;
  xMm: number;
  yMm: number;
  zMm: number;
  widthMm: number;
  depthMm: number;
  heightMm: number;
}

export const cellKey = (c: Pick<RackCell, 'row' | 'bay' | 'level'>): string => `${c.row}.${c.bay}.${c.level}`;

export function rackCells(template: RackTemplate, filter: CellFilter | null = null): RackCell[] {
  const listed = new Set(filter?.cells);
  const present = (key: string) => filter === null || listed.has(key) === (filter.mode === 'only');
  const bayOffsets = runningSums(template.bayWidthsMm);
  const levelOffsets = runningSums(template.levelHeightsMm);
  const out: RackCell[] = [];
  for (let row = 1; row <= template.rows; row++) {
    for (let bay = 1; bay <= template.bays; bay++) {
      for (let level = 1; level <= template.levels; level++) {
        if (!present(cellKey({ row, bay, level }))) continue;
        out.push({
          row, bay, level,
          xMm: bayOffsets[bay - 1], yMm: (row - 1) * (template.depthMm + template.rowGapMm), zMm: levelOffsets[level - 1],
          widthMm: template.bayWidthsMm[bay - 1], depthMm: template.depthMm, heightMm: template.levelHeightsMm[level - 1],
        });
      }
    }
  }
  return out;
}

export const cellsOf = (rack: Rack, template: RackTemplate): RackCell[] => rackCells(template, rack.cellFilter ?? null);

function runningSums(values: readonly number[]): number[] {
  let sum = 0;
  return values.map((v) => { const at = sum; sum += v; return at; });
}
