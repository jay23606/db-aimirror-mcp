import { z } from 'zod';
import { err, ok } from '../toolkit/common.js';

const HIDDEN_SCHEMAS = [
  'information_schema',
  'pg_catalog',
  'pg_toast',
  'auth',
  'realtime',
  'storage',
  'vault',
  'extensions',
  'graphql',
  'graphql_public',
  'supabase_functions',
  'supabase_migrations',
  'net',
  'pgsodium',
  'pgsodium_masks',
  'cron',
];

function schemaFilter(includeInternal) {
  return includeInternal
    ? `table_schema NOT IN ('information_schema','pg_catalog','pg_toast')`
    : `table_schema NOT IN (${HIDDEN_SCHEMAS.map((s) => `'${s}'`).join(',')})`;
}

export function register(mcp, db) {
  mcp.tool(
    'list_schemas',
    'List the schemas of this database, each with its number of tables and views. Use it as the first step on an unknown database, then list_tables for one schema, or search_schema if you know what you are looking for. '
    + 'PostgreSQL system schemas are never shown, and Supabase ones only with include_internal=true. The count covers only tables that the current role may use, so 0 can also mean no access.',
    { include_internal: z.boolean().optional().default(false).describe('Also show the schemas that Supabase manages, such as auth and storage.') },
    async ({ include_internal }) => {
      try {
        const r = await db.query(
          `
          SELECT n.nspname AS schema,
                 (SELECT count(*) FROM information_schema.tables t
                    WHERE t.table_schema = n.nspname) AS table_count
          FROM pg_namespace n
          WHERE n.nspname NOT LIKE 'pg_%'
            AND n.nspname <> 'information_schema'
            ${include_internal ? '' : `AND n.nspname NOT IN (${HIDDEN_SCHEMAS.map((s) => `'${s}'`).join(',')})`}
          ORDER BY n.nspname;
          `,
        );
        return ok({ schemas: r.rows });
      } catch (e) {
        return err(`list_schemas failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_tables',
    'List the tables and views that the current role may use, with the schema, name and type of each. Use it to see what exists. Then describe_table shows the columns of one table. '
    + 'On a large database use search_schema, which finds tables by meaning. Supabase schemas are left out unless you name one or set include_internal=true. Materialized views are only in list_views.',
    {
      schema: z.string().optional().describe('Only this schema, by its exact name, such as "public".'),
      include_internal: z.boolean().optional().default(false).describe('Also show the schemas that Supabase manages, such as auth and storage. Ignored when schema is given.'),
    },
    async ({ schema, include_internal }) => {
      try {
        const params = [];
        let where = schemaFilter(include_internal);
        if (schema) {
          params.push(schema);
          where = `table_schema = $1`;
        }
        const r = await db.query(
          `
          SELECT table_schema, table_name, table_type
          FROM information_schema.tables
          WHERE ${where}
          ORDER BY table_schema, table_name;
          `,
          params,
        );
        return ok({ tables: r.rows });
      } catch (e) {
        return err(`list_tables failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'describe_table',
    'Describe one table: columns with types and defaults, primary key, foreign keys, indexes, triggers, row-level security policies and an estimated row count. '
    + 'Call it before you write a query for a table you do not know yet. It reads the structure only, not the rows: use sample_rows for those. An unknown table returns an error.',
    {
      schema: z.string().describe('Schema name, such as "public".'),
      table: z.string().describe('Table name, without the schema.'),
    },
    async ({ schema, table }) => {
      try {
        const [columns, pk, fks, indexes, triggers, policies, rowEstimate] = await Promise.all([
          db.query(
            `
            SELECT column_name, data_type, udt_name, is_nullable, column_default,
                   character_maximum_length, numeric_precision, numeric_scale, ordinal_position
            FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = $2
            ORDER BY ordinal_position;
            `,
            [schema, table],
          ),
          db.query(
            `
            SELECT a.attname AS column_name
            FROM pg_constraint con
            JOIN pg_class c ON c.oid = con.conrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
            JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
            WHERE n.nspname = $1 AND c.relname = $2
              AND con.contype = 'p'
            ORDER BY k.ord;
            `,
            [schema, table],
          ),
          db.query(
            `
            SELECT
              con.conname AS constraint_name,
              src_att.attname AS column_name,
              ref_ns.nspname AS foreign_schema,
              ref_cls.relname AS foreign_table,
              ref_att.attname AS foreign_column,
              CASE con.confupdtype
                WHEN 'a' THEN 'NO ACTION'
                WHEN 'r' THEN 'RESTRICT'
                WHEN 'c' THEN 'CASCADE'
                WHEN 'n' THEN 'SET NULL'
                WHEN 'd' THEN 'SET DEFAULT'
              END AS update_rule,
              CASE con.confdeltype
                WHEN 'a' THEN 'NO ACTION'
                WHEN 'r' THEN 'RESTRICT'
                WHEN 'c' THEN 'CASCADE'
                WHEN 'n' THEN 'SET NULL'
                WHEN 'd' THEN 'SET DEFAULT'
              END AS delete_rule
            FROM pg_constraint con
            JOIN pg_class src_cls ON src_cls.oid = con.conrelid
            JOIN pg_namespace src_ns ON src_ns.oid = src_cls.relnamespace
            JOIN pg_class ref_cls ON ref_cls.oid = con.confrelid
            JOIN pg_namespace ref_ns ON ref_ns.oid = ref_cls.relnamespace
            JOIN unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(src_attnum, ref_attnum, ord) ON true
            JOIN pg_attribute src_att ON src_att.attrelid = con.conrelid AND src_att.attnum = k.src_attnum
            JOIN pg_attribute ref_att ON ref_att.attrelid = con.confrelid AND ref_att.attnum = k.ref_attnum
            WHERE src_ns.nspname = $1 AND src_cls.relname = $2
              AND con.contype = 'f'
            ORDER BY con.conname, k.ord;
            `,
            [schema, table],
          ),
          db.query(
            `
            SELECT indexname AS name, indexdef AS definition
            FROM pg_indexes
            WHERE schemaname = $1 AND tablename = $2
            ORDER BY indexname;
            `,
            [schema, table],
          ),
          db.query(
            `
            SELECT trigger_name, event_manipulation, action_timing, action_statement
            FROM information_schema.triggers
            WHERE event_object_schema = $1 AND event_object_table = $2
            ORDER BY trigger_name;
            `,
            [schema, table],
          ),
          db.query(
            `
            SELECT policyname AS name, cmd, permissive, roles, qual, with_check
            FROM pg_policies
            WHERE schemaname = $1 AND tablename = $2
            ORDER BY policyname;
            `,
            [schema, table],
          ),
          db.query(
            `
            SELECT reltuples::bigint AS estimated_rows
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1 AND c.relname = $2;
            `,
            [schema, table],
          ),
        ]);

        if (columns.rows.length === 0) {
          return err(`Table ${schema}.${table} not found.`);
        }

        return ok({
          schema,
          table,
          columns: columns.rows,
          primary_key: pk.rows.map((r) => r.column_name),
          foreign_keys: fks.rows,
          indexes: indexes.rows,
          triggers: triggers.rows,
          rls_policies: policies.rows,
          estimated_rows: rowEstimate.rows[0]?.estimated_rows ?? null,
        });
      } catch (e) {
        return err(`describe_table failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_indexes',
    'List indexes with their table, size, definition, and whether they are unique or the primary key. Use it to see which indexes exist before you suggest a new one. '
    + 'Without a filter the list includes the system tables, so give a schema or table. Use suggest_indexes for index ideas, and wasted_space for bloated ones.',
    {
      schema: z.string().optional().describe('Only this schema. Leave it out for all schemas.'),
      table: z.string().optional().describe('Only this table, without the schema.'),
    },
    async ({ schema, table }) => {
      try {
        const conds = [];
        const params = [];
        if (schema) { params.push(schema); conds.push(`n.nspname = $${params.length}`); }
        if (table) { params.push(table); conds.push(`c.relname = $${params.length}`); }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const r = await db.query(
          `
          SELECT n.nspname AS schema,
                 c.relname AS table,
                 i.relname AS index,
                 pg_size_pretty(pg_relation_size(i.oid)) AS size,
                 ix.indisunique AS is_unique,
                 ix.indisprimary AS is_primary,
                 pg_get_indexdef(i.oid) AS definition
          FROM pg_index ix
          JOIN pg_class c ON c.oid = ix.indrelid
          JOIN pg_class i ON i.oid = ix.indexrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          ${where}
          ORDER BY n.nspname, c.relname, i.relname;
          `,
          params,
        );
        return ok({ indexes: r.rows });
      } catch (e) {
        return err(`list_indexes failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_functions',
    'List functions, procedures, aggregates and window functions with their arguments, return type and language. Use it to find a function by name or to learn how to call it. '
    + 'It does not return the source code: run pg_get_functiondef through query for that. System and Supabase schemas are left out unless you name one.',
    { schema: z.string().optional().describe('Only this schema. Leave it out for all your own schemas.') },
    async ({ schema }) => {
      try {
        const params = [];
        let where = `n.nspname NOT IN (${HIDDEN_SCHEMAS.map((s) => `'${s}'`).join(',')}) AND n.nspname NOT LIKE 'pg_%'`;
        if (schema) {
          params.push(schema);
          where = `n.nspname = $1`;
        }
        const r = await db.query(
          `
          SELECT n.nspname AS schema,
                 p.proname AS name,
                 pg_get_function_identity_arguments(p.oid) AS arguments,
                 pg_get_function_result(p.oid) AS returns,
                 CASE p.prokind WHEN 'f' THEN 'function' WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window' END AS kind,
                 l.lanname AS language
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_language l ON l.oid = p.prolang
          WHERE ${where}
          ORDER BY n.nspname, p.proname;
          `,
          params,
        );
        return ok({ functions: r.rows });
      } catch (e) {
        return err(`list_functions failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_views',
    'List views and materialized views, with the schema, name and kind of each. A view runs its query every time, while a materialized view stores the result and can be out of date. '
    + 'It does not return the SQL behind a view: run pg_get_viewdef through query for that. System and Supabase schemas are left out unless you name one. Use list_tables for tables.',
    { schema: z.string().optional().describe('Only this schema. Leave it out for all your own schemas.') },
    async ({ schema }) => {
      try {
        const params = [];
        let where = `schemaname NOT IN (${HIDDEN_SCHEMAS.map((s) => `'${s}'`).join(',')})`;
        if (schema) {
          params.push(schema);
          where = `schemaname = $1`;
        }
        const r = await db.query(
          `
          SELECT schemaname AS schema, viewname AS name, 'view' AS kind
          FROM pg_views WHERE ${where}
          UNION ALL
          SELECT schemaname AS schema, matviewname AS name, 'materialized_view' AS kind
          FROM pg_matviews WHERE ${where}
          ORDER BY schema, name;
          `,
          params,
        );
        return ok({ views: r.rows });
      } catch (e) {
        return err(`list_views failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_enums',
    'List enum types with all their allowed values, in sort order. Use it before you filter on an enum column or write to one, because any other value is an error. '
    + 'describe_table shows which column uses which type. System and Supabase schemas are left out unless you name one.',
    { schema: z.string().optional().describe('Only this schema. Leave it out for all your own schemas.') },
    async ({ schema }) => {
      try {
        const params = [];
        let where = `n.nspname NOT IN (${HIDDEN_SCHEMAS.map((s) => `'${s}'`).join(',')})`;
        if (schema) {
          params.push(schema);
          where = `n.nspname = $1`;
        }
        const r = await db.query(
          `
          SELECT n.nspname AS schema,
                 t.typname AS name,
                 array_agg(e.enumlabel ORDER BY e.enumsortorder) AS values
          FROM pg_type t
          JOIN pg_enum e ON e.enumtypid = t.oid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE ${where}
          GROUP BY n.nspname, t.typname
          ORDER BY n.nspname, t.typname;
          `,
          params,
        );
        return ok({ enums: r.rows });
      } catch (e) {
        return err(`list_enums failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_sequences',
    'List sequences, the counters behind automatic ids, with their data type, start, minimum, maximum, step and last value. '
    + 'last_value is null when the sequence has not been used yet or when the current role cannot read it. System and Supabase schemas are left out unless you name one.',
    { schema: z.string().optional().describe('Only this schema. Leave it out for all your own schemas.') },
    async ({ schema }) => {
      try {
        const params = [];
        let where = `schemaname NOT IN (${HIDDEN_SCHEMAS.map((s) => `'${s}'`).join(',')})`;
        if (schema) {
          params.push(schema);
          where = `schemaname = $1`;
        }
        const r = await db.query(
          `
          SELECT schemaname AS schema,
                 sequencename AS name,
                 data_type::text AS data_type,
                 start_value,
                 min_value AS minimum_value,
                 max_value AS maximum_value,
                 increment_by AS increment,
                 last_value
          FROM pg_sequences
          WHERE ${where}
          ORDER BY schemaname, sequencename;
          `,
          params,
        );
        return ok({ sequences: r.rows });
      } catch (e) {
        return err(`list_sequences failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_policies',
    'List row-level security policies: the table, the roles and command each one applies to, and its conditions. Use it to find out why a role sees fewer rows than expected or cannot write. '
    + 'A policy works only if row-level security is on for its table: check_access shows that, and what the current role may do. Without a filter it returns the policies of all schemas.',
    {
      schema: z.string().optional().describe('Only this schema. Leave it out for all schemas.'),
      table: z.string().optional().describe('Only this table, without the schema.'),
    },
    async ({ schema, table }) => {
      try {
        const conds = [];
        const params = [];
        if (schema) { params.push(schema); conds.push(`schemaname = $${params.length}`); }
        if (table) { params.push(table); conds.push(`tablename = $${params.length}`); }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const r = await db.query(
          `
          SELECT schemaname AS schema, tablename AS table, policyname AS name,
                 permissive, roles, cmd, qual, with_check
          FROM pg_policies
          ${where}
          ORDER BY schemaname, tablename, policyname;
          `,
          params,
        );
        return ok({ policies: r.rows });
      } catch (e) {
        return err(`list_policies failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_triggers',
    'List triggers: the table, the event that starts each one, whether it runs before or after, and the function it calls. Use it to find out what else happens when a row changes. '
    + 'A trigger for several events appears once per event. Tables that the current role cannot change may be missing. To see all details of one table, use describe_table.',
    {
      schema: z.string().optional().describe('Only this schema. Leave it out for all schemas.'),
      table: z.string().optional().describe('Only this table, without the schema.'),
    },
    async ({ schema, table }) => {
      try {
        const conds = [];
        const params = [];
        if (schema) { params.push(schema); conds.push(`event_object_schema = $${params.length}`); }
        if (table) { params.push(table); conds.push(`event_object_table = $${params.length}`); }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const r = await db.query(
          `
          SELECT event_object_schema AS schema,
                 event_object_table AS table,
                 trigger_name AS name,
                 action_timing,
                 event_manipulation,
                 action_statement
          FROM information_schema.triggers
          ${where}
          ORDER BY event_object_schema, event_object_table, trigger_name;
          `,
          params,
        );
        return ok({ triggers: r.rows });
      } catch (e) {
        return err(`list_triggers failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_publications',
    'List the publications for logical replication: which changes each one sends (insert, update, delete, truncate) and for which tables. '
    + 'Use it when a subscriber or Supabase Realtime does not receive the changes of a table: the table may be missing here. Returns two lists, publications and tables, both empty if nothing is published. '
    + 'For the delay of connected replicas, use live_activity.',
    {},
    async () => {
      try {
        const [pubs, tables] = await Promise.all([
          db.query(`SELECT pubname, puballtables, pubinsert, pubupdate, pubdelete, pubtruncate FROM pg_publication ORDER BY pubname;`),
          db.query(`SELECT pubname, schemaname, tablename FROM pg_publication_tables ORDER BY pubname, schemaname, tablename;`),
        ]);
        return ok({ publications: pubs.rows, tables: tables.rows });
      } catch (e) {
        return err(`list_publications failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'list_extensions',
    'List the extensions installed in this database, with the name, version, schema and available_version of each. Use it before you rely on one, such as PostGIS functions or pg_stat_statements. '
    + 'Extensions that are available on the server but not installed are not shown: read pg_available_extensions through query for those. Use list_functions to see what your own schemas offer.',
    {},
    async () => {
      try {
        const r = await db.query(
          `SELECT e.extname AS name,
                  e.extversion AS version,
                  n.nspname AS schema,
                  ae.default_version AS available_version
           FROM pg_extension e
           JOIN pg_namespace n ON n.oid = e.extnamespace
           LEFT JOIN pg_available_extensions ae ON ae.name = e.extname
           ORDER BY e.extname;`,
        );
        return ok({ extensions: r.rows });
      } catch (e) {
        return err(`list_extensions failed: ${e.message}`);
      }
    },
  );
}
