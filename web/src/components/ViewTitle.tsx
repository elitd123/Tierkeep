import type { CSSProperties } from "react";

export function ViewTitle({ children }: { children: string }) {
  return (
    <h1 style={{ "--letters": children.length } as CSSProperties}>
      <span>{children}</span>
    </h1>
  );
}
