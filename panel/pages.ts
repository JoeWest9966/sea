export type StatKey = "pages" | "audits" | "tools";

export interface PanelPage {
  /** 路由路径，同时是首页方块链接 */
  path: string;
  /** public/ 下的 HTML 文件 */
  file: string;
  /** 首页方块标题 */
  name: string;
  /** 方块说明（无统计时显示） */
  desc: string;
  /** 对应 /api/stats 里的统计字段，有则在方块里显示「N 条」 */
  statKey?: StatKey;
}

/** 页面清单：新增一个页面只改这里，首页方块和路由自动生成。 */
export const PAGES: PanelPage[] = [
  { path: "/blender", file: "blender.html", name: "blender", desc: "采集层", statKey: "pages" },
  { path: "/auditor", file: "auditor.html", name: "auditor", desc: "判定层", statKey: "audits" },
  { path: "/sites", file: "sites.html", name: "sites", desc: "按规则看站点", statKey: "tools" },
  { path: "/scheduler", file: "scheduler.html", name: "scheduler", desc: "调度" },
  { path: "/pinterest", file: "pinterest.html", name: "pinterest", desc: "验证层" },
  { path: "/pinscan", file: "pinscan.html", name: "pinscan", desc: "站内 Pinterest 预筛" },
];
