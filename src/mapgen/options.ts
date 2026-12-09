/** Options of the map generator (phase 11b) and their limits. Pure, no DOM. */
export interface MapGenOptions {
  seed: number;
  width: number;
  height: number;
  /** mirror = reflection across the vertical axis; rotate = 180° rotation */
  symmetry: 'mirror' | 'rotate';
  /** roads between the bases */
  lanes: number;
  rivers: boolean;
  /** extra river crossings (fords) besides the lane roads */
  bridges: number;
  /** 0..1 density of forest / rock patches */
  obstacles: number;
  /** ore deposits per side (the first one carries a free extractor); two contested ones sit in the middle */
  deposits: number;
  startMoney: number;
  income: number;
  waves: 'none' | 'mirrored';
}

export const MAPGEN_LIMITS = {
  width: [32, 128], height: [20, 96], lanes: [1, 4], bridges: [0, 4], obstacles: [0, 1],
  deposits: [0, 6], startMoney: [0, 5000], income: [0, 50],
} as const;

export const DEFAULT_MAPGEN_OPTIONS: MapGenOptions = {
  seed: 1, width: 64, height: 36, symmetry: 'mirror', lanes: 2, rivers: true, bridges: 1,
  obstacles: 0.5, deposits: 3, startMoney: 700, income: 3, waves: 'mirrored',
};

const clampNum = (v: unknown, lo: number, hi: number, def: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : def;
  return Math.min(hi, Math.max(lo, n));
};

/** Fills in defaults and clamps everything into range (integers where needed). The height is made odd (a centre row exists). */
export function normalizeOptions(o: Partial<MapGenOptions> = {}): MapGenOptions {
  const d = DEFAULT_MAPGEN_OPTIONS;
  const L = MAPGEN_LIMITS;
  let height = Math.round(clampNum(o.height, L.height[0], L.height[1], d.height));
  if (height % 2 === 0) height += 1; // 21..97
  return {
    seed: Math.trunc(clampNum(o.seed, 0, 2 ** 31 - 1, d.seed)),
    width: Math.round(clampNum(o.width, L.width[0], L.width[1], d.width)),
    height,
    symmetry: o.symmetry === 'rotate' ? 'rotate' : 'mirror',
    lanes: Math.round(clampNum(o.lanes, L.lanes[0], L.lanes[1], d.lanes)),
    rivers: o.rivers ?? d.rivers,
    bridges: Math.round(clampNum(o.bridges, L.bridges[0], L.bridges[1], d.bridges)),
    obstacles: clampNum(o.obstacles, 0, 1, d.obstacles),
    deposits: Math.round(clampNum(o.deposits, L.deposits[0], L.deposits[1], d.deposits)),
    startMoney: Math.round(clampNum(o.startMoney, L.startMoney[0], L.startMoney[1], d.startMoney)),
    income: clampNum(o.income, L.income[0], L.income[1], d.income),
    waves: o.waves === 'none' ? 'none' : 'mirrored',
  };
}
