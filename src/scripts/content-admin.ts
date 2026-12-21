import 'dotenv/config';
import { prisma } from '../db.js';
import {
  ContentAdminError,
  archiveContent,
  listArchivedContent,
  restoreContent,
  type ArchivableKind,
} from '../services/content-archive.js';

const USAGE = `Usage:
  content-admin.ts archive --type article|video --id <n> --reason <text> [--dry-run]
  content-admin.ts restore --type article|video --id <n> [--dry-run]
  content-admin.ts list [--type article|video] [--limit <n>]`;

function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) throw new ContentAdminError(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (name === 'dry-run') {
      flags.set(name, 'true');
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new ContentAdminError(`missing value for --${name}`);
    }
    flags.set(name, value);
    index += 1;
  }
  return flags;
}

function parseKind(raw: string | undefined, required: boolean): ArchivableKind | undefined {
  if (raw === undefined) {
    if (required) throw new ContentAdminError('--type article|video is required');
    return undefined;
  }
  if (raw !== 'article' && raw !== 'video') {
    throw new ContentAdminError(`--type must be "article" or "video" (got "${raw}")`);
  }
  return raw;
}

function parseId(raw: string | undefined): number {
  if (raw === undefined) throw new ContentAdminError('--id is required');
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new ContentAdminError(`--id must be a positive integer (got "${raw}")`);
  return id;
}

function requireDatabaseUrl(): void {
  if (!process.env.DATABASE_URL) throw new ContentAdminError('DATABASE_URL is not set');
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) throw new ContentAdminError(`a command is required\n\n${USAGE}`);
  const flags = parseFlags(rest);
  const dryRun = flags.get('dry-run') === 'true';
  const prefix = dryRun ? '[dry-run] ' : '';

  if (command === 'archive') {
    requireDatabaseUrl();
    const kind = parseKind(flags.get('type'), true) as ArchivableKind;
    const id = parseId(flags.get('id'));
    const reason = flags.get('reason');
    if (reason === undefined) throw new ContentAdminError('--reason is required');
    const result = await archiveContent(kind, id, reason, { dryRun });
    if (result.changed) {
      console.log(`${prefix}Archived ${kind} #${id} (${result.title}): ${result.archiveReason}`);
    } else {
      console.log(`${prefix}${kind} #${id} is already archived (${result.archiveReason ?? 'no reason'})`);
    }
    return;
  }

  if (command === 'restore') {
    requireDatabaseUrl();
    const kind = parseKind(flags.get('type'), true) as ArchivableKind;
    const id = parseId(flags.get('id'));
    const result = await restoreContent(kind, id, { dryRun });
    if (result.changed) {
      console.log(`${prefix}Restored ${kind} #${id} (${result.title})`);
    } else {
      console.log(`${prefix}${kind} #${id} is not archived`);
    }
    return;
  }

  if (command === 'list') {
    requireDatabaseUrl();
    const kind = parseKind(flags.get('type'), false);
    const limitRaw = flags.get('limit');
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    const rows = await listArchivedContent(kind, limit);
    if (rows.length === 0) {
      console.log('No archived content.');
      return;
    }
    for (const row of rows) {
      console.log(
        `[${row.kind} #${row.id}] archivedAt=${row.archivedAt} reason=${JSON.stringify(row.archiveReason)} ` +
          `published=${row.publishedAt} source=${JSON.stringify(row.source)} title=${JSON.stringify(row.title)} url=${row.url}`,
      );
    }
    return;
  }

  throw new ContentAdminError(`unknown command "${command}"\n\n${USAGE}`);
}

main()
  .catch((error: unknown) => {
    if (error instanceof ContentAdminError) {
      console.error(`Error: ${error.message}\n\n${USAGE}`);
    } else {
      console.error('Error:', error instanceof Error ? error.message : error);
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
