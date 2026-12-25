import { z } from 'zod';
import { ALLOW_WRITE, MAX_ROWS, readOnlyLimited } from '../db.js';
import { checkCost, stripComments } from '../safety/cost.js';
import { describeError, err, ok, ident as quoteIdent } from '../toolkit/common.js';

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Stop spreadsheets from running a stored value as a formula.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (r) => [r.fields.map((f) => csvCell(f.name)), ...r.rows.map((row) => r.fields.map((f) => csvCell(row[f.name])))]
  .map((line) => line.join(',')).join('\n');

export function register(mcp, db) {
  mcp.tool(
    'query',
    'Run one SQL statement and return its rows as JSON or CSV. Use it when no more specific tool fits: sample_rows shows example rows, row_count counts, and explain shows the plan. '
    + 'Changes are refused unless the server runs with ALLOW_WRITE=true. A server setting can also limit the rows or refuse an expensive query. Add your own LIMIT on large tables.',
    {
      sql: z.string().describe('The SQL statement to execute.'),
      params: z.array(z.any()).optional().describe('Optional positional parameters for $1, $2, ...'),
      format: z.enum(['json', 'csv']).optional().default('json').describe('csv opens in Excel.'),
    },
    async ({ sql, params, format }) => {
      try {
        await checkCost(sql, params);
        const limited = MAX_ROWS && !ALLOW_WRITE && /^\(*\s*(select|with|values|table)\b/i.test(stripComments(sql));
        const r = limited ? await readOnlyLimited(sql, params, MAX_ROWS) : await db.query(sql, params || []);
        if (format === 'csv' && r.fields) return { content: [{ type: 'text', text: toCsv(r) }, ...(r.truncated ? [{ type: 'text', text: `Only the first ${MAX_ROWS} rows are shown.` }] : [])] };
        return ok({
          command: r.command,
          rowCount: r.rowCount,
          truncated: r.truncated ? `Only the first ${MAX_ROWS} rows are shown.` : undefined,
          rows: r.rows,
          fields: r.fields?.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
        });
      } catch (e) {
        return err(`query failed: ${await describeError(e)}`);
      }
    },
  );

  mcp.tool(
    'sample_rows',
    'Return example rows with all columns from one table or view, to see what the data looks like. It returns 20 rows by default and 1000 at most. Without order_by the rows come in no fixed order. '
    + 'Use query to choose columns or join tables, and profile_table for statistics about the data.',
    {
      schema: z.string().describe('Schema name, such as "public".'),
      table: z.string().describe('Table or view name, without the schema.'),
      limit: z.number().int().min(1).max(1000).optional().default(20).describe('How many rows to return.'),
      where: z.string().optional().describe('Raw WHERE clause without the WHERE keyword (e.g. "status = \'active\'").'),
      order_by: z.string().optional().describe('Raw ORDER BY clause without the ORDER BY keyword.'),
    },
    async ({ schema, table, limit, where, order_by }) => {
      try {
        const whereClause = where ? `WHERE ${where}` : '';
        const orderClause = order_by ? `ORDER BY ${order_by}` : '';
        const sql = `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)} ${whereClause} ${orderClause} LIMIT ${Math.min(limit, 1000)};`;
        await checkCost(sql);
        const r = await db.query(sql);
        return ok({ rows: r.rows, rowCount: r.rowCount });
      } catch (e) {
        return err(`sample_rows failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'row_count',
    'Count the rows of one table exactly, or only those that match a condition. It reads the table, so it can be slow on a large one: describe_table returns a fast estimate instead. Returns { count }.',
    {
      schema: z.string().describe('Schema name, such as "public".'),
      table: z.string().describe('Table name, without the schema.'),
      where: z.string().optional().describe('Condition without the WHERE keyword, such as "status = \'active\'". Leave it out to count every row.'),
    },
    async ({ schema, table, where }) => {
      try {
        const whereClause = where ? `WHERE ${where}` : '';
        const sql = `SELECT count(*)::bigint AS count FROM ${quoteIdent(schema)}.${quoteIdent(table)} ${whereClause};`;
        await checkCost(sql);
        const r = await db.query(sql);
        return ok({ count: r.rows[0]?.count ?? 0 });
      } catch (e) {
        return err(`row_count failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'explain',
    'Show how PostgreSQL would run a statement: the plan, the indexes it uses and the estimated cost. Use it to find out why a query is slow, before you change the query or add an index. '
    + 'By default the statement is only planned, not run. '
    + 'With analyze=true it runs, and the plan shows real times and row counts, so a slow query takes its full time. Changes are refused or rolled back, unless the server was started with ALLOW_WRITE=true: then analyze=true really makes the change. '
    + 'Use check_sql for a short verdict instead of a plan, suggest_indexes for index ideas, and compare_queries to check that two versions return the same rows.',
    {
      sql: z.string().describe('One SQL statement, without the word EXPLAIN.'),
      analyze: z.boolean().optional().default(false).describe('Run the statement and measure real times and row counts.'),
      verbose: z.boolean().optional().default(false).describe('Add details, such as the output columns of each step.'),
      format: z.enum(['text', 'json']).optional().default('text').describe('text is easier to read, json is easier to process.'),
    },
    async ({ sql, analyze, verbose, format }) => {
      try {
        const opts = [];
        if (analyze) opts.push('ANALYZE');
        if (verbose) opts.push('VERBOSE');
        opts.push(`FORMAT ${format.toUpperCase()}`);
        if (analyze) await checkCost(sql); // ANALYZE runs the statement
        const r = await db.query(`EXPLAIN (${opts.join(', ')}) ${sql}`);
        if (format === 'json') {
          return ok(r.rows[0]?.['QUERY PLAN'] ?? r.rows);
        }
        const plan = r.rows.map((row) => row['QUERY PLAN']).join('\n');
        return { content: [{ type: 'text', text: plan }] };
      } catch (e) {
        return err(`explain failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'find_text',
    'Find rows where one column contains a text, ignoring upper and lower case. Other types, such as numbers and JSON, are searched as text. Returns whole rows: 50 by default, 500 at most. '
    + 'It usually reads the whole table, so it can be slow on a large one. Use search_schema to find a table or column by its name.',
    {
      schema: z.string().describe('Schema name, such as "public".'),
      table: z.string().describe('Table name, without the schema.'),
      column: z.string().describe('The column to search in.'),
      pattern: z.string().describe('ILIKE pattern: % stands for any text and _ for one character, such as "%smith%". Without % the whole value must match.'),
      limit: z.number().int().min(1).max(500).optional().default(50).describe('How many rows to return.'),
    },
    async ({ schema, table, column, pattern, limit }) => {
      try {
        const sql = `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)} WHERE ${quoteIdent(column)}::text ILIKE $1 LIMIT ${Math.min(limit, 500)};`;
        await checkCost(sql, [pattern]);
        const r = await db.query(sql, [pattern]);
        return ok({ rows: r.rows, rowCount: r.rowCount });
      } catch (e) {
        return err(`find_text failed: ${e.message}`);
      }
    },
  );
}
