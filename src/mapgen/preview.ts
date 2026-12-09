/** Minimap of a world on a canvas: terrain colours, structures and spawns. */
import type { World } from '../core/schema';

export function drawWorldPreview(canvas: HTMLCanvasElement, world: World, maxPx = 320): void {
  const { width: W, height: H, rows } = world.map;
  const s = Math.max(1, Math.floor(maxPx / Math.max(W, H)));
  canvas.width = W * s;
  canvas.height = H * s;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const colour = new Map(world.terrainTypes.map((t) => [t.char, t.color]));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      ctx.fillStyle = colour.get(rows[y][x]) ?? '#000';
      ctx.fillRect(x * s, y * s, s, s);
    }
  }
  const side = (sd: string) => (sd === 'player' ? '#4aa3ff' : '#ff5a4a');
  for (const st of world.map.structures) {
    const b = world.buildings.find((d) => d.id === st.defId);
    ctx.fillStyle = side(st.side);
    ctx.fillRect(st.x * s, st.y * s, (b?.w ?? 1) * s, (b?.h ?? 1) * s);
  }
  for (const sp of world.map.spawns) {
    ctx.strokeStyle = side(sp.side);
    ctx.strokeRect(Math.floor(sp.x) * s + 0.5, Math.floor(sp.y) * s + 0.5, Math.max(2, s - 1), Math.max(2, s - 1));
  }
}
