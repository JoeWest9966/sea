/** 等分格子的列行选择：纯函数，便于测试。 */

export interface Grid {
  cols: number;
  rows: number;
  cw: number;
  ch: number;
  ratio: number;
  spread: number;
}

/**
 * 从能整除 n 的列数里挑一个，让每块最接近正方形。
 * 比值打平时取更「方」的排布（列数更接近 √n）。
 */
export function chooseGrid(n: number, width: number, height: number, gap = 1): Grid | null {
  if (!n || !width || !height) return null;

  const square = Math.sqrt(n);
  let best: Grid | null = null;
  for (let cols = 1; cols <= n; cols += 1) {
    if (n % cols !== 0) continue;
    const rows = n / cols;
    const cw = (width - gap * (cols - 1)) / cols;
    const ch = (height - gap * (rows - 1)) / rows;
    if (cw <= 0 || ch <= 0) continue;
    const ratio = Math.max(cw, ch) / Math.min(cw, ch);
    const spread = Math.abs(cols - square);
    if (
      !best ||
      ratio < best.ratio - 0.01 ||
      (Math.abs(ratio - best.ratio) <= 0.01 && spread < best.spread)
    ) {
      best = { cols, rows, cw, ch, ratio, spread };
    }
  }
  return best;
}
