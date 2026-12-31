import { parseArgs } from "node:util";
import { requireRoot } from "../../core/root";

export async function rootCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { root: { type: "string" } },
  });
  const root = requireRoot(process.cwd(), values.root);
  console.log(root);
  return 0;
}
