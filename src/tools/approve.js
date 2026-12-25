import { z } from 'zod';
import { askPerson, canAsk } from '../safety/ask.js';
import { stripComments } from '../safety/cost.js';
import { err, ok } from '../toolkit/common.js';

const SAMPLE_ROWS = 5;

// Runs one statement in its own transaction. The connection is discarded
// afterwards so that a SET cannot leak into later calls.
async function run(pool, sql, params, decide) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query({ text: sql, values: params, queryMode: 'extended' });
    const commit = decide(r);
    await client.query(commit ? 'COMMIT' : 'ROLLBACK');
    return { result: r, committed: commit };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release(true);
  }
}

export function register(mcp, pool) {
  mcp.tool(
    'change_with_approval',
    'Change data or schema with ONE SQL statement, after a person approves it. The server first runs it in a '
    + 'transaction that is rolled back, shows the person the statement and how many rows it affects, and only '
    + 'commits if they approve and the row count is still the same.',
    {
      sql: z.string().describe('A single statement. Add RETURNING to show the person the affected rows.'),
      params: z.array(z.any()).optional(),
      reason: z.string().describe('One sentence for the person approving: why this change is needed.'),
    },
    async ({ sql, params = [], reason }, extra) => {
      if (/^\s*(begin|start|commit|end|rollback|abort|savepoint|release|prepare|set|reset|discard)\b/i.test(stripComments(sql))) {
        return err('change_with_approval: transaction and session commands are not allowed.');
      }
      if (!canAsk(mcp)) {
        return err('change_with_approval: this MCP client cannot ask a person for approval (no elicitation support), so nothing was changed.');
      }
      let preview;
      try {
        preview = (await run(pool, sql, params, () => false)).result;
      } catch (e) {
        return err(`change_with_approval: the preview failed, so nothing was changed: ${e.message}`);
      }

      const message = [
        'An AI agent wants to change the database.',
        `Reason given by the agent: ${reason}`,
        `Statement:\n${sql}`,
        params.length ? `Parameters: ${JSON.stringify(params)}` : '',
        `Effect: ${preview.command ?? 'statement'}, ${preview.rowCount ?? 0} row(s) affected.`,
        preview.rows?.length ? `First rows: ${JSON.stringify(preview.rows.slice(0, SAMPLE_ROWS))}` : '',
      ].filter(Boolean).join('\n\n');
      try {
        if (!await askPerson(mcp, extra, message, 'Make this change')) {
          return err('change_with_approval: the person did not approve, so nothing was changed. Do not retry unless they ask.');
        }
      } catch (e) {
        return err(`change_with_approval: no approval was received, so nothing was changed: ${e.message}`);
      }

      try {
        const { result, committed } = await run(pool, sql, params, (r) => r.rowCount === preview.rowCount);
        if (!committed) {
          return err(`change_with_approval: the data changed after approval (${preview.rowCount} rows then, ${result.rowCount} now), so it was rolled back.`);
        }
        return ok({ committed: true, command: result.command, rowCount: result.rowCount, rows: result.rows });
      } catch (e) {
        return err(`change_with_approval: rolled back: ${e.message}`);
      }
    },
  );
}
