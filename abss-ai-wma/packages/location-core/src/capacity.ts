// How many boxes of one size fit in a cell: so many across, so many deep, so many layers.
// Goods stand upright, in straight rows, all turned the same way. Patterns that mix both directions sometimes hold
// a few more; they are left to the person, who can always type another capacity.

export interface Size { widthMm: number; depthMm: number; heightMm: number }

/** Pallets a cell may stand on; the height is the pallet's own. The first that fits is the one assumed. */
export const PALLETS: readonly Size[] = [[1200, 1200], [1200, 1000], [1100, 1100]].map(([widthMm, depthMm]) => ({ widthMm, depthMm, heightMm: 150 }));

export interface Fit {
  /** Pallets side by side in the cell; null when the goods stand on the floor or shelf itself. */
  pallets: number | null;
  /** On one pallet, or in the whole cell without pallets. */
  across: number;
  deep: number;
  layers: number;
  /** Layers the height alone allows; more than `layers` when a stacking limit decides. */
  layersByHeight: number;
  qty: number;
}

export interface FitOptions { pallet?: Size | null; maxPallets?: number | null; maxLayers?: number | null }

export function fitGoods(cell: Size, goods: Size, { pallet = null, maxPallets = null, maxLayers = null }: FitOptions = {}): Fit {
  const places = pallet ? grid(cell, pallet) : null;
  const pallets = places && Math.min(places.across * places.deep, maxPallets ?? Infinity);
  const { across, deep } = grid(pallet ?? cell, goods);
  const layersByHeight = Math.max(0, Math.floor((cell.heightMm - (pallet?.heightMm ?? 0)) / goods.heightMm));
  const layers = Math.min(layersByHeight, maxLayers ?? Infinity);
  return { pallets, across, deep, layers, layersByHeight, qty: (pallets ?? 1) * across * deep * layers };
}

/** Straight rows of `item` on `space`, turned whichever way holds more. */
function grid(space: Size, item: Size): { across: number; deep: number } {
  const rows = (width: number, depth: number) => ({ across: Math.floor(space.widthMm / width), deep: Math.floor(space.depthMm / depth) });
  const [asIs, turned] = [rows(item.widthMm, item.depthMm), rows(item.depthMm, item.widthMm)];
  return turned.across * turned.deep > asIs.across * asIs.deep ? turned : asIs;
}
