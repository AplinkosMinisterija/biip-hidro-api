const indexes = [
  'events_plant_time_id_idx',
  'events_plant_id_idx',
  'events_active_time_id_idx',
];

exports.up = async (knex) => {
  await knex.raw(
    `CREATE INDEX ${indexes[0]} ON events (hydro_power_plant_id, time, id)`
  );
  await knex.raw(
    `CREATE INDEX ${indexes[1]} ON events (hydro_power_plant_id, id DESC)`
  );
  await knex.raw(
    `CREATE INDEX ${indexes[2]} ON events (time, id) WHERE deleted_at IS NULL`
  );
};

exports.down = async (knex) => {
  for (const index of indexes) await knex.raw('DROP INDEX ??', [index]);
};
