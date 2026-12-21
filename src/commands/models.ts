import { canListModels } from '../agents/models.js';
import { KNOWN_ADAPTERS } from '../config/schema.js';
import { println, type CommandContext } from './context.js';
import { CliError, EXIT } from './errors.js';

export interface ModelsOptions {
  json?: boolean;
}

/**
 * `updraft models <adapter> [--json]`: the models the installed, signed-in CLI lists for this
 * account (Kiro only: `kiro-cli chat --list-models`). Runs no model and sends no prompt. Exit 0
 * with at least one model; 1 when none could be listed (the reason is in `error`). Updraft Cloud's
 * job runner calls this after a Kiro job so the installation's model list reaches its console and
 * MCP server (docs/agents/kiro.md#model).
 */
export async function modelsCommand(ctx: CommandContext, adapter: string, opts: ModelsOptions = {}): Promise<number> {
  if (!(KNOWN_ADAPTERS as readonly string[]).includes(adapter)) {
    throw new CliError(`"${adapter}" is not a known adapter (${KNOWN_ADAPTERS.join(', ')})`, EXIT.USAGE);
  }
  if (!canListModels(adapter) || !ctx.listModels) {
    throw new CliError(`the ${adapter} CLI has no command that lists models; see its own documentation`, EXIT.USAGE);
  }
  const [report] = await ctx.discoverAgents({ adapters: [adapter] });
  const listing = await ctx.listModels(adapter, report?.launch ?? null);
  if (opts.json) {
    println(ctx.out, JSON.stringify({ adapter, version: report?.version ?? null, ...listing }));
  } else if (listing.models.length) {
    for (const m of listing.models) println(ctx.out, [m.id, m.label, m.isDefault ? '(default)' : null].filter(Boolean).join('  '));
  } else {
    println(ctx.err, `error: ${listing.error ?? 'no models listed'}`);
  }
  return listing.models.length ? EXIT.OK : EXIT.FAILURE;
}
