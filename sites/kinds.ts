/**
 * 非工具站（audits.verdict='0'）的细分类型。
 * 与 sea-auditor 扩展 / 技能里的 reject_kind 枚举保持一致，改动要三处同步。
 */
export const REJECT_KINDS = [
  { id: "content", label: "内容站" },
  { id: "ecommerce_saas", label: "电商/SaaS 官网" },
  { id: "directory", label: "目录/聚合页" },
  { id: "company", label: "公司主页" },
  { id: "login_saas", label: "登录墙 SaaS" },
  { id: "other", label: "其他非工具站" },
] as const;

export type RejectKind = (typeof REJECT_KINDS)[number]["id"];

export const REJECT_KIND_IDS = REJECT_KINDS.map((k) => k.id) as RejectKind[];

export function isRejectKind(value: unknown): value is RejectKind {
  return typeof value === "string" && (REJECT_KIND_IDS as string[]).includes(value);
}

export function emptyRejectCounts(): Record<RejectKind, number> {
  return Object.fromEntries(REJECT_KINDS.map((k) => [k.id, 0])) as Record<RejectKind, number>;
}
