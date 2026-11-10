/**
 * Placeholder substitution with self-erasing segments: each template line is
 * split on «·», and a segment whose placeholders ALL resolved empty is
 * dropped (so a score without pp or mods leaves no dangling separator); a
 * line whose placeholders all resolved empty disappears entirely.
 */
export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  // a bold wrapper around a value that is already bold (honors carry their
  // own **) would nest ** and print literal stars; around a timestamp it
  // breaks the <t:..> rendering. Drop the wrapper in both cases.
  tpl = tpl.replace(/\*\*\{(\w+)\}\*\*/g, (m, k: string) => {
    const v = vars[k] ?? "";
    return v === "" || v.includes("**") || v.startsWith("<t:") ? `{${k}}` : m;
  });
  return tpl
    .split("\n")
    .map((line) => {
      let lineHasPh = false;
      let lineHasVal = false;
      const segs = line
        .split("·")
        .map((seg) => {
          let segHasPh = false;
          let segHasVal = false;
          const out = seg.replace(/\{(\w+)\}/g, (_, k: string) => {
            segHasPh = true;
            lineHasPh = true;
            const v = vars[k] ?? "";
            if (v !== "") {
              segHasVal = true;
              lineHasVal = true;
            }
            return v;
          });
          if (segHasPh && !segHasVal) return null;
          return out.replace(/\s+/g, " ").trim();
        })
        .filter((x): x is string => x != null && x !== "");
      if (segs.length === 0) return null;
      if (lineHasPh && !lineHasVal) return null;
      return segs.join(" · ");
    })
    .filter((l): l is string => l != null)
    .join("\n");
}
