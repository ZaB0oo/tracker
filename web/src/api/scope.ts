/** dashboard-wide status scope */
export type DashScope = "all" | "ranked" | "loved";

/** mania key-count filter as a query fragment (empty = every key count). */
export const keysQ = (keys: string[]) => (keys.length ? `&keys=${keys.join(",")}` : "");
