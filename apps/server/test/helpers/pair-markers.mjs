// Private marks of every workspace and a scan of all the places where a mark of
// one workspace must never appear.
export const markersOf = (id) => ({
  leadTask: `marker-${id.toLowerCase()}-task: identify visiting companies`,
  reason: `marker-${id.toLowerCase()}-reason: chosen by our sales lead`,
  edit: `marker-${id.toLowerCase()}-edit: mention our autumn webinar`,
});

export function marksIn(value, id) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Object.values(markersOf(id)).filter((mark) => text.includes(mark.split(":")[0]));
}

// Every row of every table of a schema, as text.
export async function dumpSchema(client, schema) {
  const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename", [schema]);
  const dump = {};
  for (const { tablename } of tables) {
    const { rows } = await client.query(`SELECT to_jsonb(t)::text AS row FROM ${schema}."${tablename}" t`);
    dump[tablename] = rows.map(({ row }) => row);
  }
  return dump;
}
