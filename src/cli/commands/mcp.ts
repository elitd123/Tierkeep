import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { runMcpServer } from "../../mcp/server";

export async function mcpCommand(args: string[]): Promise<number> {
  const { positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {},
  });
  if (positionals.length > 0) {
    throw new TierkeepError("usage: tierkeep mcp", 2);
  }
  // Resolves only after the client closes stdin and the server shut down.
  await runMcpServer();
  return 0;
}
