import moleculer, { Context } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';
import {
  boundedRows,
  eventsQuery,
  plantsQuery,
  PublicEvent,
  readTransaction,
  tablePlants,
} from '../api/read-database';
import { fetchGis } from '../api/read-gis';
import {
  mapParams,
  MAX_MAP_EVENTS,
  MAX_PLANTS,
  plantId,
  ReadError,
  readParams,
  tableParams,
} from '../api/read-params';
import DbConnection from '../mixins/database.mixin';
import { COMMON_DEFAULT_SCOPES, COMMON_FIELDS, COMMON_SCOPES } from '../types';

export interface Hydro {
  id?: string;
  hydrostaticId: string;
  name: string;
  power: string;
  apiId?: number;
  upperBasinMax: number;
  upperBasinMin: number;
  lowerBasinMin: number;
}

@Service({
  name: 'hydroPowerPlants',
  mixins: [DbConnection({ collection: 'hydroPowerPlants' })],
  settings: {
    fields: {
      id: {
        type: 'string',
        primaryKey: true,
        secure: true,
      },
      name: { type: 'string', max: 255 },
      hydrostaticId: {
        type: 'string',
        required: true,
      },
      apiId: {
        type: 'string',
        columnType: 'integer',
      },
      upperBasinMax: {
        type: 'string',
        columnType: 'integer',
      },
      upperBasinMin: {
        type: 'string',
        columnType: 'integer',
      },
      lowerBasinMin: {
        type: 'string',
        columnType: 'integer',
      },

      ...COMMON_FIELDS,
    },

    scopes: {
      ...COMMON_SCOPES,
    },

    defaultScopes: [...COMMON_DEFAULT_SCOPES],
  },
})
export default class hydroPowerPlantsService extends moleculer.Service {
  @Action({ visibility: 'published' })
  async getHydroPowerPlants(ctx: Context) {
    const time = mapParams(ctx.params);
    const adapter = await this.getAdapter(ctx);
    const { plants, eventsByPlant } = await readTransaction(
      adapter.client,
      async (trx) => {
        const plants = boundedRows(
          await plantsQuery(trx)
            .select('name')
            .orderBy(['name', 'id'])
            .limit(MAX_PLANTS + 1),
          MAX_PLANTS
        );
        const eventsByPlant = new Map<number, PublicEvent[]>();
        if (plants.length) {
          const events = boundedRows(
            await eventsQuery(trx, time)
              .whereIn(
                'hydroPowerPlantId',
                plants.map((plant) => plant.id)
              )
              .limit(MAX_MAP_EVENTS + 1),
            MAX_MAP_EVENTS
          );
          for (const event of events) {
            const plantEvents = eventsByPlant.get(event.hydroPowerPlant);
            if (plantEvents) plantEvents.push(event);
            else eventsByPlant.set(event.hydroPowerPlant, [event]);
          }
        }
        return { plants, eventsByPlant };
      }
    );

    const gis = await fetchGis(plants.map((plant) => plant.hydrostaticId));
    return plants.map((plant) => ({
      ...plant,
      ...gis(plant.hydrostaticId),
      events: eventsByPlant.get(plant.id) ?? [],
    }));
  }

  @Action({ visibility: 'published' })
  async getPlant(ctx: Context) {
    const id = plantId(readParams(ctx.params, ['id']).id);
    const adapter = await this.getAdapter(ctx);
    const plant = await readTransaction(adapter.client, async (trx) =>
      plantsQuery(trx).where('id', id).first()
    );
    if (!plant) throw new ReadError('Hydropower plant not found', 404);
    return plant;
  }

  @Action({ visibility: 'published' })
  async getHydroPowerPlant(ctx: Context) {
    const id = plantId(readParams(ctx.params, ['id']).id);
    const adapter = await this.getAdapter(ctx);
    const plant = await readTransaction(adapter.client, async (trx) =>
      plantsQuery(trx).select('name').where('id', id).first()
    );
    if (!plant) throw new ReadError('Hydropower plant not found', 404);
    const gis = await fetchGis([plant.hydrostaticId]);
    return { ...plant, ...gis(plant.hydrostaticId) };
  }

  @Action({ visibility: 'published' })
  async getHydroPowerTable(ctx: Context) {
    tableParams(ctx.params);
    const adapter = await this.getAdapter(ctx);
    const plants = await readTransaction(adapter.client, tablePlants);
    const gis = await fetchGis(
      plants.map((plant) => plant.hydrostatic_id),
      false
    );
    return plants.map((plant) => ({
      ...plant,
      name: gis(plant.hydrostatic_id).name ?? plant.name,
    }));
  }
}
